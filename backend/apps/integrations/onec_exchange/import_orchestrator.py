"""
Import Orchestrator Service for 1C Exchange.

Extracts complex import logic from ICExchangeView.handle_import
into a dedicated service following the "Fat Services, Thin Views" pattern.

Story 4.3 Review Follow-up: [AI-Review][MEDIUM] Fat View refactoring.
"""

import logging
import shutil
import zipfile
from datetime import timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any

from django.conf import settings
from django.db import transaction
from django.utils import timezone

from .file_service import FileStreamService
from .file_type_detection import detect_file_type
from .routing_service import (
    TEMP_SERVICE_FILE_NAMES,
    XML_ROUTING_RULES,
    FileRoutingService,
    dry_run_flag_for,
    image_relative_name,
    images_dir_for,
    session_import_dir,
)

if TYPE_CHECKING:
    from apps.products.models import ImportSession

logger = logging.getLogger(__name__)


class ImportOrchestratorService:
    """
    Orchestrates the full import cycle triggered by mode=import.

    Responsibilities:
    - Expire stale import sessions
    - Find or create an ImportSession
    - Transfer files from temp to import directory
    - Unpack ZIP archives with Zip Slip protection and route contents
    - Execute synchronous import via management command
    - Mark exchange cycle as complete
    """

    def __init__(self, sessid: str, filename: str = "unknown"):
        self.sessid = sessid
        self.filename = filename
        # Каталог обмена СВОЕЙ сессии. У оркестратора собственная копия пути,
        # мимо `FileRoutingService`: через неё идут распаковка архивов,
        # маршрутизация распакованного и оба dispatch-а задачи. Оставь её общей —
        # и изоляция окажется дырявой, хотя роутер уже развёл файлы по сессиям.
        if sessid:
            self.import_dir = session_import_dir(sessid)
        else:
            # Без sessid оркестратор всё равно отказывает в `_resolve_session`.
            self.import_dir = Path(str(settings.ONEC_EXCHANGE["IMPORT_DIR"]))
        # XML, распакованный из архивов этого прогона. Архив 1С распаковывается
        # здесь, в HTTP-обработчике `mode=import`, а не в задаче — значит и
        # связь «архив → его сегменты» устанавливается здесь. Без неё задача
        # архива не знает, что ей принадлежит, и гребёт весь каталог обмена.
        self._unpacked_xml_names: list[str] = []

    def execute(self) -> tuple[bool, str]:
        """
        Run the full import orchestration.

        Returns:
            Tuple of (success: bool, message: str).
        """
        from apps.products.models import ImportSession

        session = self._resolve_session(ImportSession)
        if session is None:
            return False, "Missing sessid"

        # If session is IN_PROGRESS, do NOT touch import_dir — another import is running
        if session.status == ImportSession.ImportStatus.IN_PROGRESS:
            logger.info(
                f"[IMPORT] Session {session.pk} is IN_PROGRESS, " "returning success without modifying import_dir"
            )
            return True, "already_in_progress"

        # Transfer files
        ok, msg = self._transfer_files(session)
        if not ok:
            return False, msg

        # Unpack ZIPs
        self._unpack_zips(session)

        # Run import — async via Celery to avoid Nginx timeouts on large files
        self._dispatch_import(session)

        return True, "success"

    # ------------------------------------------------------------------
    # Internal steps
    # ------------------------------------------------------------------

    def _resolve_session(self, ImportSession: Any) -> Any:
        """Expire stale sessions and find or create an active one."""
        if not self.sessid:
            logger.warning("[IMPORT] Request rejected: No identifier found.")
            return None

        logger.info(f"[IMPORT] Received mode=import for sessid={self.sessid}, " f"filename={self.filename}")

        with transaction.atomic():
            # Lazy Expiration: Mark sessions older than 2 hours as FAILED
            stale_threshold = timezone.now() - timedelta(hours=2)
            ImportSession.objects.filter(
                session_key=self.sessid,
                status__in=[
                    ImportSession.ImportStatus.PENDING,
                    ImportSession.ImportStatus.STARTED,
                    ImportSession.ImportStatus.IN_PROGRESS,
                ],
                updated_at__lt=stale_threshold,
            ).update(
                status=ImportSession.ImportStatus.FAILED,
                error_message="Session expired (stale for > 2 hours)",
                finished_at=timezone.now(),
            )

            active_session = (
                ImportSession.objects.select_for_update()
                .filter(
                    session_key=self.sessid,
                    status__in=[
                        ImportSession.ImportStatus.PENDING,
                        ImportSession.ImportStatus.STARTED,
                        ImportSession.ImportStatus.IN_PROGRESS,
                    ],
                )
                .first()
            )

            if active_session:
                if active_session.status == ImportSession.ImportStatus.IN_PROGRESS:
                    logger.info(f"[IMPORT] Session {active_session.pk} is IN_PROGRESS, " "skipping duplicate")
                    active_session.report += (
                        f"[{timezone.now()}] mode=import для {self.filename} " "- сессия уже обрабатывается\n"
                    )
                    active_session.save(update_fields=["report", "updated_at"])
                    # Return a sentinel to indicate "already running" — caller treats as success
                    return active_session

                session = active_session
                logger.info(f"[IMPORT] Using existing PENDING session {session.pk}")
                session.report += f"[{timezone.now()}] Получен mode=import для {self.filename}, " "запускаем импорт\n"
                session.save(update_fields=["report", "updated_at"])
            else:
                session = ImportSession.objects.create(
                    session_key=self.sessid,
                    status=ImportSession.ImportStatus.PENDING,
                    import_type=ImportSession.ImportType.CATALOG,
                    report=(f"[{timezone.now()}] Сессия создана по mode=import. " f"Файл: {self.filename}\n"),
                )
                logger.info(f"[IMPORT] Created NEW session id={session.pk}")

        return session

    def _transfer_files(self, session: "ImportSession", label: str = "IMPORT") -> tuple[bool, str]:
        """Transfer files from temp to import directory.

        Args:
            session: ImportSession instance for report logging.
            label: Log prefix for distinguishing callers (IMPORT vs COMPLETE).

        Returns:
            Tuple of (success: bool, message: str).
            Returns (False, ...) if any file transfer fails, so callers
            can decide whether to abort or continue.
        """
        try:
            file_service = FileStreamService(self.sessid)
            routing_service = FileRoutingService(self.sessid)
            # Служебные файлы temp (маркер `.exchange_complete`, `.dry_run`) —
            # не данные 1С. Маркер переживает уборку задачи (GH-485): уедь он в
            # каталог обмена, задача снесла бы его вместе с каталогом, а отчёт
            # показал бы лишний «перенесённый» файл.
            files = [f for f in file_service.list_files() if f not in TEMP_SERVICE_FILE_NAMES]
            logger.info(f"[{label}] Files in temp: {files}")

            transferred_count = 0
            failed_files: list[str] = []
            for f in files:
                try:
                    routing_service.move_to_import(f)
                    transferred_count += 1
                except Exception as move_err:
                    logger.error(f"[{label}] Failed to move {f}: {move_err}")
                    failed_files.append(f)

            logger.info(f"[{label}] Transferred {transferred_count}/{len(files)} files")
            session.report += f"[{timezone.now()}] Перенесено файлов: " f"{transferred_count}/{len(files)}\n"
            session.save(update_fields=["report"])

            if failed_files:
                return (
                    False,
                    f"Failed to transfer {len(failed_files)} file(s): {', '.join(failed_files)}",
                )
            return True, ""

        except Exception as e:
            logger.error(f"[{label}] File transfer failed: {e}", exc_info=True)
            session.report += f"[{timezone.now()}] ОШИБКА переноса: {e}\n"
            session.save(update_fields=["report"])
            return False, "File transfer error"

    def _unpack_zips(self, session: "ImportSession") -> None:
        """Unpack ZIP files with Zip Slip protection and route contents."""
        try:
            zip_files = list(self.import_dir.glob("*.zip"))
            if not zip_files:
                return

            logger.info(f"[IMPORT] Found {len(zip_files)} ZIP files to unpack")

            for zf in zip_files:
                try:
                    with zipfile.ZipFile(zf, "r") as zip_ref:
                        unpacked_files = zip_ref.namelist()
                        # Zip Slip protection
                        for member in unpacked_files:
                            member_path = (self.import_dir / member).resolve()
                            if not str(member_path).startswith(str(self.import_dir.resolve())):
                                raise ValueError(f"Zip Slip detected: {member} resolves " "outside import dir")
                        zip_ref.extractall(self.import_dir)

                    logger.info(f"[IMPORT] Unpacked: {zf.name} " f"({len(unpacked_files)} files)")

                    routed_count = self._route_unpacked_files(unpacked_files)

                    session.report += (
                        f"[{timezone.now()}] Архив {zf.name}: "
                        f"{len(unpacked_files)} файлов, распределено: "
                        f"{routed_count}\n"
                    )

                    try:
                        zf.unlink()
                    except OSError:
                        pass

                except Exception as unzip_err:
                    logger.error(f"[IMPORT] Failed to unpack {zf.name}: {unzip_err}")
                    session.report += f"[{timezone.now()}] Ошибка распаковки {zf.name}: " f"{unzip_err}\n"
                    # Remove the corrupted zip file so it doesn't get retried endlessly
                    try:
                        zf.unlink()
                        logger.info(f"[IMPORT] Deleted corrupted archive: {zf.name}")
                    except OSError as del_err:
                        logger.warning(f"[IMPORT] Failed to delete corrupted archive {zf.name}: {del_err}")

            session.save(update_fields=["report"])

        except Exception as e:
            logger.error(f"[IMPORT] ZIP processing failed: {e}", exc_info=True)
            session.report += f"[{timezone.now()}] Ошибка обработки архивов: {e}\n"
            session.save(update_fields=["report"])

    def _route_unpacked_files(self, unpacked_files: list[str]) -> int:
        """Route unpacked files to subdirectories based on naming rules.

        Побочно накапливает `self._unpacked_xml_names` — имена XML, которые
        этот прогон достал из архива. Именно они, а не имя архива, служат
        обещанием задаче импорта.
        """
        routed_count = 0
        for unpacked_name in unpacked_files:
            file_path = self.import_dir / unpacked_name
            if not file_path.exists() or not file_path.is_file():
                continue

            name_lower = unpacked_name.lower()
            suffix = file_path.suffix.lower()
            dest_path = None

            if suffix == ".xml":
                sorted_rules = sorted(
                    XML_ROUTING_RULES.items(),
                    key=lambda x: len(x[0]),
                    reverse=True,
                )
                for prefix, subdir in sorted_rules:
                    # Сравнение case-insensitive: 1С присылает 'priceLists_*.xml' (mixed case),
                    # а name_lower уже lowercased — без .lower() на префиксе матчинг проваливается
                    if name_lower.startswith(prefix.lower()):
                        dest_path = self.import_dir / subdir.rstrip("/") / unpacked_name
                        break
            elif suffix in {".jpg", ".jpeg", ".png", ".gif", ".webp"}:
                # Картинки уходят в ОБЩИЙ каталог мимо сессионного: связи
                # «архив картинок ↔ XML-сессия» протокол 1С не даёт. Подкаталог
                # `<xx>` из имени внутри архива сохраняется — ровно по нему
                # goods.xml и адресует файл.
                dest_path = images_dir_for(self.import_dir) / image_relative_name(unpacked_name)

            if dest_path is not None:
                dest_path.parent.mkdir(parents=True, exist_ok=True)
                try:
                    shutil.move(str(file_path), str(dest_path))
                    routed_count += 1
                    if suffix == ".xml":
                        self._unpacked_xml_names.append(dest_path.name)
                except Exception as move_err:
                    logger.warning(f"[IMPORT] Failed to route {unpacked_name}: {move_err}")

        return routed_count

    def _dispatch_import(self, session: "ImportSession") -> None:
        """Dispatch import via Celery to avoid blocking the HTTP response.

        For large files, synchronous import inside the request can exceed
        Nginx proxy timeouts. Dispatching to Celery returns immediately
        with 'success' so 1C proceeds, while the actual import runs
        in a background worker.
        """
        from apps.products.tasks import process_1c_import_task

        # Флаг `.dry_run` — режим всего обмена, а не отдельной сессии: он
        # лежит в общем корне каталога обмена, а не в сессионном подкаталоге.
        dry_run = dry_run_flag_for(self.import_dir).exists()

        if dry_run:
            logger.info("[IMPORT] DRY RUN mode - skipping import")
            session.report += f"[{timezone.now()}] DRY RUN: импорт пропущен\n"
            session.status = session.ImportStatus.COMPLETED
            session.finished_at = timezone.now()
            session.save(update_fields=["report", "status", "finished_at"])
            # Защищённая установка: `OSError` маркера не должен превращаться в
            # 500 для 1С. Строку `Exchange cycle marked as complete` эта ветка
            # не пишет: это `mode=import`, а счёт AC2 GH-485 ведётся по `complete`.
            self._mark_cycle_complete(FileStreamService(self.sessid), label="IMPORT")
            return

        file_type = self._detect_file_type()
        logger.info(f"[IMPORT] Dispatching Celery import task for " f"session_id={session.pk}, file_type={file_type}")

        # Race-fix (same as _dispatch_or_dryrun): перевести session в IN_PROGRESS ДО
        # dispatch. Иначе session остаётся PENDING в окне очереди Celery, и
        # handle_init guard на другом потоке обмена не видит её как активную —
        # cleanup_import_dir(force=True) стирает каталог обмена этой же сессии
        # раньше, чем воркер успевает обработать файл. process_1c_import_task сам повторно
        # установит IN_PROGRESS на старте — операция идемпотентна.
        from apps.products.models import ImportSession

        session.status = ImportSession.ImportStatus.IN_PROGRESS
        session.report += f"[{timezone.now()}] Celery import task dispatched " f"(file_type={file_type})\n"
        session.save(update_fields=["status", "report", "updated_at"])

        # source_filename — аддитивный аргумент: без него задача не знает,
        # какой сегмент прислала 1С, и гоняет полный импорт каталога на каждом
        # файле, расширяя окно гонки на goods/offers/prices.
        #
        # Для архива передаётся и его имя, и XML, который из него распакован
        # выше по `execute()`: к моменту старта задачи архива на диске уже нет,
        # и восстановить связь «архив → его сегменты» она сама не сможет.
        task_result = process_1c_import_task.delay(
            session.pk,
            str(self.import_dir),
            source_filename=self._promised_names(),
        )

        logger.info(f"[IMPORT] Celery task dispatched: task_id={task_result.id}, " f"session_id={session.pk}")

    def _promised_names(self) -> str | list[str]:
        """Что 1С обещала этому прогону: имя файла или содержимое архива.

        Обычный XML — само имя. Архив — его имя плюс распакованный из него XML:
        имя архива само по себе обещанием быть не может (команда собирает XML и
        файла `import_files.zip` не найдёт никогда), но задача обязана отличать
        «архив без своих сегментов» от «конкретного файла не обещали вовсе».
        """
        if not self.filename or not self.filename.lower().endswith(".zip"):
            return self.filename

        return [self.filename, *self._unpacked_xml_names]

    def _detect_file_type(self) -> str:
        """Determine import file type from filename.

        Логика вынесена в `file_type_detection`: раньше здесь жила копия,
        разошедшаяся с копией в `apps/products/tasks.py`.
        """
        return detect_file_type(self.filename)

    def finalize_batch(self, dry_run: bool = False) -> tuple[bool, str]:
        """
        Finalize a complete exchange batch (mode=complete).

        Orchestrates the full completion cycle triggered when 1C signals
        that all files have been uploaded:
        - Check if cycle already completed (duplicate signal: marker set and
          no payload files left in temp)
        - Create/find ImportSession (in transaction)
        - Transfer files from temp to import directory (outside transaction)
        - In async mode: mark session IN_PROGRESS, set the `.exchange_complete`
          marker, then dispatch Celery task (marker is cleared if dispatch fails)
        - In dry_run mode: just unpack ZIPs, then set the marker

        Returns:
            Tuple of (success: bool, message: str).
            message is "already_complete" when cycle was already done.

        Note:
            IO operations (file transfer, unpack) are performed OUTSIDE the
            transaction to avoid blocking the ImportSession table during
            potentially long disk operations.
        """
        from apps.products.models import ImportSession

        # Check if already complete (duplicate signal from 1C).
        #
        # Маркер живёт до `init` или stale-уборки (GH-485), поэтому дубль — это
        # маркер И пустой temp. Есть полезные файлы — значит 1С дослала их в тот
        # же `sessid` (`file → complete` без `import`): это обычный `complete`,
        # иначе дозагрузку снесла бы stale-уборка, так и не импортировав.
        try:
            file_service = FileStreamService(self.sessid)
            has_payload = any(f not in TEMP_SERVICE_FILE_NAMES for f in file_service.list_files())
            if file_service.is_complete() and not has_payload:
                logger.info(
                    f"[COMPLETE] Cycle already completed for {self.sessid}. " "Ignoring duplicate complete signal."
                )
                return True, "already_complete"
        except Exception as e:
            logger.warning(f"[COMPLETE] Error checking completion status: {e}")

        # Step 1: Resolve session in a SHORT transaction (DB lock released quickly)
        with transaction.atomic():
            session = self._resolve_complete_session(ImportSession)

        # Step 2: IO operations OUTSIDE transaction (no DB lock held)
        # Transfer files from temp to import directory
        ok, msg = self._transfer_files(session, label="COMPLETE")
        if not ok:
            logger.error(f"[COMPLETE] File transfer failed: {msg}")
            session.report += f"[{timezone.now()}] ОШИБКА: перенос файлов не удался, " f"импорт прерван: {msg}\n"
            session.save(update_fields=["report"])
            return False, f"File transfer failed: {msg}"

        # Check for file-flag .dry_run
        if not dry_run and dry_run_flag_for(self.import_dir).exists():
            dry_run = True
            logger.info("[COMPLETE] Detected .dry_run flag file")

        # Step 3: Dispatch import or dry-run unpack (also outside transaction)
        self._dispatch_or_dryrun(session, dry_run)

        return True, "success"

    def _resolve_complete_session(self, ImportSession: type["ImportSession"]) -> Any:
        """Find or create ImportSession for mode=complete."""
        session = (
            ImportSession.objects.select_for_update()
            .filter(session_key=self.sessid, status=ImportSession.ImportStatus.PENDING)
            .first()
        )

        if not session:
            logger.warning(f"[COMPLETE] No PENDING session found for {self.sessid}. " "Creating NEW session.")
            session = ImportSession.objects.create(
                session_key=self.sessid,
                status=ImportSession.ImportStatus.PENDING,
                import_type=ImportSession.ImportType.CATALOG,
                report=(f"[{timezone.now()}] Сессия создана по сигналу complete " "(Fix check skipped?).\n"),
            )
            logger.info(f"[COMPLETE] Created NEW session id={session.pk} " f"for sessid={self.sessid}")
        else:
            session.report += f"[{timezone.now()}] Получен сигнал complete.\n"
            session.save(update_fields=["report"])
            logger.info(f"[COMPLETE] Found EXISTING session id={session.pk}, " f"status={session.status}")

        return session

    # _transfer_files_complete removed: unified into _transfer_files(label="COMPLETE")

    def _dispatch_or_dryrun(self, session: "ImportSession", dry_run: bool) -> None:
        """Dispatch Celery task or run dry-run unpack for mode=complete."""
        from apps.products.tasks import process_1c_import_task

        file_service: FileStreamService | None = None
        try:
            file_service = FileStreamService(self.sessid)

            if dry_run:
                zip_files = [f for f in file_service.list_files() if f.lower().endswith(".zip")]
                logger.info(f"[COMPLETE] DRY RUN mode, unpacking {len(zip_files)} ZIPs")
                for zf in zip_files:
                    file_service.unpack_zip(zf, self.import_dir)
                    session.report += f"[{timezone.now()}] DRY RUN: Архив {zf} распакован.\n"
                session.report += f"[{timezone.now()}] DRY RUN: Импорт пропущен.\n"
                session.save(update_fields=["report"])

                if self._mark_cycle_complete(file_service):
                    logger.info(f"[COMPLETE] Exchange cycle marked as complete for {self.sessid}")
            else:
                # Race-fix: перевести session в IN_PROGRESS ДО маркера и ДО dispatch.
                # Это закрывает окно очереди Celery — handle_init guard видит active session
                # ещё до того, как worker подхватит задачу. process_1c_import_task сам
                # повторно установит IN_PROGRESS на старте — операция идемпотентна.
                from apps.products.models import ImportSession

                session.status = ImportSession.ImportStatus.IN_PROGRESS
                session.report += (
                    f"[{timezone.now()}] Celery task queued; session marked IN_PROGRESS " "before complete marker.\n"
                )
                session.save(update_fields=["status", "report", "updated_at"])

                # Маркер — ДО `.delay()` (GH-485): быстрая задача успевает
                # завершиться и убрать каталоги сессии раньше, чем `.delay()`
                # вернёт управление. `remove_session_dirs()` каталог с маркером
                # оставляет, поэтому маркер переживает уборку.
                marked = self._mark_cycle_complete(file_service)

                logger.info(
                    f"[COMPLETE] Dispatching Celery task for " f"session_id={session.pk}, import_dir={self.import_dir}"
                )
                task_result = process_1c_import_task.delay(
                    session.pk,
                    str(self.import_dir),
                    source_filename=self.filename,
                )
                logger.info(f"[COMPLETE] Celery task dispatched: task_id={task_result.id}")
                session.report += f"[{timezone.now()}] Celery task запущен: {task_result.id}\n"
                session.save(update_fields=["report", "updated_at"])

                # «Цикл закрыт целиком»: маркер стоит И задача поставлена. Пишется
                # только здесь, после успешного `.delay()`, — по этой строке
                # считается AC2 GH-485, и при сбое брокера её быть не должно.
                if marked:
                    logger.info(f"[COMPLETE] Exchange cycle marked as complete for {self.sessid}")

        except Exception as e:
            logger.error(f"[COMPLETE] Protocol error: {e}", exc_info=True)
            session.report += f"[{timezone.now()}] ОШИБКА: {e}\n"
            session.save(update_fields=["report"])
            # Задача не поставлена (или архивы не распакованы) — цикл не закрыт,
            # и маркер, поставленный выше, обязан уйти: иначе повторный
            # `complete` получил бы `already_complete` и импорт не случился бы.
            if file_service is not None:
                self._clear_cycle_complete(file_service)

    def _mark_cycle_complete(self, file_service: FileStreamService, label: str = "COMPLETE") -> bool:
        """Поставить маркер `.exchange_complete`, не роняя обработчик.

        Только ставит маркер: строку `Exchange cycle marked as complete` пишет
        вызывающий, когда цикл закрыт целиком. Сбой маркера — не сбой обмена:
        задача импорта всё равно ставится, 1С получает `success`, в `report`
        сессии `ОШИБКА` не попадает.

        Экземпляр `FileStreamService` передаёт вызывающий — тот, что создан из
        модуля `import_orchestrator`: тесты подменяют именно его.

        Returns:
            True, если маркер стоит; False при `OSError` (с WARNING в логе).
        """
        try:
            file_service.mark_complete()
            return True
        except OSError as e:
            logger.warning(f"[{label}] Exchange complete marker not set for {self.sessid}: {e}")
            return False

    def _clear_cycle_complete(self, file_service: FileStreamService) -> None:
        """Снять маркер `.exchange_complete`, не роняя обработчик.

        Зовётся из общего `except` `_dispatch_or_dryrun()`: исключение отсюда
        вылетело бы из `finalize_batch()` и дало бы 1С 500 вместо `success`.
        """
        try:
            file_service.clear_complete()
        except OSError as e:
            logger.warning(f"[COMPLETE] Exchange complete marker not cleared for {self.sessid}: {e}")
