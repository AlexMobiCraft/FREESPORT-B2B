import io
import logging
import re
import shutil
import time
import zipfile
from pathlib import Path
from typing import Any
from xml.etree.ElementTree import ParseError as ETParseError
from xml.sax.saxutils import escape as xml_escape

import defusedxml.ElementTree as defused_ET
from defusedxml.common import DefusedXmlException
from django.conf import settings
from django.contrib.auth import get_backends, login
from django.core.cache import cache
from django.db import DatabaseError, OperationalError, transaction
from django.http import FileResponse, HttpResponse, StreamingHttpResponse
from django.utils import timezone
from rest_framework.views import APIView

from apps.orders.models import Order
from apps.orders.services.order_export import OrderExportService
from apps.orders.services.order_export_status import promote_exported_sub_orders
from apps.orders.services.order_status_import import ImportResult, OrderStatusImportService
from apps.orders.signals import orders_bulk_updated

from .authentication import Basic1CAuthentication, CsrfExemptSessionAuthentication
from .file_service import FileLockError, FileStreamService
from .import_orchestrator import ImportOrchestratorService
from .permissions import Is1CExchangeUser
from .renderers import PlainTextRenderer
from .routing_service import FileRoutingService, session_import_dir, validate_session_segment
from .throttling import OneCAuthThrottle, OneCExchangeThrottle

logger = logging.getLogger(__name__)

EXCHANGE_LOG_SUBDIR = "1c_exchange/logs"
ORDERS_XML_FILENAME = "orders.xml"
ORDERS_ZIP_FILENAME = "orders.zip"
ORDERS_XML_MAX_SIZE = 5 * 1024 * 1024  # 5MB (ADR-004)
MAX_DOCUMENTS_PER_FILE = 1000  # FM4.5: Guard against oversized XML
ORDERS_IMPORT_MAX_RETRIES = 3  # FM5.1/FM5.2: DB retry attempts
XML_TIMESTAMP_SCAN_BYTES = 2048  # Review follow-up: avoid missing timestamp

# Выгрузка заказов БУС: `orders_1_<uuid>.xml`, приходит через `mode=import`.
BUS_ORDERS_PREFIX = "orders"
BUS_ORDERS_SUBDIR = "orders"  # куда оркестратор раскладывает orders*.xml из архива

# Simple regex to count <Документ> tags without full XML parsing
_DOCUMENT_TAG_RE = re.compile(rb"<\xd0\x94\xd0\xbe\xd0\xba\xd1\x83\xd0\xbc\xd0\xb5\xd0\xbd\xd1\x82[\s>/]")

# Regex to detect encoding from XML declaration (AC10)
_XML_ENCODING_RE = re.compile(rb'<\?xml[^>]+encoding=["\']([^"\']+)["\']', re.IGNORECASE)


def _validate_xml_timestamp(xml_data: bytes, max_age_hours: int = 24) -> bool:
    """Check ДатаФормирования attribute is not older than max_age_hours.

    Returns True if timestamp is valid or cannot be parsed (fail-open).
    Returns False only if timestamp is clearly stale.
    """
    try:
        header = xml_data[:XML_TIMESTAMP_SCAN_BYTES]
        match = re.search(
            rb"\xd0\x94\xd0\xb0\xd1\x82\xd0\xb0\xd0\xa4\xd0\xbe\xd1\x80\xd0\xbc"
            rb"\xd0\xb8\xd1\x80\xd0\xbe\xd0\xb2\xd0\xb0\xd0\xbd\xd0\xb8\xd1\x8f"
            rb'="([^"]+)"',
            header,
        )
        if not match:
            return True  # No timestamp — fail-open

        from datetime import datetime as dt
        from datetime import timedelta

        ts_str = match.group(1).decode("utf-8", errors="ignore")
        # Parse ISO format: 2026-02-02T12:00:00
        xml_time = dt.fromisoformat(ts_str)
        if timezone.is_naive(xml_time):
            xml_time = timezone.make_aware(xml_time)
        age = timezone.now() - xml_time
        if age > timedelta(hours=max_age_hours):
            logger.warning(f"[SECURITY] XML ДатаФормирования is {age} old (max {max_age_hours}h)")
            return False
        return True
    except Exception as exc:
        logger.debug(f"[SECURITY] Could not validate XML timestamp: {exc}")
        return True  # Fail-open on parse errors


def _reencode_xml_if_needed(xml_data: bytes) -> bytes:
    """Detect non-UTF-8 encoding from XML declaration and re-encode to UTF-8.

    Supports windows-1251 and other encodings declared in ``<?xml encoding="..."?>``.
    Returns original bytes if already UTF-8 or no encoding declared.
    """
    header = xml_data[:200]
    match = _XML_ENCODING_RE.search(header)
    if not match:
        return xml_data

    declared = match.group(1).decode("ascii", errors="ignore").lower().strip()
    if declared in ("utf-8", "utf8"):
        return xml_data

    try:
        text = xml_data.decode(declared)
        # Replace encoding declaration with utf-8
        text = re.sub(
            r'encoding=["\'][^"\']+["\']',
            'encoding="utf-8"',
            text,
            count=1,
        )
        logger.info(f"[ORDERS IMPORT] Re-encoded XML from {declared} to UTF-8")
        return text.encode("utf-8")
    except (UnicodeDecodeError, LookupError) as exc:
        logger.warning(f"[ORDERS IMPORT] Failed to re-encode from {declared}: {exc}")
        return xml_data


def _is_bus_orders_xml(name: str) -> bool:
    """`orders*.xml` без учёта регистра (имя файла или члена архива)."""
    lower = Path(name.replace("\\", "/")).name.lower()
    return lower.startswith(BUS_ORDERS_PREFIX) and lower.endswith(".xml")


def _run_orders_status_import(service: OrderStatusImportService, xml_data: bytes) -> ImportResult:
    """`service.process` с повторами на временных ошибках БД (FM5.1/FM5.2).

    Общий для прежнего пути `filename=orders.xml` и маршрута выгрузки БУС.
    `OperationalError` последней попытки пробрасывается наверх.
    """
    last_db_error = None
    for attempt in range(ORDERS_IMPORT_MAX_RETRIES):
        try:
            return service.process(xml_data)
        except OperationalError as e:
            last_db_error = e
            if attempt == ORDERS_IMPORT_MAX_RETRIES - 1:
                raise
            logger.warning(f"[ORDERS IMPORT] DB error, retry {attempt + 1}: {e}")
            time.sleep(0.5 * (attempt + 1))
    raise RuntimeError(f"Service returned no result: {last_db_error}")


def _get_exchange_log_dir() -> Path:
    """Return the private directory for exchange audit logs.

    Uses ``settings.EXCHANGE_LOG_DIR`` when configured, otherwise falls back
    to ``BASE_DIR / "var" / EXCHANGE_LOG_SUBDIR`` which is NOT inside
    MEDIA_ROOT (and therefore not publicly accessible).
    """
    custom = getattr(settings, "EXCHANGE_LOG_DIR", None)
    if custom:
        return Path(custom)
    return Path(settings.BASE_DIR) / "var" / EXCHANGE_LOG_SUBDIR


def _save_exchange_log(filename: str, content: bytes | str, is_binary: bool = False) -> None:
    """Save a copy of exchange output to a private log directory for audit."""
    try:
        log_dir = _get_exchange_log_dir()
        log_dir.mkdir(parents=True, exist_ok=True)
        timestamp = timezone.now().strftime("%Y%m%d_%H%M%S")
        filepath = log_dir / f"{timestamp}_{filename}"
        if is_binary:
            if isinstance(content, str):
                content = content.encode("utf-8")
            filepath.write_bytes(content)
        else:
            if isinstance(content, bytes):
                content = content.decode("utf-8")
            filepath.write_text(content, encoding="utf-8")
    except Exception as e:
        logger.error(f"[EXCHANGE LOG] Failed to save audit log {filename}: {e}")


def _copy_file_to_log(source_path: Path, filename: str) -> None:
    """Copy a file to the exchange log directory without loading it into RAM.

    This avoids OOM issues when logging large XML/ZIP files by using
    filesystem-level copy instead of reading content into memory.
    """
    try:
        log_dir = _get_exchange_log_dir()
        log_dir.mkdir(parents=True, exist_ok=True)
        timestamp = timezone.now().strftime("%Y%m%d_%H%M%S")
        dest_path = log_dir / f"{timestamp}_{filename}"
        shutil.copy2(source_path, dest_path)
    except Exception as e:
        logger.error(f"[EXCHANGE LOG] Failed to copy audit log {filename}: {e}")


class ICExchangeView(APIView):
    def _get_exchange_identity(self, request):
        """
        Return a unique exchange identity per session to avoid race conditions.

        Uses session_key which is unique per browser/1C client connection.
        This ensures multiple concurrent 1C exchanges don't interfere with
        each other's temp files and import directories.
        """
        # Prefer explicit sessid from query params (for 1C compatibility)
        sessid = request.query_params.get("sessid")
        if sessid:
            return sessid

        # Fall back to Django session key (unique per connection)
        return request.session.session_key

    """
    Main entry point for 1C exchange protocol.
    Handles authentication, file uploads, and import triggering.

    Protocol Flow:
    1. GET /?mode=checkauth -> establishment of session (Basic Auth)
    2. GET /?mode=init -> capability negotiation (Session Cookie)
    3. POST /?mode=file&filename=... -> chunked file upload (Session Cookie)
    4. GET /?mode=import&filename=... -> trigger import task (Session Cookie)

    Official Documentation:
    https://dev.1c-bitrix.ru/api_help/sale/algorithms/data_2_site.php
    """

    authentication_classes = [Basic1CAuthentication, CsrfExemptSessionAuthentication]
    permission_classes = [Is1CExchangeUser]
    renderer_classes = [PlainTextRenderer]
    throttle_classes = [OneCExchangeThrottle]

    def get(self, request, *args, **kwargs):
        mode = request.query_params.get("mode")

        if mode == "checkauth":
            return self.handle_checkauth(request)
        elif mode == "init":
            return self.handle_init(request)
        elif mode == "info":
            return self.handle_info(request)
        elif mode == "import":
            return self.handle_import(request)
        elif mode == "query":
            return self.handle_query(request)
        elif mode == "success":
            return self.handle_success(request)
        elif mode == "complete":
            return self.handle_complete(request)
        elif mode == "deactivate":
            return self.handle_complete(request)

        return HttpResponse("failure\nUnknown mode", content_type="text/plain; charset=utf-8")

    def post(self, request, *args, **kwargs):
        """
        Handle POST requests.
        Some 1C configurations send checkauth or init via POST.
        Also handles file uploads (mode=file).
        """
        mode = request.query_params.get("mode")

        if mode == "checkauth":
            return self.handle_checkauth(request)
        elif mode == "init":
            return self.handle_init(request)
        elif mode == "info":
            return self.handle_info(request)
        elif mode == "file":
            return self.handle_file_upload(request)
        elif mode == "import":
            return self.handle_import(request)
        elif mode == "query":
            return self.handle_query(request)
        elif mode == "success":
            return self.handle_success(request)
        elif mode == "complete":
            return self.handle_complete(request)
        elif mode == "deactivate":
            # mode=deactivate is just a notification that 1C finished exchange
            # No need to create a session or process anything
            logger.info("[DEACTIVATE] Exchange completed notification from 1C")
            return HttpResponse("success", content_type="text/plain; charset=utf-8")

        return HttpResponse("failure\nUnknown mode (POST)", content_type="text/plain; charset=utf-8")

    def handle_import(self, request):
        """
        Handle the import command from 1C.

        IMPORTANT: In incremental mode ("Выгружать только измененные объекты"),
        1C does NOT send mode=complete. It expects mode=import to trigger
        the actual import processing.

        Delegates to ImportOrchestratorService (Fat Services, Thin Views).
        """
        sessid = self._get_exchange_identity(request)
        filename = request.query_params.get("filename", "unknown")

        if not sessid:
            logger.warning("[IMPORT] Request rejected: No identifier found.")
            return HttpResponse("failure\nMissing sessid", content_type="text/plain; charset=utf-8")

        # Выгрузка заказов БУС — статусы, а не каталог. Ровно `orders.xml` идёт
        # прежним путём (он обрабатывается ещё на `mode=file`).
        if (
            request.query_params.get("type") == "sale"
            and _is_bus_orders_xml(filename)
            and Path(filename).name.lower() != ORDERS_XML_FILENAME
        ):
            return self._handle_bus_orders_import(sessid)

        orchestrator = ImportOrchestratorService(sessid, filename)
        success, message = orchestrator.execute()

        if success:
            return HttpResponse("success", content_type="text/plain; charset=utf-8")
        return HttpResponse(
            f"failure\n{message}",
            content_type="text/plain; charset=utf-8",
        )

    def handle_complete(self, request):
        """
        Signal from 1C that all files for the current cycle are uploaded.

        Delegates to ImportOrchestratorService.finalize_batch() following
        the Fat Services / Thin Views pattern.
        """
        sessid = self._get_exchange_identity(request)
        logger.info(f"[COMPLETE] Received mode=complete for sessid={sessid}")

        if not sessid:
            logger.warning("[COMPLETE] Rejected: Missing sessid")
            return HttpResponse("failure\nMissing sessid", content_type="text/plain; charset=utf-8")

        dry_run = request.query_params.get("dry_run") == "1"
        orchestrator = ImportOrchestratorService(sessid, "complete")
        success, message = orchestrator.finalize_batch(dry_run=dry_run)

        if success:
            return HttpResponse("success", content_type="text/plain; charset=utf-8")
        return HttpResponse(
            f"failure\n{message}",
            content_type="text/plain; charset=utf-8",
        )

    def handle_checkauth(self, request):
        """
        Initializes session and returns cookie info to 1C.
        """
        # AC12: Stricter rate limit for auth attempts
        auth_throttle = OneCAuthThrottle()
        if not auth_throttle.allow_request(request, self):
            logger.warning("[SECURITY] Auth rate limit exceeded")
            return HttpResponse(
                "failure\nRate limit exceeded",
                content_type="text/plain; charset=utf-8",
                status=429,
            )
        # Create a session for subsequent requests
        # In DRF, request is rest_framework.request.Request, underlying is ._request

        # Ensure backend is set for login to work
        # Use configured backend from settings instead of hardcoded path
        if not hasattr(request.user, "backend"):
            backends = get_backends()
            if backends:
                backend = backends[0]
                request.user.backend = f"{backend.__module__}.{backend.__class__.__name__}"
            else:
                request.user.backend = (
                    settings.AUTHENTICATION_BACKENDS[0]
                    if hasattr(settings, "AUTHENTICATION_BACKENDS") and settings.AUTHENTICATION_BACKENDS
                    else "django.contrib.auth.backends.ModelBackend"
                )

        login(request._request, request.user)

        # Use the actual Django session cookie name so 1C sends back the correct cookie
        cookie_name = settings.SESSION_COOKIE_NAME
        session_id = request.session.session_key

        # If session_id is still None, ensure it's saved.
        if not session_id:
            request.session.save()
            session_id = request.session.session_key

        response_text = f"success\n{cookie_name}\n{session_id}"
        return HttpResponse(response_text, content_type="text/plain; charset=utf-8")

    def handle_info(self, request):
        """
        Handle mode=info request from Bitrix component sale.export.1c.

        Returns an XML directory of order statuses (and an empty payment systems
        block) so 1C can pre-fill its status mapping table when the user clicks
        "Загрузить с сайта" in the order exchange settings.

        Reference (Bitrix component source):
        bitrix/components/bitrix/sale.export.1c/component.php — branch
        ``elseif($_GET["mode"] == "info")`` builds the same structure with the
        following tag names from the russian language file:
            CC_BSC1_DI_GENERAL = "Справочник"
            CC_BSC1_DI_STATUSES = "Cтатусы"  (note: leading char is LATIN "C")
            CC_BSC1_DI_PS = "ПлатежныеСистемы"
            CC_BSC1_DI_ELEMENT = "Элемент"
            CC_BSC1_DI_ID = "Ид"
            CC_BSC1_DI_NAME = "Название"
        Encoding is windows-1251 to match Bitrix and 1С expectations.
        """
        from apps.orders.constants import STATUS_MAPPING

        exchange_cfg = getattr(settings, "ONEC_EXCHANGE", {})
        # Mirror OrderExportService._get_order_defaults(): fallback to "Не согласован"
        # when ORDER_DEFAULTS is absent, None, or lacks a STATUS key.
        defaults = exchange_cfg.get("ORDER_DEFAULTS") or {}
        default_status = defaults.get("STATUS", "Не согласован")

        # Source statuses: keys of STATUS_MAPPING + default export status when set,
        # preserving order and uniqueness. STATUS_MAPPING.keys() are the values
        # backend can accept back from 1С; default_status is what backend itself
        # sends to 1С as initial order status, so 1С must be able to map it too.
        status_names: list[str] = list(STATUS_MAPPING.keys())
        if default_status not in status_names:
            status_names.append(default_status)

        # ВАЖНО: первый символ в "Cтатусы" — латинская "C" (как в языковом файле
        # Bitrix). Нарушение этого нюанса приведёт к несовместимости с компонентом
        # bitrix:sale.export.1c, который сравнивает имена тегов посимвольно.
        parts: list[str] = ['<?xml version="1.0" encoding="windows-1251"?>', "<Справочник>", "\t<Cтатусы>"]
        for name in status_names:
            safe = xml_escape(name)
            parts.append("\t\t<Элемент>")
            parts.append(f"\t\t\t<Ид>{safe}</Ид>")
            parts.append(f"\t\t\t<Название>{safe}</Название>")
            parts.append("\t\t</Элемент>")
        parts.append("\t</Cтатусы>")
        parts.append("\t<ПлатежныеСистемы></ПлатежныеСистемы>")
        parts.append("</Справочник>")

        xml_text = "\n".join(parts)
        body = xml_text.encode("windows-1251", errors="xmlcharrefreplace")

        logger.info(f"[INFO MODE] Returned {len(status_names)} order statuses to 1C")
        return HttpResponse(body, content_type="text/xml; charset=windows-1251")

    def handle_init(self, request):
        """
        Capability negotiation (mode=init).
        Implementation of the 'Complete Flag' logic.
        """
        sessid = self._get_exchange_identity(request)
        if not sessid:
            return HttpResponse("failure\nNo session", content_type="text/plain; charset=utf-8")

        try:
            file_service = FileStreamService(sessid)

            # If the PREVIOUS exchange was marked as complete,
            # this 'init' starts a NEW cycle -> Full Cleanup.
            if file_service.is_complete():
                # Race-fix: DB-check ДО cleanup_session(force=True), потому что cleanup_session
                # удаляет marker `.exchange_complete` вместе с прочими файлами session_dir.
                # При DB-исключении marker должен остаться, чтобы следующий init мог повторить попытку.
                from apps.products.models import ImportSession

                try:
                    active_sessions = ImportSession.objects.filter(
                        status=ImportSession.ImportStatus.IN_PROGRESS
                    ).count()
                except DatabaseError as db_err:
                    logger.warning(
                        f"[INIT] Active sessions check failed for {sessid}: {db_err}. "
                        "Skipping cleanup; marker preserved for retry on next init."
                    )
                else:
                    if active_sessions > 0:
                        # Race-skip: пропускаем ВЕСЬ destructive cleanup-блок и сохраняем marker.
                        # Marker `.exchange_complete` остаётся, чтобы следующий handle_init
                        # повторил guard, когда active==0 и cleanup станет безопасным.
                        logger.info(
                            f"Skipping import dir cleanup — {active_sessions} sessions in progress "
                            f"(sessid={sessid})"
                        )
                    else:
                        logger.info(f"New exchange cycle detected for {sessid}. Performing full cleanup.")
                        file_service.cleanup_session(force=True)

                        # Убрать и каталог обмена ЭТОЙ сессии, чтобы старые XML-сегменты
                        # не зацикливали обмен. Соседние каталоги не затрагиваются —
                        # их подберёт периодическая cleanup_stale_exchange_dirs.
                        from .routing_service import FileRoutingService

                        routing_service = FileRoutingService(sessid)
                        routing_service.cleanup_import_dir(force=True)

                        file_service.clear_complete()
            else:
                logger.info(f"Continuing existing exchange cycle for {sessid}. Accumulating files.")
        except Exception as e:
            logger.warning(f"Init cleanup logic fail: {e}")

        exchange_cfg = getattr(settings, "ONEC_EXCHANGE", {})
        zip_support = exchange_cfg.get("ZIP_SUPPORT", True)
        file_limit = exchange_cfg.get("FILE_LIMIT_BYTES", 100 * 1024 * 1024)

        exchange_type = request.query_params.get("type", "")
        if exchange_type == "sale":
            version = "2.09"
        else:
            version = exchange_cfg.get("COMMERCEML_VERSION", "3.1")

        response_text = (
            f"zip={'yes' if zip_support else 'no'}\nfile_limit={file_limit}\n" f"sessid={sessid}\nversion={version}\n"
        )
        return HttpResponse(response_text, content_type="text/plain; charset=utf-8")

    def _aggregate_master_sent_to_1c(self, sub_ids, now):
        """После пометки субзаказов — пометить мастеров, у которых ВСЕ sub_orders отправлены.

        Args:
            sub_ids: PK субзаказов, которые были только что помечены sent_to_1c=True.
            now: timestamp для sent_to_1c_at / updated_at.
        Returns:
            list master_id, которые были дополнительно помечены в рамках этой агрегации.
        """
        if not sub_ids:
            return []
        master_ids = set(
            Order.objects.filter(pk__in=sub_ids, parent_order__isnull=False).values_list("parent_order_id", flat=True)
        )
        aggregated: list[int] = []
        for master_id in master_ids:
            has_pending = Order.objects.filter(parent_order_id=master_id, sent_to_1c=False).exists()
            if not has_pending:
                updated = Order.objects.filter(pk=master_id, sent_to_1c=False, is_master=True).update(
                    sent_to_1c=True, sent_to_1c_at=now, updated_at=now
                )
                if updated > 0:
                    aggregated.append(master_id)
        return aggregated

    def _claim_unsent_sub_orders(self, queryset, now):
        """Пометить ещё не отправленные субзаказы из `queryset` отправленными.

        Строки блокируются `SELECT ... FOR UPDATE` до конца транзакции вызывающего.
        Параллельное подтверждение той же пачки ждёт коммита первого, после чего
        PostgreSQL перепроверяет условие `sent_to_1c=False` и пропускает уже
        помеченные строки. Поэтому список впервые отправленных не устаревает:
        субзаказ, который менеджер успел вернуть в «Новый», второе подтверждение
        не переведёт в «В обработке» повторно.

        Returns:
            (PK впервые помеченных субзаказов, число обновлённых строк).
        """
        claimed_ids = list(
            queryset.filter(sent_to_1c=False).select_for_update().order_by("pk").values_list("pk", flat=True)
        )
        if not claimed_ids:
            return [], 0
        updated = Order.objects.filter(pk__in=claimed_ids, sent_to_1c=False).update(
            sent_to_1c=True,
            sent_to_1c_at=now,
            updated_at=now,
        )
        return claimed_ids, updated

    def _mark_previous_query_as_sent(self, request):
        """Mark orders from previous query as sent (implicit success).

        1С УТ 11 does not send mode=success after processing orders.
        Instead, it sends another mode=query. A repeated query means the
        previous batch was successfully processed, so we mark those orders
        as sent_to_1c=True before returning new results.
        """
        cache_key = f"1c_exported_ids_{request.session.session_key}"
        prev_ids = cache.get(cache_key)
        if not prev_ids:
            return

        now = timezone.now()
        with transaction.atomic():
            # AC9: обновляем ТОЛЬКО субзаказы; мастера — только через _aggregate_master_sent_to_1c
            # sub_ids — все sub-order PK из prev_ids (для агрегации мастеров)
            sub_ids = list(
                Order.objects.filter(
                    pk__in=prev_ids,
                    is_master=False,
                ).values_list("pk", flat=True)
            )
            # sub_ids_to_update — только впервые помеченные (под блокировкой строк)
            sub_ids_to_update, updated = self._claim_unsent_sub_orders(Order.objects.filter(pk__in=sub_ids), now)
            # Агрегация по ВСЕМ sub_ids, не только обновлённым
            aggregated_master_ids = self._aggregate_master_sent_to_1c(sub_ids, now)
            # Статус в кабинете: «Новый» → «В обработке» только у впервые отправленных
            promote_exported_sub_orders(sub_ids_to_update, now)

        if updated > 0 or aggregated_master_ids:
            logger.info(
                f"[EXPORT IMPLICIT SUCCESS] Marked {updated} sub-orders as sent_to_1c, "
                f"aggregated {len(aggregated_master_ids)} masters "
                f"(implicit confirmation via repeated query)"
            )
            # AC11 / Decision batch 9: order_ids = только реально обновлённые sub PK
            # (sub_ids_to_update). sub_ids (all-history) используется ТОЛЬКО для
            # _aggregate_master_sent_to_1c. Это предотвращает переизлучение чужих
            # PK из предыдущих batch в downstream-обработчики.
            orders_bulk_updated.send(
                sender=Order,
                order_ids=sub_ids_to_update,
                updated_count=updated,
                field="sent_to_1c",
                timestamp=now,
                master_order_ids=aggregated_master_ids,
            )

        # Clean up previous state
        cache.delete(cache_key)
        if "last_1c_query_time" in request.session:
            del request.session["last_1c_query_time"]

    def handle_query(self, request):
        """
        Handle order export requests (mode=query).
        Protocol: GET /?mode=query[&zip=yes]
        Returns XML (or ZIP) with pending orders for 1C.

        Memory optimization: Uses streaming for XML responses to avoid
        materializing large exports in RAM. For ZIP, uses tempfile to
        avoid doubling memory pressure.
        """
        # 1С УТ 11 sends repeated query instead of mode=success.
        # Treat a repeated query as implicit confirmation of previous batch.
        self._mark_previous_query_as_sent(request)

        query_time = timezone.now()

        # Экспортируем только субзаказы (is_master=False). Мастер-заказы — агрегирующие, в 1С не попадают.
        orders = (
            Order.objects.filter(
                sent_to_1c=False,
                export_skipped=False,
                created_at__lte=query_time,
                is_master=False,
                parent_order__isnull=False,
            )
            .select_related("user", "parent_order")
            .prefetch_related("items__variant", "items__product")
        )

        exchange_type = request.query_params.get("type", "")
        if exchange_type == "sale":
            schema_ver = "2.09"
        else:
            exchange_cfg = getattr(settings, "ONEC_EXCHANGE", {})
            schema_ver = str(exchange_cfg.get("COMMERCEML_VERSION", "3.1"))

        service = OrderExportService(schema_version=schema_ver)
        use_zip = request.query_params.get("zip", "").lower() == "yes"

        import tempfile

        exported_ids: list[int] = []
        skipped_ids: list[int] = []

        if use_zip:
            # ZIP mode: Stream XML to temp file, then compress and stream response
            # Using NamedTemporaryFile to allow FileResponse streaming
            xml_tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".xml")
            try:
                for chunk in service.generate_xml_streaming(orders, exported_ids, skipped_ids):
                    xml_tmp.write(chunk.encode("utf-8"))
                xml_tmp.close()

                # Mark skipped orders to prevent poison queue
                if skipped_ids:
                    Order.objects.filter(pk__in=skipped_ids).update(export_skipped=True)
                    logger.info(f"Marked {len(skipped_ids)} orders as export_skipped")

                # Store session/cache state after successful generation
                request.session["last_1c_query_time"] = query_time.isoformat()
                cache_key = f"1c_exported_ids_{request.session.session_key}"
                cache.set(cache_key, exported_ids, timeout=3600)

                # Create ZIP in a named temp file for streaming
                zip_tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".zip")
                try:
                    with zipfile.ZipFile(zip_tmp, "w", zipfile.ZIP_DEFLATED) as zf:
                        zf.write(xml_tmp.name, ORDERS_XML_FILENAME)
                    zip_tmp.close()

                    # Save audit log via file copy (avoids loading into RAM)
                    if exported_ids:
                        _copy_file_to_log(Path(zip_tmp.name), ORDERS_ZIP_FILENAME)

                    # Stream ZIP file as response
                    response = FileResponse(
                        open(zip_tmp.name, "rb"),
                        content_type="application/zip",
                        as_attachment=True,
                        filename=ORDERS_ZIP_FILENAME,
                    )
                    # Mark temp file for cleanup after response is sent
                    zip_path = Path(zip_tmp.name)
                    response._resource_closers.append(lambda p=zip_path: p.unlink(missing_ok=True))  # type: ignore
                    return response
                finally:
                    # Cleanup XML temp file
                    Path(xml_tmp.name).unlink(missing_ok=True)
            except Exception:
                # Cleanup on error
                Path(xml_tmp.name).unlink(missing_ok=True)
                raise

        # Non-ZIP: Stream XML directly via FileResponse
        xml_file = tempfile.NamedTemporaryFile(delete=False, suffix=".xml", mode="w", encoding="utf-8")
        try:
            for chunk in service.generate_xml_streaming(orders, exported_ids, skipped_ids):
                xml_file.write(chunk)
            xml_file.close()

            # Mark skipped orders to prevent poison queue
            if skipped_ids:
                Order.objects.filter(pk__in=skipped_ids).update(export_skipped=True)
                logger.info(f"Marked {len(skipped_ids)} orders as export_skipped")

            # Store session/cache state after successful generation
            request.session["last_1c_query_time"] = query_time.isoformat()
            cache_key = f"1c_exported_ids_{request.session.session_key}"
            cache.set(cache_key, exported_ids, timeout=3600)

            # Save audit log via file copy (avoids loading into RAM).
            # Пустой ответ не копируем: 1С спрашивает заказы каждые 5 минут, и на
            # постоянном томе копии пустых выгрузок копились бы десятками тысяч в год.
            # Что ответ был пустым, видно и по размеру ответа в логе nginx.
            if exported_ids:
                _copy_file_to_log(Path(xml_file.name), ORDERS_XML_FILENAME)

            # Stream XML file as response
            response = FileResponse(
                open(xml_file.name, "rb"),
                content_type="application/xml",
            )
            # Mark temp file for cleanup after response is sent
            xml_path = Path(xml_file.name)
            response._resource_closers.append(lambda p=xml_path: p.unlink(missing_ok=True))  # type: ignore
            return response
        except Exception:
            # Cleanup on error
            Path(xml_file.name).unlink(missing_ok=True)
            raise

    def handle_success(self, request):
        """
        Handle order export confirmation (mode=success).
        Marks ONLY orders that were actually exported in the last query as sent_to_1c=True.
        Uses exported_order_ids from session to ensure data integrity.
        """
        last_query_iso = request.session.get("last_1c_query_time")
        cache_key = f"1c_exported_ids_{request.session.session_key}"
        exported_ids = cache.get(cache_key)

        if not last_query_iso:
            logger.warning(
                "[EXPORT SUCCESS] No last_1c_query_time in session — "
                "cannot determine which orders to mark. Returning failure."
            )
            return HttpResponse(
                "failure\nNo prior query timestamp in session",
                content_type="text/plain; charset=utf-8",
            )

        if exported_ids is None:
            # Fallback: use time-window based update when cache is lost
            # This is less precise but prevents complete failure after long imports
            logger.warning(
                "[EXPORT SUCCESS] Cache entry for exported_ids is missing "
                "(eviction or restart) — using time-window fallback."
            )
            try:
                from datetime import datetime

                last_query_time = datetime.fromisoformat(last_query_iso)
                if timezone.is_naive(last_query_time):
                    last_query_time = timezone.make_aware(last_query_time)

                # Fallback: mark only sub-orders in the time window (AC10)
                now = timezone.now()
                with transaction.atomic():
                    # AC10 (2026-04-21 rework): fallback работает только с
                    # фактически затронутыми sub-order — touched-only поведение.
                    # fallback_sub_ids_to_update — единственный набор для
                    # update(...), _aggregate_master_sent_to_1c(...) и
                    # orders_bulk_updated.order_ids. Repair-сценарий, где
                    # sub-order уже помечены, а master ещё нет, решается
                    # отдельной management-командой, а не побочным эффектом
                    # mode=success.
                    fallback_sub_ids_to_update, updated = self._claim_unsent_sub_orders(
                        Order.objects.filter(
                            export_skipped=False,
                            created_at__lte=last_query_time,
                            is_master=False,
                            parent_order__isnull=False,
                        ),
                        now,
                    )
                    # Агрегация только по реально обновлённым sub-order.
                    # При updated == 0 агрегация не запускается.
                    if updated > 0:
                        aggregated_master_ids = self._aggregate_master_sent_to_1c(fallback_sub_ids_to_update, now)
                        promote_exported_sub_orders(fallback_sub_ids_to_update, now)
                    else:
                        aggregated_master_ids = []

                logger.info(
                    f"[EXPORT SUCCESS] Fallback: marked {updated} sub-orders as sent_to_1c "
                    f"(time-window: created_at <= {last_query_time}), "
                    f"aggregated {len(aggregated_master_ids)} masters"
                )

                # Signal audit (QuerySet.update bypasses post_save).
                # Touched-only rework (2026-04-21): если ни один sub-order
                # фактически не был обновлён — fallback не агрегирует master
                # и не эмитит сигнал. Это предотвращает repair-эффект для
                # всего окна created_at <= last_query_time.
                if updated > 0:
                    orders_bulk_updated.send(
                        sender=Order,
                        order_ids=fallback_sub_ids_to_update,
                        updated_count=updated,
                        field="sent_to_1c",
                        timestamp=now,
                        master_order_ids=aggregated_master_ids,
                    )

                # Clean up session state
                del request.session["last_1c_query_time"]
                return HttpResponse("success", content_type="text/plain; charset=utf-8")
            except Exception as e:
                logger.error(f"[EXPORT SUCCESS] Fallback failed: {e}")
                return HttpResponse(
                    "failure\nExported order IDs lost from cache — retry query first",
                    content_type="text/plain; charset=utf-8",
                )

        if not exported_ids:
            logger.info("[EXPORT SUCCESS] No orders were exported in last query — nothing to mark.")
            # Clean up session state
            del request.session["last_1c_query_time"]
            cache.delete(cache_key)
            return HttpResponse("success", content_type="text/plain; charset=utf-8")

        now = timezone.now()
        with transaction.atomic():
            # AC9: обновляем ТОЛЬКО субзаказы; мастера — только через _aggregate_master_sent_to_1c
            # sub_ids — все sub-order PK из exported_ids (для агрегации мастеров)
            sub_ids = list(
                Order.objects.filter(
                    pk__in=exported_ids,
                    is_master=False,
                ).values_list("pk", flat=True)
            )
            # sub_ids_to_update — только впервые помеченные (под блокировкой строк)
            sub_ids_to_update, updated = self._claim_unsent_sub_orders(Order.objects.filter(pk__in=sub_ids), now)
            # Агрегация по ВСЕМ sub_ids, не только обновлённым
            aggregated_master_ids = self._aggregate_master_sent_to_1c(sub_ids, now)
            # Статус в кабинете: «Новый» → «В обработке» только у впервые отправленных
            promote_exported_sub_orders(sub_ids_to_update, now)

        logger.info(
            f"[EXPORT SUCCESS] Marked {updated} sub-orders as sent_to_1c "
            f"(of {len(exported_ids)} exported), aggregated {len(aggregated_master_ids)} masters"
        )

        # AC11: сигнал эмитится даже если sub-orders уже были помечены, но мастер агрегирован
        # Decision batch 9: order_ids = только реально обновлённые sub PK (sub_ids_to_update).
        # sub_ids (all-history) используется ТОЛЬКО для _aggregate_master_sent_to_1c.
        if updated > 0 or aggregated_master_ids:
            orders_bulk_updated.send(
                sender=Order,
                order_ids=sub_ids_to_update,
                updated_count=updated,
                field="sent_to_1c",
                timestamp=now,
                master_order_ids=aggregated_master_ids,
            )

        # Clear the session/cache state to prevent double-processing
        del request.session["last_1c_query_time"]
        cache.delete(cache_key)

        return HttpResponse("success", content_type="text/plain; charset=utf-8")

    def _handle_orders_xml(self, request: Any) -> HttpResponse:
        """Handle orders.xml import synchronously (ADR-001).

        Unlike catalog files (streamed to disk), orders.xml is processed
        inline because:
        1. It's typically small (<1MB)
        2. 1C expects immediate status response
        3. No need for mode=import follow-up
        """
        try:
            # ADR-004: Check file size BEFORE reading
            content_length = int(request.META.get("CONTENT_LENGTH", 0))
            if content_length > ORDERS_XML_MAX_SIZE:
                logger.warning(f"[ORDERS IMPORT] Rejected: file too large ({content_length} bytes)")
                return HttpResponse(
                    "failure\nFile too large for inline processing",
                    content_type="text/plain; charset=utf-8",
                )

            # Read body with hard limit (avoid reading oversized payloads)
            xml_data = request._request.read(ORDERS_XML_MAX_SIZE + 1)

            if len(xml_data) > ORDERS_XML_MAX_SIZE:
                logger.warning(f"[ORDERS IMPORT] Rejected: file too large ({len(xml_data)} bytes)")
                return HttpResponse(
                    "failure\nFile too large for inline processing",
                    content_type="text/plain; charset=utf-8",
                )

            # FM1.1: Body integrity check
            if content_length > 0 and len(xml_data) != content_length:
                logger.warning(f"[ORDERS IMPORT] Truncated body: expected {content_length}, " f"got {len(xml_data)}")
                return HttpResponse(
                    "failure\nIncomplete request body",
                    content_type="text/plain; charset=utf-8",
                )

            # AC10: Detect and re-encode windows-1251 if needed
            xml_data = _reencode_xml_if_needed(xml_data)

            # AC13: Reject stale XML (anti-replay)
            if not _validate_xml_timestamp(xml_data):
                logger.warning("[SECURITY] Stale XML rejected")
                return HttpResponse(
                    "failure\nXML timestamp too old",
                    content_type="text/plain; charset=utf-8",
                )

            # ADR-005: Audit log BEFORE processing (for recovery)
            _save_exchange_log(ORDERS_XML_FILENAME, xml_data, is_binary=True)

            # FM4.5: Guard against oversized XML
            doc_count = len(_DOCUMENT_TAG_RE.findall(xml_data))
            if doc_count > MAX_DOCUMENTS_PER_FILE:
                logger.warning(f"[ORDERS IMPORT] Too many documents: {doc_count} " f"(max {MAX_DOCUMENTS_PER_FILE})")
                return HttpResponse(
                    "failure\nToo many documents",
                    content_type="text/plain; charset=utf-8",
                )

            # FM5.1/FM5.2: Retry on transient DB errors
            result = _run_orders_status_import(OrderStatusImportService(), xml_data)

            parse_error = next(
                (err for err in result.errors if "xml parse error" in err.lower()),
                None,
            )
            if parse_error:
                logger.warning(f"[ORDERS IMPORT] Malformed XML: {parse_error}")
                return HttpResponse(
                    "failure\nMalformed XML",
                    content_type="text/plain; charset=utf-8",
                )
            security_error = next(
                (err for err in result.errors if "xml security error" in err.lower()),
                None,
            )
            if security_error:
                logger.warning(f"[ORDERS IMPORT] XML security violation: {security_error}")
                return HttpResponse(
                    "failure\nXML security violation",
                    content_type="text/plain; charset=utf-8",
                )

            # Log metrics
            logger.info(
                f"[ORDERS IMPORT] processed={result.processed}, "
                f"updated={result.updated}, skipped={result.skipped}, "
                f"aggregated_masters={result.aggregated_master_count}, "
                f"not_found={result.not_found}, errors={len(result.errors)}"
            )

            # AC9/Pre-mortem #1: Alert on zero processed from non-empty XML
            if result.processed == 0 and len(xml_data) > 100:
                logger.error(
                    "[ORDERS IMPORT] Zero documents processed from non-empty XML " f"(body size={len(xml_data)} bytes)"
                )

            if result.errors:
                logger.warning(f"[ORDERS IMPORT] Errors: {result.errors[:5]}")

            # ADR-003: Partial Success = Success
            if result.updated > 0 or not result.errors:
                return HttpResponse("success", content_type="text/plain; charset=utf-8")

            # Complete failure: nothing updated AND errors present
            summary = f"processed={result.processed}, updated={result.updated}, " f"errors={len(result.errors)}"
            return HttpResponse(
                f"failure\nNo orders updated. {summary}",
                content_type="text/plain; charset=utf-8",
            )

        except (ETParseError, DefusedXmlException) as e:
            logger.error(f"[ORDERS IMPORT] XML error: {e}")
            if isinstance(e, DefusedXmlException):
                return HttpResponse(
                    "failure\nXML security violation",
                    content_type="text/plain; charset=utf-8",
                )
            return HttpResponse(
                "failure\nMalformed XML",
                content_type="text/plain; charset=utf-8",
            )
        except Exception as e:
            logger.exception(f"[ORDERS IMPORT] Failed: {e}")
            return HttpResponse(
                "failure\nInternal error",
                content_type="text/plain; charset=utf-8",
            )

    def _collect_bus_orders_sources(self, sessid: str) -> tuple[list[tuple[str, bytes]], list[Path]]:
        """Все `orders*.xml` сессии и файлы, которые после разбора нужно удалить.

        Источники:
        - временный каталог сессии: открытые `orders*.xml` и члены `*.zip`
          (читаются по имени, без распаковки на диск). Архив удаляется, только
          если в нём нет ничего, кроме `orders*.xml`: `contragents_*.xml` того же
          пакета заберёт свой `mode=import`;
        - `IMPORT_DIR/<sessid>/orders/` — туда оркестратор раскладывает
          `orders*.xml`, если раньше в этой сессии прошёл `mode=import` другого
          файла и архив уже распакован.

        Raises:
            ValueError: член архива больше `FILE_LIMIT_BYTES`.
        """
        exchange_cfg = getattr(settings, "ONEC_EXCHANGE", {})
        max_member_size = exchange_cfg.get("FILE_LIMIT_BYTES", 100 * 1024 * 1024)

        sources: list[tuple[str, bytes]] = []
        consumed: list[Path] = []

        session_dir = FileStreamService(sessid).session_dir
        if session_dir.is_dir():
            for path in sorted(session_dir.iterdir()):
                if not path.is_file():
                    continue
                if _is_bus_orders_xml(path.name):
                    sources.append((path.name, path.read_bytes()))
                    consumed.append(path)
                elif path.suffix.lower() == ".zip":
                    try:
                        with zipfile.ZipFile(path) as archive:
                            members = [info for info in archive.infolist() if not info.is_dir()]
                            orders_members = [info for info in members if _is_bus_orders_xml(info.filename)]
                            for info in orders_members:
                                if info.file_size > max_member_size:
                                    raise ValueError(
                                        f"{path.name}:{info.filename} is too large ({info.file_size} bytes)"
                                    )
                                sources.append((Path(info.filename).name, archive.read(info.filename)))
                    except zipfile.BadZipFile as exc:
                        logger.warning(f"[BUS ORDERS] Skipping unreadable archive {path.name}: {exc}")
                        continue
                    if orders_members and len(orders_members) == len(members):
                        consumed.append(path)

        orders_dir = session_import_dir(sessid) / BUS_ORDERS_SUBDIR
        if orders_dir.is_dir():
            for path in sorted(orders_dir.iterdir()):
                if path.is_file() and _is_bus_orders_xml(path.name):
                    sources.append((path.name, path.read_bytes()))
                    consumed.append(path)

        return sources, consumed

    @staticmethod
    def _remove_consumed_files(paths: list[Path]) -> None:
        for path in paths:
            try:
                path.unlink(missing_ok=True)
            except OSError as exc:
                logger.warning(f"[BUS ORDERS] Failed to delete {path.name}: {exc}")

    def _handle_bus_orders_import(self, sessid: str) -> HttpResponse:
        """Статусы заказов из выгрузки БУС (`type=sale&mode=import&filename=orders_*.xml`).

        Разбирает все `orders*.xml` сессии в `OrderStatusImportService(bus_format=True)`.
        Импорт каталога не запускается, `ImportSession` не создаётся.

        `failure` — только когда XML нет, он битый или устаревший, либо при
        внутреннем сбое (БД недоступна после повторов, неожиданное исключение).
        Всё остальное — `success`: на `failure` БУС оставляет пакет в
        `БУС_ПакетыВыгрузки` и пересылает его при каждом запуске.
        """
        text_plain = "text/plain; charset=utf-8"
        try:
            validate_session_segment(sessid)
        except ValueError:
            logger.error(f"[BUS ORDERS] Rejected: unsafe sessid {sessid!r}.")
            return HttpResponse("failure\nInvalid session", content_type=text_plain)

        consumed: list[Path] = []
        try:
            try:
                sources, consumed = self._collect_bus_orders_sources(sessid)
            except ValueError as exc:
                logger.warning(f"[BUS ORDERS] Rejected: {exc}")
                return HttpResponse("failure\nOrders XML too large", content_type=text_plain)

            if not sources:
                logger.error(f"[BUS ORDERS] No orders*.xml found for sessid={sessid}")
                return HttpResponse("failure\nOrders XML not found", content_type=text_plain)

            prepared: list[tuple[str, bytes]] = []
            for name, raw in sources:
                # ADR-005: копия каждого файла до разбора.
                _save_exchange_log(name, raw, is_binary=True)
                xml_data = _reencode_xml_if_needed(raw)
                if not _validate_xml_timestamp(xml_data):
                    logger.warning(f"[SECURITY] Stale BUS orders XML rejected: {name}")
                    self._remove_consumed_files(consumed)
                    return HttpResponse("failure\nXML timestamp too old", content_type=text_plain)
                try:
                    defused_ET.fromstring(xml_data)
                except (ETParseError, DefusedXmlException) as exc:
                    logger.error(f"[BUS ORDERS] Malformed XML {name}: {exc}")
                    self._remove_consumed_files(consumed)
                    if isinstance(exc, DefusedXmlException):
                        return HttpResponse("failure\nXML security violation", content_type=text_plain)
                    return HttpResponse("failure\nMalformed XML", content_type=text_plain)
                prepared.append((name, xml_data))

            for name, xml_data in prepared:
                result = _run_orders_status_import(OrderStatusImportService(bus_format=True), xml_data)
                logger.info(
                    f"[BUS ORDERS] {name}: processed={result.processed}, updated={result.updated}, "
                    f"skipped={result.skipped} (non_order={result.skipped_non_order}, "
                    f"no_status={result.skipped_no_status}, regression={result.skipped_status_regression}), "
                    f"aggregated_masters={result.aggregated_master_count}, "
                    f"not_found={result.not_found}, errors={len(result.errors)}"
                )
                if result.errors:
                    logger.warning(f"[BUS ORDERS] {name} errors: {result.errors[:5]}")
                # `process` гасит `OperationalError` пакета и пишет его в `errors`:
                # без `failure` БУС сочтёт пакет принятым, и статусы пропадут.
                if any(err.startswith("Database error") for err in result.errors):
                    logger.error(f"[BUS ORDERS] {name}: database unavailable, package will be resent")
                    return HttpResponse("failure\nInternal error", content_type=text_plain)

            self._remove_consumed_files(consumed)
            return HttpResponse("success", content_type=text_plain)

        except Exception as e:
            logger.exception(f"[BUS ORDERS] Failed: {e}")
            return HttpResponse("failure\nInternal error", content_type=text_plain)

    def handle_file_upload(self, request):
        """
        Handle chunked file uploads from 1C.
        """
        sessid = self._get_exchange_identity(request)
        filename = request.query_params.get("filename")

        if not sessid or not filename:
            logger.error("Upload rejected: session or filename missing.")
            return HttpResponse(
                "failure\nMissing session or filename",
                content_type="text/plain; charset=utf-8",
            )

        # `sessid` становится каталогом во временном корне обмена. Проверка
        # продублирована в `FileStreamService`, здесь она даёт внятный отказ
        # вместо «Internal error» с трейсбеком в логе.
        try:
            validate_session_segment(sessid)
        except ValueError:
            logger.error(f"Upload rejected: unsafe sessid {sessid!r}.")
            return HttpResponse("failure\nInvalid session", content_type="text/plain; charset=utf-8")

        # ADR-002: Route orders.xml to inline processing
        if filename.lower() == ORDERS_XML_FILENAME:
            return self._handle_orders_xml(request)

        exchange_cfg = getattr(settings, "ONEC_EXCHANGE", {})
        file_limit = exchange_cfg.get("FILE_LIMIT_BYTES", 100 * 1024 * 1024)

        try:
            file_service = FileStreamService(sessid)
            wsgi_request = request._request

            with file_service.open_for_write(filename) as writer:
                chunk_size = 64 * 1024
                while True:
                    chunk = wsgi_request.read(chunk_size)
                    if not chunk:
                        break
                    if writer.bytes_written + len(chunk) > file_limit:
                        return HttpResponse(
                            "failure\nFile too large",
                            content_type="text/plain; charset=utf-8",
                        )
                    writer.write(chunk)

            if writer.bytes_written == 0:
                return HttpResponse("failure\nEmpty body", content_type="text/plain; charset=utf-8")

            return HttpResponse("success", content_type="text/plain; charset=utf-8")

        except FileLockError:
            return HttpResponse("failure\nFile busy", content_type="text/plain; charset=utf-8")
        except Exception as e:
            logger.exception(f"Upload error: {e}")
            return HttpResponse("failure\nInternal error", content_type="text/plain; charset=utf-8")
