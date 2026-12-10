"""
Транзакционная целостность регистрации.

- Письма B2B-заявки уходят в Celery только после commit: откат регистрации
  (например, сбой записи согласия) не должен оставлять задач с id
  несуществующего пользователя.
- Гонка двух регистраций с одним email: проверка дубля в `validate()` —
  read-then-write, второй запрос упирается в unique БД и обязан получить
  тот же 400, что и при последовательной регистрации, а не 500.
- Email непривязанной записи 1С (spec-registration-unlinked-1c-email):
  снятие email откатывается вместе с регистрацией, а из двух одновременных
  регистраций с этим email аккаунт получает только одна. Запись 1С с этим
  email, созданная параллельным импортом во время вставки, даёт один повтор,
  а не HTTP 500. Строка лога о снятии выводится только после коммита, и её
  сбой не ломает закоммиченную регистрацию. Флаг сотрудника, выданный записи
  после `validate()`, перепроверяется под блокировкой.
"""

from __future__ import annotations

import logging
import re
import threading
import time
import uuid
from unittest.mock import patch

import pytest
from django.db import DatabaseError, IntegrityError, connection, connections, transaction
from rest_framework import status
from rest_framework.exceptions import ValidationError
from rest_framework.test import APIClient

from apps.common.models import AuditLog, UserConsent
from apps.users.models import User
from apps.users.serializers import (
    EMAIL_ALREADY_REGISTERED_MESSAGE,
    RELEASE_1C_RECORD_EMAIL_ACTION,
    UserRegistrationSerializer,
)
from tests.consent_versions import REGISTRATION_MARKETING_TEXT_VERSION, REGISTRATION_PDP_TEXT_VERSION

pytestmark = [pytest.mark.integration, pytest.mark.django_db]

REGISTER_URL = "/api/v1/auth/register/"


def trainer_payload() -> dict:
    suffix = uuid.uuid4().hex[:10]
    return {
        "email": f"race_{suffix}@example.com",
        "password": "StrongPassword123!",
        "password_confirm": "StrongPassword123!",
        "phone": "+79991234567",
        "first_name": "Race",
        "last_name": "Trainer",
        "role": "trainer",
        "company_name": "Race Club",
        "tax_id": f"77{int(suffix, 16) % 10**8:08d}",
        "pdp_consent": True,
        "pdp_consent_text_version": REGISTRATION_PDP_TEXT_VERSION,
        "marketing_consent_text_version": REGISTRATION_MARKETING_TEXT_VERSION,
        "marketing_consent": False,
    }


@pytest.fixture
def notification_tasks():
    with (
        patch("apps.users.serializers.send_admin_verification_email.delay") as admin_email,
        patch("apps.users.serializers.send_user_pending_email.delay") as pending_email,
        patch("apps.users.serializers.send_manager_region_email.delay") as manager_email,
    ):
        yield admin_email, pending_email, manager_email


def test_b2b_notification_tasks_are_not_queued_when_registration_rolls_back(notification_tasks):
    """Сбой записи согласия откатывает пользователя — и письма о нём не уходят."""
    client = APIClient()
    payload = trainer_payload()

    with patch(
        "apps.users.views.authentication.UserConsent.objects.create",
        side_effect=DatabaseError("consent insert failed"),
    ):
        with pytest.raises(DatabaseError):
            client.post(REGISTER_URL, payload, format="json")

    assert not User.objects.filter(email=payload["email"]).exists()
    for task in notification_tasks:
        task.assert_not_called()


def test_b2b_notification_tasks_are_queued_after_commit(notification_tasks):
    """Успешная заявка ставит все три письма — с id уже закоммиченной записи."""
    client = APIClient()
    payload = trainer_payload()

    response = client.post(REGISTER_URL, payload, format="json")

    assert response.status_code == status.HTTP_201_CREATED
    user = User.objects.get(email=payload["email"])
    for task in notification_tasks:
        task.assert_called_once_with(user.id)


def test_concurrent_registration_with_same_email_returns_400(notification_tasks):
    """Второй из параллельных запросов получает штатный отказ по email, а не 500.

    Конкурент имитируется вставкой строки с тем же email сразу после `validate()`:
    ровно в это окно попадает параллельный запрос в проде.
    """
    client = APIClient()
    payload = trainer_payload()
    original_validate = UserRegistrationSerializer.validate

    def validate_then_race(self, attrs):
        attrs = original_validate(self, attrs)
        User.objects.create_user(email=attrs["email"], password="OtherPassword123!", role="trainer")
        return attrs

    with patch.object(UserRegistrationSerializer, "validate", validate_then_race):
        response = client.post(REGISTER_URL, payload, format="json")

    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert response.data == {"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}
    assert not UserConsent.objects.exists()
    for task in notification_tasks:
        task.assert_not_called()


def test_email_race_in_serializer_raises_validation_error_and_keeps_competitor():
    """Строка конкурента остаётся, заявка отклоняется ошибкой поля email."""
    payload = trainer_payload()
    serializer = UserRegistrationSerializer(data=payload)
    assert serializer.is_valid(), serializer.errors

    # Конкурент закоммитил регистрацию между validate() и create().
    competitor = User.objects.create_user(email=payload["email"], password="OtherPassword123!", role="trainer")

    with pytest.raises(ValidationError) as exc_info:
        serializer.save()

    assert exc_info.value.detail == {"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}
    assert list(User.objects.filter(email=payload["email"])) == [competitor]


def test_integrity_error_not_about_email_is_not_masked():
    """Иной конфликт уникальности — не дубль email: его не превращаем в 400."""
    payload = trainer_payload()
    serializer = UserRegistrationSerializer(data=payload)
    assert serializer.is_valid(), serializer.errors

    with patch.object(
        User.objects,
        "create_user",
        side_effect=IntegrityError('duplicate key value violates unique constraint "users_onec_id_key"'),
    ):
        with pytest.raises(IntegrityError):
            serializer.save()


def test_integrity_error_not_about_email_is_not_masked_for_1c_record_email():
    """
    Email у непривязанной записи 1С, вставка падает на чужом unique.

    После отката savepoint email снова на записи 1С — это не дубль email, и
    конфликт не маскируется под «email уже существует».
    """
    record = _unlinked_1c_record()
    email = record.email
    serializer = UserRegistrationSerializer(data={**trainer_payload(), "email": email})
    assert serializer.is_valid(), serializer.errors

    with patch.object(
        User.objects,
        "create_user",
        side_effect=IntegrityError('duplicate key value violates unique constraint "users_customer_code_key"'),
    ):
        with pytest.raises(IntegrityError):
            serializer.save()

    record.refresh_from_db()
    assert record.email == email
    assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()


def _unlinked_1c_record(email: str | None = None) -> User:
    """Запись 1С в том виде, в каком её оставляет импорт: пустой пароль, unregistered."""
    suffix = uuid.uuid4().hex[:10]
    record = User(
        email=email or f"onec_{suffix}@example.com",
        first_name="Иван",
        last_name="Контрагентов",
        company_name="ООО Контрагент",
        tax_id=f"78{int(suffix, 16) % 10**8:08d}",
        role=User.ROLE_UNREGISTERED,
        created_in_1c=True,
        verification_status="unverified",
        onec_id=f"1C-{suffix}",
    )
    record.save()
    assert record.is_unlinked_1c_record
    return record


RELEASE_LOG_MARKER = "сняла email"


def _release_log_lines(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if RELEASE_LOG_MARKER in r.getMessage()]


def test_rollback_of_registration_restores_email_of_1c_record(notification_tasks, caplog):
    """Сбой записи согласия откатывает и аккаунт, и снятие email с записи 1С.

    Строки лога о снятии нет: аккаунта, чей id она называла бы, не существует.
    """
    record = _unlinked_1c_record()
    email = record.email
    client = APIClient()
    payload = {**trainer_payload(), "email": email}

    with (
        caplog.at_level(logging.INFO, logger="apps.users.serializers"),
        patch(
            "apps.users.views.authentication.UserConsent.objects.create",
            side_effect=DatabaseError("consent insert failed"),
        ),
    ):
        with pytest.raises(DatabaseError):
            client.post(REGISTER_URL, payload, format="json")

    record.refresh_from_db()
    assert record.email == email
    assert list(User.objects.filter(email=email)) == [record]
    assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()
    assert _release_log_lines(caplog) == []


def test_release_log_line_is_emitted_only_after_commit(notification_tasks, caplog):
    """AuditLog пишется в транзакции, а строка лога — после её коммита."""
    record = _unlinked_1c_record()
    serializer = UserRegistrationSerializer(data={**trainer_payload(), "email": record.email})
    assert serializer.is_valid(), serializer.errors

    with caplog.at_level(logging.INFO, logger="apps.users.serializers"):
        with transaction.atomic():
            user = serializer.save()
            assert AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()
            assert _release_log_lines(caplog) == []

    lines = _release_log_lines(caplog)
    assert len(lines) == 1
    # Каждый id — в своей части строки: перестановка аргументов не пройдёт.
    match = RELEASE_LOG_PATTERN.fullmatch(lines[0])
    assert match, lines[0]
    assert int(match["record_id"]) == record.pk
    assert int(match["new_user_id"]) == user.pk


RELEASE_LOG_PATTERN = re.compile(
    r"Регистрация сняла email с непривязанной записи 1С id=(?P<record_id>\d+), "
    r"создан аккаунт id=(?P<new_user_id>\d+)"
)


def test_failing_release_log_does_not_break_committed_registration(notification_tasks):
    """
    Сбой журнала после коммита не отдаёт 500 и не срывает B2B-письма.

    К вызову колбэка аккаунт и согласие уже закоммичены, а колбэк журнала
    зарегистрирован раньше колбэков писем: без `robust=True` исключение
    прервало бы очередь on_commit и ушло клиенту.
    """
    record = _unlinked_1c_record()
    email = record.email
    client = APIClient()

    with patch("apps.users.serializers.logger.info", side_effect=RuntimeError("log sink down")) as log_info:
        response = client.post(REGISTER_URL, {**trainer_payload(), "email": email}, format="json")

    assert log_info.called, "колбэк журнала не вызывался — тест ничего не проверил"
    assert response.status_code == status.HTTP_201_CREATED
    user = User.objects.get(email=email)
    assert UserConsent.objects.filter(user=user).exists()
    for task in notification_tasks:
        task.assert_called_once_with(user.id)
    record.refresh_from_db()
    assert record.email is None
    assert AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).count() == 1


def test_staff_flag_set_after_validate_is_rechecked_under_lock(notification_tasks):
    """
    Записи выдали флаг сотрудника между `validate()` и `create()`.

    Под блокировкой правило регистрации проверяется заново: email не снимается,
    заявка получает прежний 400.
    """
    record = _unlinked_1c_record()
    email = record.email
    client = APIClient()
    original_validate = UserRegistrationSerializer.validate

    def validate_then_grant_staff(self, attrs):
        attrs = original_validate(self, attrs)
        User.objects.filter(pk=record.pk).update(is_staff=True)
        return attrs

    with patch.object(UserRegistrationSerializer, "validate", validate_then_grant_staff):
        response = client.post(REGISTER_URL, {**trainer_payload(), "email": email}, format="json")

    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert response.data == {"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}
    record.refresh_from_db()
    assert record.email == email
    assert list(User.objects.filter(email=email)) == [record]
    assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()
    assert not UserConsent.objects.exists()


def _backend_waits_for_lock(pid: int) -> bool:
    """Ждёт ли сеанс PostgreSQL с этим pid блокировку (строки или транзакции)."""
    with connection.cursor() as cursor:
        # Статистика активности кэшируется на транзакцию — сбросить снимок.
        cursor.execute("SELECT pg_stat_clear_snapshot()")
        cursor.execute("SELECT wait_event_type FROM pg_stat_activity WHERE pid = %s", [pid])
        row = cursor.fetchone()
    return bool(row) and row[0] == "Lock"


class _LateImportInOtherConnection:
    """
    Импорт контрагента в отдельном потоке — со своим соединением с БД.

    Вставляет запись 1С с email и держит транзакцию открытой, пока регистрация
    не встанет на unique-индекс в ожидании её исхода, затем коммитит. Так
    воспроизводится окно гонки: под блокировкой регистрации владельца ещё нет
    (незакоммиченная строка ей не видна), а вставка аккаунта получает отказ
    unique уже после того, как запись импорта стала видна.
    """

    def __init__(self, email: str, waiter_pid: int):
        self.email = email
        self.waiter_pid = waiter_pid
        self.inserted = threading.Event()
        self.saw_waiter = False
        self.record_pk: int | None = None
        self.error: BaseException | None = None
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        try:
            with transaction.atomic():
                record = _unlinked_1c_record(email=self.email)
                self.record_pk = record.pk
                self.inserted.set()
                deadline = time.monotonic() + 10
                while time.monotonic() < deadline:
                    if _backend_waits_for_lock(self.waiter_pid):
                        self.saw_waiter = True
                        break
                    time.sleep(0.01)
        except BaseException as exc:  # noqa: BLE001 — исключение возвращается в тест
            self.error = exc
        finally:
            self.inserted.set()
            connections.close_all()

    def start(self) -> None:
        self.thread.start()
        assert self.inserted.wait(timeout=10), "импорт не вставил запись 1С"
        if self.error is not None:
            raise self.error

    def join(self) -> None:
        self.thread.join(timeout=30)
        assert not self.thread.is_alive(), "импорт завис"
        if self.error is not None:
            raise self.error


@pytest.mark.django_db(transaction=True)
def test_1c_record_committed_by_concurrent_import_is_released_on_retry(notification_tasks):
    """
    Импорт закоммитил запись 1С с этим email, пока вставка аккаунта ждала его исхода.

    Ничего не подменяется: запись импорта появляется в отдельном соединении
    после первого чтения владельца. Под блокировкой строки ещё не видно, вставка
    ждёт исхода чужой транзакции на unique и получает отказ после её коммита.
    Владелец проверяется после отказа — теперь это непривязанная запись 1С, и
    вторая попытка снимает с неё email. Проверка владельца до вставки увидела бы
    пустоту, повтора бы не было, и клиент получил бы HTTP 500.
    """
    email = f"late_import_{uuid.uuid4().hex[:10]}@example.com"
    serializer = UserRegistrationSerializer(data={**trainer_payload(), "email": email})
    assert serializer.is_valid(), serializer.errors

    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        registration_pid = cursor.fetchone()[0]

    importer = _LateImportInOtherConnection(email, registration_pid)
    importer.start()
    try:
        user = serializer.save()
    finally:
        importer.join()

    assert importer.saw_waiter, "регистрация не встала на unique в ожидании транзакции импорта"
    assert user.email == email
    assert user.verification_status == "pending"
    record = User.objects.get(pk=importer.record_pk)
    assert record.email is None
    assert list(User.objects.filter(email=email)) == [user]
    entry = AuditLog.objects.get(action=RELEASE_1C_RECORD_EMAIL_ACTION)
    assert entry.details["changes"]["onec_record_id"] == record.pk
    assert entry.details["changes"]["new_user_id"] == user.pk


def test_retry_after_import_conflict_is_bounded():
    """
    Повтор один: если и вторая вставка упирается в unique, ошибка уходит наверх,
    а не крутится в цикле. Email записи 1С на месте, AuditLog не написан.
    """
    record = _unlinked_1c_record()
    email = record.email
    serializer = UserRegistrationSerializer(data={**trainer_payload(), "email": email})
    assert serializer.is_valid(), serializer.errors

    with patch.object(UserRegistrationSerializer, "_release_email_of_unlinked_1c_record", return_value=None) as release:
        with pytest.raises(IntegrityError):
            serializer.save()

    assert release.call_count == UserRegistrationSerializer.ACCOUNT_INSERT_ATTEMPTS == 2
    record.refresh_from_db()
    assert record.email == email
    assert list(User.objects.filter(email=email)) == [record]
    assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()


def test_no_retry_when_email_was_released_by_this_attempt():
    """
    Email снят этой же попыткой, а вставка упала на другом unique: конфликт
    не по email, повтора нет — ошибка уходит наверх с первой попытки.
    """
    record = _unlinked_1c_record()
    serializer = UserRegistrationSerializer(data={**trainer_payload(), "email": record.email})
    assert serializer.is_valid(), serializer.errors
    original = UserRegistrationSerializer._release_email_of_unlinked_1c_record

    with (
        patch.object(
            UserRegistrationSerializer, "_release_email_of_unlinked_1c_record", side_effect=original
        ) as release,
        patch.object(
            User.objects,
            "create_user",
            side_effect=IntegrityError('duplicate key value violates unique constraint "users_customer_code_key"'),
        ),
    ):
        with pytest.raises(IntegrityError):
            serializer.save()

    assert release.call_count == 1


def test_competitor_account_created_after_validate_gets_400(notification_tasks):
    """
    Конкурент снял email и создал аккаунт между `validate()` и `create()`.

    Под блокировкой владелец email — уже живой аккаунт: предикат не выполняется,
    и заявка получает прежний отказ, а не снимает email с чужого аккаунта.
    """
    record = _unlinked_1c_record()
    email = record.email
    client = APIClient()
    payload = {**trainer_payload(), "email": email}
    original_validate = UserRegistrationSerializer.validate

    def validate_then_race(self, attrs):
        attrs = original_validate(self, attrs)
        User.objects.filter(pk=record.pk).update(email=None)
        User.objects.create_user(email=attrs["email"], password="OtherPassword123!", role="trainer")
        return attrs

    with patch.object(UserRegistrationSerializer, "validate", validate_then_race):
        response = client.post(REGISTER_URL, payload, format="json")

    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert response.data == {"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}
    assert User.objects.filter(email=email).count() == 1
    assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()
    assert not UserConsent.objects.exists()


class _RegistrationInOtherConnection:
    """HTTP-регистрация в отдельном потоке — со своим соединением с БД."""

    def __init__(self, payload: dict):
        self.payload = payload
        self.pid: int | None = None
        self.ready = threading.Event()
        self.outcome: dict = {}
        self.thread = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        try:
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_backend_pid()")
                self.pid = cursor.fetchone()[0]
            self.ready.set()
            self.outcome["response"] = APIClient().post(REGISTER_URL, self.payload, format="json")
        except BaseException as exc:  # noqa: BLE001 — исключение возвращается в тест
            self.outcome["error"] = exc
        finally:
            self.ready.set()
            connections.close_all()

    def start_and_wait_for_lock(self) -> None:
        self.thread.start()
        assert self.ready.wait(timeout=10), "второе соединение не открылось"
        deadline = time.monotonic() + 10
        while self.thread.is_alive() and time.monotonic() < deadline:
            if self.pid is not None and _backend_waits_for_lock(self.pid):
                return
            time.sleep(0.01)
        raise AssertionError("вторая регистрация не встала на блокировку строки записи 1С")

    def join(self):
        self.thread.join(timeout=30)
        assert not self.thread.is_alive(), "регистрация зависла"
        if "error" in self.outcome:
            raise self.outcome["error"]
        return self.outcome["response"]


@pytest.mark.django_db(transaction=True)
def test_concurrent_registrations_with_email_of_1c_record_create_one_account(notification_tasks):
    """
    Две одновременные регистрации с email записи 1С: аккаунт получает одна.

    Первая держит строку записи под `select_for_update` и ещё не закоммичена.
    Вторая прошла `validate()` (в её снимке email ещё на записи) и ждёт ту же
    строку. После коммита первой строка больше не подходит под фильтр по email —
    ноль строк, вставка упирается в unique, и вторая получает штатный 400.
    """
    record = _unlinked_1c_record()
    email = record.email

    first = UserRegistrationSerializer(data={**trainer_payload(), "email": email})
    assert first.is_valid(), first.errors
    second = _RegistrationInOtherConnection({**trainer_payload(), "email": email})

    with transaction.atomic():
        winner = first.save()
        second.start_and_wait_for_lock()

    response = second.join()

    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert response.data == {"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}
    assert list(User.objects.filter(email=email)) == [winner]
    record.refresh_from_db()
    assert record.email is None
    assert AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).count() == 1


@pytest.mark.django_db(transaction=True)
def test_predicate_is_rechecked_under_row_lock(notification_tasks):
    """
    Запись 1С перестала быть непривязанной, пока вторая регистрация шла к ней.

    Вторая прошла `validate()` по старому снимку и встала на блокировку строки.
    После коммита она обязана перечитать строку и увидеть живой аккаунт:
    без `select_for_update` она сняла бы email с верифицированной записи.
    """
    record = _unlinked_1c_record()
    email = record.email
    second = _RegistrationInOtherConnection({**trainer_payload(), "email": email})

    with transaction.atomic():
        User.objects.filter(pk=record.pk).update(verification_status="verified")
        second.start_and_wait_for_lock()

    response = second.join()

    assert response.status_code == status.HTTP_400_BAD_REQUEST
    assert response.data == {"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}
    record.refresh_from_db()
    assert record.email == email
    assert record.verification_status == "verified"
    assert list(User.objects.filter(email=email)) == [record]
    assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()
