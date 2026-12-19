"""GH-485: `mode=complete` без ошибки маркера `.exchange_complete`.

На проде каждый `complete` писал `ERROR [COMPLETE] Protocol error: [Errno 2] …
/1c_temp/<sessid>/.exchange_complete` и `ОШИБКА` в report сессии: в цепочке
`checkauth → complete` каталога `1c_temp/<sessid>` нет вовсе, а в сессии с
файлами его успевала снести быстрая задача импорта. Маркер не ставился ни разу.

Тесты идут по строкам матрицы спеки `spec-gh-485-exchange-complete-marker.md`.
Протокол обмена — настоящий (HTTP через view), файловая система — настоящая
(`tmp_path`), XML — закоммиченный срез реальной выгрузки 1С: синтетику проект
запрещает.
"""

from __future__ import annotations

import base64
import logging
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Permission
from django.core.cache import cache
from rest_framework.test import APIClient

from apps.integrations.onec_exchange.file_service import FileStreamService
from apps.integrations.onec_exchange.routing_service import (
    EXCHANGE_COMPLETE_MARKER,
    TEMP_SERVICE_FILE_NAMES,
    FileRoutingService,
)
from apps.products.models import ImportSession

User = get_user_model()

EXCHANGE_URL = "/api/integration/1c/exchange/"
ONEC_FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "1c-data"
# Реальная выгрузка контрагентов: импорт по ней проходит до COMPLETED и до уборки
# каталогов сессии, что и нужно сценарию «задача быстрее HTTP».
CONTRAGENTS_XML = ONEC_FIXTURES / "contragents" / "contragents.xml"

MARKED_LOG = "Exchange cycle marked as complete"
PROTOCOL_ERROR_LOG = "[COMPLETE] Protocol error"
MARKER_NOT_SET_LOG = "Exchange complete marker not set"
MARKER_NOT_CLEARED_LOG = "Exchange complete marker not cleared"


# ---------------------------------------------------------------------------
# Фикстуры
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def clean_cache():
    """Лок каталога импорта и throttle обмена живут в кэше."""
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def onec_user(db):
    user = User.objects.create_user(email="1c_gh485@example.com", password="secure_pass_485")
    # Технический пользователь обмена 1С: право без is_staff, как робот на проде.
    user.user_permissions.add(
        Permission.objects.get(content_type__app_label="integrations", codename="can_exchange_1c")
    )
    return user


@pytest.fixture
def client(onec_user):
    """Клиент после настоящего `checkauth`: дальше 1С ходит по cookie сессии."""
    api_client = APIClient()
    auth_header = "Basic " + base64.b64encode(b"1c_gh485@example.com:secure_pass_485").decode("ascii")
    response = api_client.get(EXCHANGE_URL, data={"mode": "checkauth"}, HTTP_AUTHORIZATION=auth_header)
    assert response.status_code == 200
    lines = response.content.decode("utf-8").replace("\r\n", "\n").split("\n")
    assert lines[0] == "success"
    api_client.cookies[lines[1]] = lines[2]
    return api_client


@pytest.fixture
def sessid(client):
    return client.session.session_key


@pytest.fixture
def dirs(monkeypatch, settings, tmp_path):
    """Приватные каталоги обмена в tmp_path (как `ONEC_EXCHANGE` на проде)."""
    temp_dir = tmp_path / "var" / "onec" / "1c_temp"
    import_dir = tmp_path / "var" / "onec" / "1c_import"
    temp_dir.mkdir(parents=True)
    import_dir.mkdir(parents=True)
    monkeypatch.setattr(settings, "MEDIA_ROOT", str(tmp_path / "media"), raising=False)
    monkeypatch.setattr(
        settings,
        "ONEC_EXCHANGE",
        {**getattr(settings, "ONEC_EXCHANGE", {}), "TEMP_DIR": temp_dir, "IMPORT_DIR": import_dir},
        raising=False,
    )
    return {"temp": temp_dir, "imports": import_dir}


@pytest.fixture
def celery_eager():
    """Задача импорта исполняется по-настоящему, внутри `.delay()`."""
    from freesport.celery import app as celery_app

    previous_eager = celery_app.conf.task_always_eager
    previous_propagates = celery_app.conf.task_eager_propagates
    celery_app.conf.task_always_eager = True
    celery_app.conf.task_eager_propagates = False
    try:
        yield
    finally:
        celery_app.conf.task_always_eager = previous_eager
        celery_app.conf.task_eager_propagates = previous_propagates


@pytest.fixture
def mock_delay():
    """Брокер «принял» задачу, но воркер её ещё не взял."""
    with patch("apps.products.tasks.process_1c_import_task.delay") as delay:
        delay.return_value = MagicMock(id="task-id-gh485")
        yield delay


# ---------------------------------------------------------------------------
# Хелперы
# ---------------------------------------------------------------------------


def _complete(client, sessid: str | None = None, **params):
    data = {"mode": "complete", **params}
    if sessid:
        data["sessid"] = sessid
    response = client.get(EXCHANGE_URL, data=data)
    assert response.status_code == 200
    return response.content.decode("utf-8")


def _upload(client, sessid: str, source: Path = CONTRAGENTS_XML) -> None:
    response = client.post(
        f"{EXCHANGE_URL}?mode=file&filename={source.name}&sessid={sessid}",
        data=source.read_bytes(),
        content_type="application/octet-stream",
    )
    assert response.status_code == 200
    assert response.content.decode("utf-8") == "success"


def _messages(caplog, level: int | None = None) -> list[str]:
    return [r.getMessage() for r in caplog.records if level is None or r.levelno == level]


def _count(caplog, needle: str) -> int:
    return sum(needle in message for message in _messages(caplog))


def _onec_errors(caplog) -> list[str]:
    return [
        r.getMessage()
        for r in caplog.records
        if r.levelno >= logging.ERROR and r.name.startswith("apps.integrations.onec_exchange")
    ]


def _marker(dirs, sessid: str) -> Path:
    return dirs["temp"] / sessid / EXCHANGE_COMPLETE_MARKER


def _latest_session(sessid: str) -> ImportSession:
    return ImportSession.objects.filter(session_key=sessid).latest("pk")


def _close_all_sessions(sessid: str) -> None:
    """Задачи предыдущего цикла отработали: `IN_PROGRESS` нет."""
    ImportSession.objects.filter(session_key=sessid).update(status=ImportSession.ImportStatus.COMPLETED)


# ---------------------------------------------------------------------------
# Строки матрицы: настоящая задача импорта (eager)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.integration
class TestCompleteWithRealTask:
    def test_prod_chain_checkauth_complete_without_temp_dir(self, client, sessid, dirs, celery_eager, caplog):
        """Прод-цепочка: `checkauth → complete`, `sessid` только в cookie, каталога нет."""
        caplog.set_level(logging.INFO)
        assert not (dirs["temp"] / sessid).exists()

        body = _complete(client)  # без sessid в URL — ровно как шлёт 1С

        assert body == "success"
        assert _marker(dirs, sessid).exists(), "Маркер обязан встать и в цепочке без файлов"
        assert _count(caplog, MARKED_LOG) == 1
        assert _count(caplog, PROTOCOL_ERROR_LOG) == 0
        assert _onec_errors(caplog) == []
        assert "ОШИБКА" not in _latest_session(sessid).report

    def test_task_faster_than_http_keeps_marker(self, client, sessid, dirs, celery_eager, caplog):
        """Задача отработала и убрала каталоги сессии до возврата ответа на `complete`."""
        caplog.set_level(logging.INFO)
        _upload(client, sessid)

        body = _complete(client, sessid)

        assert body == "success"
        session = _latest_session(sessid)
        assert session.status == ImportSession.ImportStatus.COMPLETED, session.report
        # Уборка задачи действительно прошла: каталога обмена сессии больше нет.
        assert not (dirs["imports"] / sessid).exists()
        assert _count(caplog, "Post-import cleanup removed") >= 1
        # …а temp-каталог с маркером она оставила.
        assert _marker(dirs, sessid).exists()
        assert sorted(p.name for p in (dirs["temp"] / sessid).iterdir()) == [EXCHANGE_COMPLETE_MARKER]
        assert _count(caplog, "Keeping temp session dir with exchange complete marker") == 1
        assert _count(caplog, MARKED_LOG) == 1
        assert _onec_errors(caplog) == []
        assert "ОШИБКА" not in session.report


# ---------------------------------------------------------------------------
# Строки матрицы: жизненный цикл маркера (задача в очереди)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.integration
class TestMarkerLifecycle:
    def test_repeat_complete_is_already_complete(self, client, sessid, dirs, mock_delay, caplog):
        """Повторный `complete`: маркер стоит, в temp только служебное, задача ещё IN_PROGRESS."""
        caplog.set_level(logging.INFO)
        assert _complete(client, sessid) == "success"
        assert _latest_session(sessid).status == ImportSession.ImportStatus.IN_PROGRESS
        sessions_before = ImportSession.objects.count()

        assert _complete(client, sessid) == "success"

        assert ImportSession.objects.count() == sessions_before, "Новой ImportSession быть не должно"
        assert mock_delay.call_count == 1, "Новой задачи быть не должно"
        assert _count(caplog, "Cycle already completed") == 1
        assert _marker(dirs, sessid).exists()

    def test_complete_after_reupload_runs_normally(self, client, sessid, dirs, mock_delay, caplog):
        """Дозагрузка в тот же `sessid` после цикла — обычный `complete`, не дубль."""
        caplog.set_level(logging.INFO)
        assert _complete(client, sessid) == "success"
        # Задача первого цикла отработала: при живой `IN_PROGRESS` того же
        # `sessid` новую сессию не даёт создать `unique_active_session_key`.
        _close_all_sessions(sessid)
        _upload(client, sessid)

        assert _complete(client, sessid) == "success"

        assert mock_delay.call_count == 2
        assert _count(caplog, "Cycle already completed") == 0
        report = _latest_session(sessid).report
        assert "Перенесено файлов: 1/1" in report, report
        assert (dirs["imports"] / sessid / "contragents" / CONTRAGENTS_XML.name).exists()
        assert _marker(dirs, sessid).exists()
        assert not list((dirs["imports"] / sessid).rglob(EXCHANGE_COMPLETE_MARKER))
        assert _count(caplog, MARKED_LOG) == 2

    def test_init_after_cycle_clears_marker(self, client, sessid, dirs, mock_delay):
        """`init` после цикла без IN_PROGRESS — полная очистка, маркер снят."""
        assert _complete(client, sessid) == "success"
        assert _marker(dirs, sessid).exists()
        _close_all_sessions(sessid)

        response = client.get(EXCHANGE_URL, data={"mode": "init", "sessid": sessid})

        assert response.status_code == 200
        assert not _marker(dirs, sessid).exists()

    def test_mode_import_after_cycle_keeps_marker_in_temp(self, client, sessid, dirs, mock_delay):
        """`file → mode=import` в тот же `sessid` после цикла: маркер не уезжает в каталог обмена."""
        assert _complete(client, sessid) == "success"
        _close_all_sessions(sessid)
        _upload(client, sessid)

        response = client.get(EXCHANGE_URL, data={"mode": "import", "filename": CONTRAGENTS_XML.name, "sessid": sessid})

        assert response.status_code == 200
        assert response.content.decode("utf-8") == "success"
        assert _marker(dirs, sessid).exists(), "Маркер остаётся во временном каталоге"
        assert not list((dirs["imports"] / sessid).rglob(EXCHANGE_COMPLETE_MARKER))
        assert "Перенесено файлов: 1/1" in _latest_session(sessid).report

    def test_marker_oserror_still_dispatches(self, client, sessid, dirs, mock_delay, caplog):
        """Маркер не записать: задача поставлена, `success`, WARNING, без `ОШИБКА`."""
        caplog.set_level(logging.INFO)
        with patch.object(FileStreamService, "mark_complete", side_effect=OSError("No space left on device")):
            body = _complete(client, sessid)

        assert body == "success"
        mock_delay.assert_called_once()
        assert any(MARKER_NOT_SET_LOG in m for m in _messages(caplog, logging.WARNING))
        assert _count(caplog, MARKED_LOG) == 0
        assert _count(caplog, PROTOCOL_ERROR_LOG) == 0
        assert "ОШИБКА" not in _latest_session(sessid).report

    def test_marker_mkdir_oserror_still_dispatches(self, client, sessid, dirs, mock_delay, caplog):
        """`OSError` из `mkdir()` каталога сессии — тот же исход, что и из `touch()`."""
        caplog.set_level(logging.INFO)
        with patch.object(FileStreamService, "_ensure_session_dir", side_effect=PermissionError("read-only")):
            body = _complete(client, sessid)

        assert body == "success"
        mock_delay.assert_called_once()
        assert any(MARKER_NOT_SET_LOG in m for m in _messages(caplog, logging.WARNING))
        assert _count(caplog, MARKED_LOG) == 0
        assert "ОШИБКА" not in _latest_session(sessid).report

    def test_broker_failure_clears_marker(self, client, sessid, dirs, mock_delay, caplog):
        """Брокер недоступен после установки маркера: `success`, маркера нет, `ОШИБКА` в report."""
        caplog.set_level(logging.INFO)
        mock_delay.side_effect = RuntimeError("broker unreachable")

        body = _complete(client, sessid)

        assert body == "success"
        assert not _marker(dirs, sessid).exists(), "Цикл не закрыт — маркер обязан уйти"
        assert any(PROTOCOL_ERROR_LOG in m for m in _messages(caplog, logging.ERROR))
        assert _count(caplog, MARKED_LOG) == 0
        assert "ОШИБКА" in _latest_session(sessid).report

    def test_broker_failure_then_retry_complete_dispatches(self, client, sessid, dirs, mock_delay):
        """Без маркера повторный `complete` — не дубль: импорт не теряется.

        Сессия первой попытки остаётся `IN_PROGRESS` до stale-уборки сессий
        (2 ч); пока она жива, повтор падает на `unique_active_session_key` —
        известный дефект вне GH-485 (deferred-work). Здесь её закрываем явно.
        """
        mock_delay.side_effect = [RuntimeError("broker unreachable"), MagicMock(id="task-id-retry")]

        assert _complete(client, sessid) == "success"
        _close_all_sessions(sessid)
        assert _complete(client, sessid) == "success"

        assert mock_delay.call_count == 2
        assert _marker(dirs, sessid).exists()

    def test_clear_marker_oserror_does_not_break_response(self, client, sessid, dirs, mock_delay, caplog):
        """`OSError` при снятии маркера в обработчике сбоя — WARNING, а не 500."""
        caplog.set_level(logging.INFO)
        mock_delay.side_effect = RuntimeError("broker unreachable")

        with patch.object(FileStreamService, "clear_complete", side_effect=OSError("I/O error")):
            body = _complete(client, sessid)

        assert body == "success"
        assert any(MARKER_NOT_CLEARED_LOG in m for m in _messages(caplog, logging.WARNING))
        assert _count(caplog, MARKED_LOG) == 0


# ---------------------------------------------------------------------------
# Строки матрицы: dry-run
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.integration
class TestDryRunMarker:
    def test_dry_run_query_param_sets_marker(self, client, sessid, dirs, mock_delay, caplog):
        caplog.set_level(logging.INFO)

        body = _complete(client, sessid, dry_run="1")

        assert body == "success"
        mock_delay.assert_not_called()
        assert _marker(dirs, sessid).exists()
        assert _count(caplog, MARKED_LOG) == 1
        assert _onec_errors(caplog) == []

    def test_dry_run_flag_file_marker_failure_warns(self, client, sessid, dirs, mock_delay, caplog):
        caplog.set_level(logging.INFO)
        (dirs["imports"] / ".dry_run").touch()

        with patch.object(FileStreamService, "mark_complete", side_effect=OSError("No space left on device")):
            body = _complete(client, sessid)

        assert body == "success"
        mock_delay.assert_not_called()
        assert any(MARKER_NOT_SET_LOG in m for m in _messages(caplog, logging.WARNING))
        assert _count(caplog, MARKED_LOG) == 0
        assert "ОШИБКА" not in _latest_session(sessid).report

    def test_dry_run_mode_import_sets_marker_without_cycle_log(self, client, sessid, dirs, mock_delay, caplog):
        """Dry-run `mode=import` ставит маркер, но строку счёта AC2 не пишет."""
        caplog.set_level(logging.INFO)
        (dirs["imports"] / ".dry_run").touch()
        _upload(client, sessid)

        response = client.get(EXCHANGE_URL, data={"mode": "import", "filename": CONTRAGENTS_XML.name, "sessid": sessid})

        assert response.status_code == 200
        assert response.content.decode("utf-8") == "success"
        mock_delay.assert_not_called()
        assert _marker(dirs, sessid).exists()
        assert _count(caplog, MARKED_LOG) == 0

    def test_dry_run_mode_import_marker_oserror_is_not_500(self, client, sessid, dirs, mock_delay, caplog):
        caplog.set_level(logging.INFO)
        (dirs["imports"] / ".dry_run").touch()
        _upload(client, sessid)

        with patch.object(FileStreamService, "mark_complete", side_effect=OSError("No space left on device")):
            response = client.get(
                EXCHANGE_URL, data={"mode": "import", "filename": CONTRAGENTS_XML.name, "sessid": sessid}
            )

        assert response.status_code == 200
        assert response.content.decode("utf-8") == "success"
        assert any(MARKER_NOT_SET_LOG in m for m in _messages(caplog, logging.WARNING))
        assert _count(caplog, MARKED_LOG) == 0


# ---------------------------------------------------------------------------
# Файловый уровень
# ---------------------------------------------------------------------------


@pytest.mark.unit
class TestMarkerFiles:
    def test_mark_complete_creates_missing_session_dir(self, dirs):
        service = FileStreamService("sess-no-dir")
        assert not service.session_dir.exists()

        service.mark_complete()

        assert (dirs["temp"] / "sess-no-dir" / EXCHANGE_COMPLETE_MARKER).exists()
        assert service.is_complete()

    def test_remove_session_dirs_keeps_temp_with_marker(self, dirs):
        FileStreamService("sess-marked").mark_complete()
        (dirs["imports"] / "sess-marked" / "goods").mkdir(parents=True)

        FileRoutingService("sess-marked").remove_session_dirs()

        assert not (dirs["imports"] / "sess-marked").exists()
        assert (dirs["temp"] / "sess-marked" / EXCHANGE_COMPLETE_MARKER).exists()

    def test_remove_session_dirs_removes_temp_without_marker(self, dirs):
        (dirs["temp"] / "sess-plain").mkdir()
        (dirs["temp"] / "sess-plain" / ".dry_run").touch()

        FileRoutingService("sess-plain").remove_session_dirs()

        assert not (dirs["temp"] / "sess-plain").exists()

    def test_service_files_are_not_payload(self, dirs):
        FileStreamService("sess-svc").mark_complete()
        (dirs["temp"] / "sess-svc" / ".dry_run").touch()
        router = FileRoutingService("sess-svc")

        assert {EXCHANGE_COMPLETE_MARKER, ".dry_run"} <= TEMP_SERVICE_FILE_NAMES
        assert router._temp_dir_has_payload() is False

        (dirs["temp"] / "sess-svc" / "rests_1.xml").write_bytes(b"x")
        assert router._temp_dir_has_payload() is True
