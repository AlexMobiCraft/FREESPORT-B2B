"""
Integration-тесты регистрации при наличии контрагента 1С с тем же ИНН.

Автопривязка отключена (spec-1c-unregistered-role, 2026-07-26): ИНН публичен,
поэтому сам по себе правом на контрагента не является. Регистрация создаёт
обычную заявку, запись 1С не изменяется, связывание выполняет менеджер.

Покрывает I/O-матрицу спеки:
- ИНН известен 1С -> создаётся заявка, запись 1С нетронута
- Неоднозначный ИНН (несколько контрагентов) -> заявка создаётся, не 500
- ИНН принадлежит живому аккаунту -> 400
- Email у непривязанной записи 1С -> 201, email снят с записи
  (spec-registration-unlinked-1c-email)
- Email занят живым аккаунтом или записью 1С с флагом сотрудника -> 400
- role='unregistered' в запросе -> 400
- Сброс пароля непривязанного 1С-клиента -> 200 как для несуществующего email
"""

from __future__ import annotations

import itertools
import logging
import re
import time
import uuid
from unittest.mock import patch

import pytest
from django.test import override_settings
from rest_framework import status
from rest_framework.test import APIClient

from apps.common.models import AuditLog
from apps.users.models import User
from apps.users.serializers import RELEASE_1C_RECORD_EMAIL_ACTION
from apps.users.services.link_1c_customer import find_link_candidates, link_1c_customer
from tests.consent_versions import REGISTRATION_PDP_TEXT_VERSION

pytestmark = [pytest.mark.integration, pytest.mark.django_db]

REGISTER_URL = "/api/v1/auth/register/"
PASSWORD_RESET_URL = "/api/v1/auth/password-reset/"

RELEASE_LOG_PATTERN = re.compile(
    r"Регистрация сняла email с непривязанной записи 1С id=(?P<record_id>\d+), "
    r"создан аккаунт id=(?P<new_user_id>\d+)"
)


def unique_email(prefix: str) -> str:
    return f"{prefix}_{time.time_ns()}@example.com"


_tax_id_counter = itertools.count()


def unique_tax_id() -> str:
    # Только time_ns() давал период повторения 0.9 с — тесты, создающие
    # по десятку записей с одним ИНН и сверяющие точные count(), ловили
    # случайные пересечения. Счётчик снимает зависимость от таймера.
    return str(1000000000 + ((time.time_ns() + next(_tax_id_counter) * 7919) % 900000000))


def b2b_registration_payload(**overrides):
    payload = {
        "email": unique_email("portal_link"),
        "password": "StrongPassword123!",
        "password_confirm": "StrongPassword123!",
        "phone": "+79991234567",
        "first_name": "Форма",
        "last_name": "Регистрации",
        "role": "wholesale_level1",
        "company_name": "Форма Компани",
        "tax_id": unique_tax_id(),
        "pdp_consent": True,
        "pdp_consent_text_version": REGISTRATION_PDP_TEXT_VERSION,
    }
    payload.update(overrides)
    # Формат номера зависит от страны: у белорусской заявки +7 не пройдёт.
    if payload.get("country") == "Беларусь" and "phone" not in overrides:
        payload["phone"] = "+375291234567"
    return payload


def create_1c_customer(**overrides) -> User:
    defaults = {
        "email": unique_email("1c_customer"),
        "first_name": "Иван",
        "last_name": "Петров",
        "company_name": "ООО 1С Компания",
        "tax_id": unique_tax_id(),
        # Импорт 1С ставит новым контрагентам нейтральную роль — по ней
        # регистрация и отличает запись без портального аккаунта.
        "role": "unregistered",
        "created_in_1c": True,
        "verification_status": "unverified",
        "onec_id": f"1C-{time.time_ns()}",
    }
    defaults.update(overrides)
    customer = User(**defaults)
    # Импорт 1С создаёт запись через User.objects.create() без пароля, поэтому
    # password остаётся пустой строкой. Именно по ней отличается контрагент
    # без портального аккаунта — set_unusable_password() дал бы "!<random>"
    # и разошёлся бы с продакшеном (там все 4606 записей имеют "").
    customer.save()
    return customer


class Test1CRecordUntouchedByRegistration:
    """
    Регистрация с ИНН, известным 1С, не изменяет запись контрагента.

    Именно изменение записи (установка пароля, подмена email) позволяло
    занять контрагента чужой компании, зная лишь публичный ИНН.
    """

    @patch("apps.users.serializers.send_admin_verification_email.delay")
    def test_registration_creates_new_request_and_leaves_1c_record_intact(self, mock_admin_email):
        customer = create_1c_customer()
        before = {
            "password": customer.password,
            "email": customer.email,
            "verification_status": customer.verification_status,
            "role": customer.role,
        }
        users_before = User.objects.count()
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(tax_id=customer.tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_201_CREATED
        assert User.objects.count() == users_before + 1

        customer.refresh_from_db()
        assert customer.password == before["password"]
        assert customer.email == before["email"]
        assert customer.verification_status == before["verification_status"]
        assert customer.role == before["role"]

    @patch("apps.users.serializers.send_admin_verification_email.delay")
    def test_new_request_keeps_role_from_form(self, mock_admin_email):
        """Роль из формы сохраняется — иначе заявку не одобрить в админке."""
        customer = create_1c_customer()
        client = APIClient()
        payload = b2b_registration_payload(tax_id=customer.tax_id, role="trainer")

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_201_CREATED
        applicant = User.objects.get(email=payload["email"])
        assert applicant.role == "trainer"
        assert applicant.verification_status == "pending"
        assert applicant.is_active is False
        assert applicant.created_in_1c is False

    def test_unregistered_role_is_rejected(self):
        """Служебную роль нельзя выбрать при регистрации."""
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(role="unregistered"),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert "role" in response.data

    def test_admin_role_is_rejected(self):
        """Роль администратора нельзя получить самозаписью."""
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(role="admin"),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert "role" in response.data

    def test_non_russian_tax_id_duplicate_is_rejected(self):
        """
        9-значный УНП тоже проверяется на дубли.

        Раньше проверка шла через normalize_inn (только 10 и 12 цифр),
        поэтому белорусские и казахстанские номера её не проходили.
        """
        tax_id = "191234567"
        client = APIClient()

        first = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("by_first"), tax_id=tax_id, country="Беларусь"),
            format="json",
        )
        assert first.status_code == status.HTTP_201_CREATED

        second = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("by_second"), tax_id=tax_id, country="Беларусь"),
            format="json",
        )

        assert second.status_code == status.HTTP_400_BAD_REQUEST
        assert second.data["tax_id"] == ["Компания с данным ИНН уже зарегистрирована."]

    def test_1c_record_with_unusable_password_does_not_block_registration(self):
        """
        Запись 1С с паролем-заглушкой "!<random>" остаётся непривязанной.

        Django считает пустой пароль usable, поэтому признак проверяет оба
        варианта: пустую строку и заглушку от create_user(password=None).
        """
        customer = create_1c_customer()
        customer.set_unusable_password()
        customer.save(update_fields=["password"])
        assert customer.is_unlinked_1c_record is True

        client = APIClient()
        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(tax_id=customer.tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_201_CREATED

    def test_unregistered_role_not_offered_by_roles_endpoint(self):
        client = APIClient()

        response = client.get("/api/v1/users/roles/")

        assert response.status_code == status.HTTP_200_OK
        keys = {role["key"] for role in response.data["roles"]}
        assert "unregistered" not in keys
        assert "admin" not in keys


def _1c_record_snapshot(record: User) -> dict:
    """Поля записи 1С, которые снятие email обязано оставить прежними."""
    return {
        "password": record.password,
        "role": record.role,
        "verification_status": record.verification_status,
        "is_active": record.is_active,
        "onec_id": record.onec_id,
        "onec_guid": record.onec_guid,
        "tax_id": record.tax_id,
        "company_name": record.company_name,
        "created_in_1c": record.created_in_1c,
    }


class TestEmailOfUnlinked1CRecord:
    """
    Email формы занят непривязанной записью 1С (spec-registration-unlinked-1c-email).

    Регистрация снимает email с записи (NULL) и создаёт аккаунт с этим email.
    Запись 1С больше ни в чём не меняется и с заявкой не связывается: это делает
    менеджер действием «Связать с контрагентом 1С».
    """

    @pytest.fixture(autouse=True)
    def _notification_tasks(self):
        # Письмо о верификации ставит сигнал `post_save` (переход розничного
        # аккаунта в verified) синхронно, мимо on_commit — без подмены задача
        # ушла бы в брокер.
        with (
            patch("apps.users.serializers.send_admin_verification_email.delay"),
            patch("apps.users.serializers.send_user_pending_email.delay"),
            patch("apps.users.serializers.send_manager_region_email.delay"),
            patch("apps.users.signals.send_user_verified_email.delay") as verified_email,
        ):
            self.verified_email = verified_email
            yield

    @pytest.mark.parametrize(
        "unusable_password",
        [
            pytest.param(False, id="empty-password"),
            # Заглушка "!<random>" от create_user(password=None) — второй вариант
            # «войти нельзя» в предикате, email снимается и с такой записи.
            pytest.param(True, id="unusable-password"),
        ],
    )
    def test_b2b_registration_releases_email_and_creates_pending_request(self, unusable_password):
        # GUID заполнен: его случайная очистка при снятии email была бы незаметна.
        record = create_1c_customer(onec_guid=uuid.uuid4())
        if unusable_password:
            record.set_unusable_password()
            record.save(update_fields=["password"])
            assert record.password.startswith("!")
        assert record.is_unlinked_1c_record is True
        email = record.email
        before = _1c_record_snapshot(record)
        updated_at_before = record.updated_at
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=email, tax_id=record.tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_201_CREATED
        applicant = User.objects.get(email=email)
        assert applicant.pk != record.pk
        assert applicant.verification_status == "pending"
        assert applicant.is_active is False
        assert applicant.created_in_1c is False
        assert applicant.onec_id is None
        assert applicant.onec_guid is None
        # Ответ тот же, что у обычной B2B-заявки: аккаунт заявителя, без токенов.
        assert response.data["user"]["id"] == applicant.pk
        assert response.data["user"]["email"] == email
        assert "access" not in response.data
        assert "refresh" not in response.data

        record.refresh_from_db()
        assert record.email is None
        assert _1c_record_snapshot(record) == before
        # «Дата обновления» записи 1С отражает снятие email.
        assert record.updated_at > updated_at_before

    def test_release_is_written_to_audit_log_and_info_log_without_email(self, caplog):
        # Email и ИНН формы совпадают с записью: так пишутся обе строки модуля —
        # о снятии email и о кандидатах по ИНН, и ни одна не должна нести ПДн в INFO.
        record = create_1c_customer()
        email = record.email
        tax_id = record.tax_id
        client = APIClient()

        with caplog.at_level(logging.INFO, logger="apps.users.serializers"):
            response = client.post(
                REGISTER_URL,
                b2b_registration_payload(email=email, tax_id=tax_id),
                format="json",
            )

        assert response.status_code == status.HTTP_201_CREATED
        applicant = User.objects.get(email=email)

        entry = AuditLog.objects.get(action=RELEASE_1C_RECORD_EMAIL_ACTION)
        assert entry.user is None
        assert entry.resource_type == "User"
        assert entry.resource_id == str(record.pk)
        assert entry.details["changes"] == {
            "onec_record_id": record.pk,
            "previous_email": email,
            "new_user_id": applicant.pk,
        }

        release_logs = [r.getMessage() for r in caplog.records if "сняла email" in r.getMessage()]
        assert len(release_logs) == 1
        # ID проверяются каждый в своей части строки: перестановка аргументов
        # выдала бы id нового аккаунта за id записи 1С.
        match = RELEASE_LOG_PATTERN.fullmatch(release_logs[0])
        assert match, release_logs[0]
        assert int(match["record_id"]) == record.pk
        assert int(match["new_user_id"]) == applicant.pk

        # Весь журнал модуля уровня INFO и выше, а не только строка о снятии:
        # строка о кандидатах по ИНН живёт на DEBUG, и её возврат в INFO
        # снова отправил бы ИНН ИП и физлица в прод-лог.
        module_records = [
            r for r in caplog.records if r.name.startswith("apps.users.serializers") and r.levelno >= logging.INFO
        ]
        assert module_records, "строка о снятии email не попала в журнал модуля"
        for log_record in module_records:
            assert email not in log_record.getMessage()
            assert tax_id not in log_record.getMessage()

    @pytest.mark.parametrize(
        "staff_flags",
        [
            pytest.param({"is_staff": True}, id="is-staff"),
            pytest.param({"is_superuser": True}, id="is-superuser"),
        ],
    )
    def test_email_of_1c_record_with_staff_flag_is_rejected(self, staff_flags):
        """
        Флаги сотрудника в общий предикат не входят, но регистрация такую запись не трогает.

        Запись формально остаётся непривязанной записью 1С (сброс пароля, импорт
        и привязка этого правила не знают), а регистрация отвечает прежним 400.
        """
        record = create_1c_customer(**staff_flags)
        assert record.is_unlinked_1c_record is True
        email = record.email
        users_before = User.objects.count()
        client = APIClient()

        response = client.post(REGISTER_URL, b2b_registration_payload(email=email), format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["email"] == ["Пользователь с таким email уже существует."]
        assert User.objects.count() == users_before
        record.refresh_from_db()
        assert record.email == email
        assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()

    def test_released_record_stays_link_candidate_and_link_succeeds(self):
        """
        Менеджер находит запись кандидатом по ИНН, привязка проходит.

        Снятый email не мешает ни поиску кандидатов, ни переносу идентичности:
        оба идут по ИНН и onec_id.
        """
        onec_guid = uuid.uuid4()
        record = create_1c_customer(onec_guid=onec_guid)
        onec_id = record.onec_id
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=record.email, tax_id=record.tax_id),
            format="json",
        )
        assert response.status_code == status.HTTP_201_CREATED
        applicant = User.objects.get(email=record.email)

        record.refresh_from_db()
        # До привязки оба идентификатора 1С — на записи, не на заявке.
        assert record.onec_guid == onec_guid
        assert applicant.onec_guid is None
        assert [candidate.pk for candidate in find_link_candidates(applicant)] == [record.pk]

        linked = link_1c_customer(target_id=applicant.pk, source_id=record.pk, expected_onec_id=onec_id)

        assert linked.onec_id == onec_id
        assert linked.onec_guid == onec_guid
        assert linked.email == applicant.email
        record.refresh_from_db()
        assert record.onec_id is None
        assert record.onec_guid is None
        assert record.is_active is False

    def test_deactivated_source_with_foreign_tax_id_releases_email(self):
        """Источник, выключенный после привязки, предикату удовлетворяет — is_active в него не входит."""
        record = create_1c_customer(is_active=False, onec_id=None)
        assert record.is_unlinked_1c_record is True
        email = record.email
        before = _1c_record_snapshot(record)
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=email, tax_id=unique_tax_id()),
            format="json",
        )

        assert response.status_code == status.HTTP_201_CREATED
        assert User.objects.get(email=email).verification_status == "pending"
        record.refresh_from_db()
        assert record.email is None
        assert _1c_record_snapshot(record) == before

    def test_deactivated_source_with_linked_company_tax_id_is_rejected(self):
        """ИНН принадлежит привязанному аккаунту — 400 по ИНН, email источника на месте."""
        tax_id = unique_tax_id()
        User.objects.create_user(
            email=unique_email("linked_account"),
            password="StrongPassword123!",
            role="wholesale_level1",
            verification_status="verified",
            is_verified=True,
            tax_id=tax_id,
            onec_id=f"1C-LINKED-{time.time_ns()}",
        )
        record = create_1c_customer(tax_id=tax_id, is_active=False, onec_id=None)
        email = record.email
        users_before = User.objects.count()
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=email, tax_id=tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["tax_id"] == ["Компания с данным ИНН уже зарегистрирована."]
        assert User.objects.count() == users_before
        record.refresh_from_db()
        assert record.email == email
        assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()

    @override_settings(REGISTRATION_ALLOW_RETAIL=True)
    def test_retail_registration_releases_email_and_creates_active_account(self):
        record = create_1c_customer()
        email = record.email
        before = _1c_record_snapshot(record)
        client = APIClient()
        payload = b2b_registration_payload(email=email, role="retail", tax_id="")

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_201_CREATED
        account = User.objects.get(email=email)
        assert account.role == "retail"
        assert account.is_active is True
        assert account.verification_status == "verified"
        # Ответ тот же, что у обычной розничной регистрации: аккаунт и оба токена.
        assert response.data["user"]["id"] == account.pk
        assert response.data["access"]
        assert response.data["refresh"]
        self.verified_email.assert_called_once_with(account.pk)

        record.refresh_from_db()
        assert record.email is None
        assert _1c_record_snapshot(record) == before
        assert AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION, resource_id=str(record.pk)).exists()

    @pytest.mark.parametrize(
        "overrides",
        [
            pytest.param({"verification_status": "verified"}, id="verified"),
            pytest.param({"verification_status": "pending"}, id="pending"),
            pytest.param({"role": "wholesale_level1"}, id="b2b-role"),
            pytest.param({"created_in_1c": False}, id="portal-account"),
            pytest.param({"password": "pbkdf2_sha256$1$salt$hash"}, id="has-password"),
        ],
    )
    def test_email_of_live_account_is_still_rejected(self, overrides):
        """Любой владелец email, кроме непривязанной записи 1С, по-прежнему блокирует регистрацию."""
        record = create_1c_customer(**overrides)
        assert record.is_unlinked_1c_record is False
        email = record.email
        users_before = User.objects.count()
        client = APIClient()

        response = client.post(REGISTER_URL, b2b_registration_payload(email=email), format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["email"] == ["Пользователь с таким email уже существует."]
        assert User.objects.count() == users_before
        record.refresh_from_db()
        assert record.email == email
        assert not AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()

    def test_email_differing_only_in_case_is_released(self):
        """
        Email хранится нормализованным: адрес в другом регистре — тот же адрес.

        Регистрация `Ivan@Mail.ru` при снимаемой записи 1С `ivan@mail.ru`
        снимает адрес с записи и создаёт аккаунт с нормализованным адресом.
        """
        stored_email = f"mixed_{time.time_ns()}@example.com"
        record = create_1c_customer(email=stored_email)
        assert record.email == stored_email
        client = APIClient()

        response = client.post(
            REGISTER_URL, b2b_registration_payload(email=f" MiXeD{stored_email[5:].upper()} "), format="json"
        )

        assert response.status_code == status.HTTP_201_CREATED
        account = User.objects.get(email=stored_email)
        assert account.pk != record.pk
        record.refresh_from_db()
        assert record.email is None
        assert AuditLog.objects.filter(action=RELEASE_1C_RECORD_EMAIL_ACTION).exists()

    def test_email_differing_only_in_case_from_live_account_is_rejected(self):
        """Живой аккаунт `ivan@…` блокирует регистрацию `Ivan@…` прежним 400."""
        email = f"live_case_{time.time_ns()}@example.com"
        User.objects.create_user(email=email, password="StrongPassword123!", role="retail")
        users_before = User.objects.count()
        client = APIClient()

        response = client.post(REGISTER_URL, b2b_registration_payload(email=email.upper()), format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["email"] == ["Пользователь с таким email уже существует."]
        assert User.objects.count() == users_before


class TestRetailMatchOutOfScope:
    def test_match_by_email_with_retail_1c_record_returns_400_same_as_duplicate(self):
        """Розничная запись 1С совпала по email — заявка отклоняется как дубль."""
        customer = create_1c_customer(role="retail", tax_id="")
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=customer.email),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["email"] == ["Пользователь с таким email уже существует."]
        assert User.objects.filter(email=customer.email).count() == 1

    def test_retail_role_is_rejected(self):
        """Розничная саморегистрация отключена на уровне сериализатора."""
        client = APIClient()
        payload = b2b_registration_payload(role="retail")

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["role"] == ["Недопустимая роль для регистрации."]
        assert not User.objects.filter(email=payload["email"]).exists()


class TestTrainerRoleRequiresTaxId:
    """
    Роль trainer («Тренер / Спортивный клуб») — такой же B2B-клиент:
    без ИНН резолвер не находит запись из 1С и создается дубль.
    """

    def test_trainer_without_tax_id_returns_400(self):
        client = APIClient()
        payload = b2b_registration_payload(role="trainer", company_name="Спортклуб")
        payload.pop("tax_id")

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["tax_id"] == ["ИНН обязателен для B2B пользователей."]
        assert not User.objects.filter(email=payload["email"]).exists()

    def test_trainer_with_malformed_tax_id_returns_400(self):
        client = APIClient()
        payload = b2b_registration_payload(role="trainer", company_name="Спортклуб", tax_id="abc1234567")

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["tax_id"] == ["ИНН должен содержать 10 или 12 цифр."]
        assert not User.objects.filter(email=payload["email"]).exists()

    def test_trainer_from_belarus_accepts_9_digit_tax_id(self):
        """У белорусского УНП 9 цифр — маска российского ИНН к нему не применяется."""
        client = APIClient()
        payload = b2b_registration_payload(
            role="trainer",
            company_name="Спортклуб",
            country="Беларусь",
            tax_id="191234567",
        )

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_201_CREATED
        assert User.objects.get(email=payload["email"]).tax_id == "191234567"

    def test_trainer_from_russia_rejects_9_digit_tax_id(self):
        client = APIClient()
        payload = b2b_registration_payload(role="trainer", company_name="Спортклуб", tax_id="191234567")

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["tax_id"] == ["ИНН должен содержать 10 или 12 цифр."]

    def test_retail_role_with_tax_id_is_rejected_and_leaves_1c_record_intact(self):
        """Розничная заявка с чужим ИНН отклоняется и не трогает запись 1С."""
        customer = create_1c_customer()
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(role="retail", tax_id=customer.tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["role"] == ["Недопустимая роль для регистрации."]
        customer.refresh_from_db()
        assert customer.verification_status == "unverified"

    def test_trainer_tax_id_with_separators_is_normalized(self):
        """ИНН, скопированный с пробелами, не должен блокировать регистрацию."""
        client = APIClient()
        tax_id = unique_tax_id()
        payload = b2b_registration_payload(
            role="trainer",
            company_name="Спортклуб",
            tax_id=f" {tax_id[:3]} {tax_id[3:]} ",
        )

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_201_CREATED
        user = User.objects.get(email=payload["email"])
        assert user.tax_id == tax_id

    @patch("apps.users.serializers.send_admin_verification_email.delay")
    def test_trainer_with_known_tax_id_creates_request_without_touching_1c(self, mock_admin_email):
        """Тренер с ИНН из 1С заводит заявку; контрагент остаётся нетронутым."""
        customer = create_1c_customer(company_name="Спортклуб 1С")
        users_before = User.objects.count()
        client = APIClient()
        payload = b2b_registration_payload(
            tax_id=customer.tax_id,
            role="trainer",
            company_name="Спортклуб",
        )

        response = client.post(REGISTER_URL, payload, format="json")

        assert response.status_code == status.HTTP_201_CREATED
        assert User.objects.count() == users_before + 1
        # Обе записи с одним ИНН сосуществуют: связывание — за менеджером
        assert User.objects.filter(tax_id=customer.tax_id).count() == 2

        applicant = User.objects.get(email=payload["email"])
        assert applicant.role == "trainer"
        assert applicant.company_name == "Спортклуб"

        customer.refresh_from_db()
        assert customer.verification_status == "unverified"
        assert customer.password == ""
        assert customer.company_name == "Спортклуб 1С"
        assert customer.role == "unregistered"

        mock_admin_email.assert_called_once_with(applicant.id)


class TestDuplicates:
    def test_duplicate_portal_account_by_email_returns_400(self):
        existing = User.objects.create_user(
            email=unique_email("portal_dup"),
            password="ExistingPass1!",
            first_name="Существующий",
            last_name="Пользователь",
            role="retail",
            verification_status="verified",
            is_verified=True,
        )
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=existing.email),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["email"] == ["Пользователь с таким email уже существует."]

    def test_already_verified_1c_record_by_tax_id_returns_400(self):
        customer = create_1c_customer(verification_status="verified")
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("verified_dup"), tax_id=customer.tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.data["tax_id"] == ["Компания с данным ИНН уже зарегистрирована."]

    def test_two_portal_accounts_same_tax_id_second_rejected(self):
        tax_id = unique_tax_id()
        client = APIClient()

        first_response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("first_owner"), tax_id=tax_id),
            format="json",
        )
        assert first_response.status_code == status.HTTP_201_CREATED

        second_response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("second_owner"), tax_id=tax_id),
            format="json",
        )

        assert second_response.status_code == status.HTTP_400_BAD_REQUEST
        assert second_response.data["tax_id"] == ["Компания с данным ИНН уже зарегистрирована."]
        assert User.objects.filter(tax_id=tax_id).count() == 1


class TestTaxIdSharedByManyContragents:
    """
    Один ИНН — несколько контрагентов 1С.

    На проде это норма: юрлицо ведётся как набор контрагентов (филиалы,
    точки, договоры), до 74 записей на ИНН. Проверяется путь регистрации
    (`_reject_if_tax_id_belongs_to_account` → `find_by_tax_id`): раньше
    поиск шёл через `.get()` и падал с `MultipleObjectsReturned` → HTTP 500.
    """

    @patch("apps.users.serializers.send_admin_verification_email.delay")
    def test_ambiguous_tax_id_does_not_block_registration(self, mock_admin_email):
        """Раньше такой ИНН давал MultipleObjectsReturned и HTTP 500."""
        tax_id = unique_tax_id()
        first = create_1c_customer(tax_id=tax_id, company_name="ООО Ромашка Филиал 1")
        second = create_1c_customer(tax_id=tax_id, company_name="ООО Ромашка Филиал 2")
        users_before = User.objects.count()
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("ambiguous"), tax_id=tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_201_CREATED
        assert User.objects.count() == users_before + 1

        # Ни один из кандидатов не тронут — выбор делает менеджер
        for candidate in (first, second):
            candidate.refresh_from_db()
            assert candidate.password == ""
            assert candidate.verification_status == "unverified"

    @patch("apps.users.serializers.send_admin_verification_email.delay")
    def test_many_candidates_do_not_raise(self, mock_admin_email):
        """Воспроизводит продовую группу из десятков контрагентов на один ИНН."""
        tax_id = unique_tax_id()
        for index in range(12):
            create_1c_customer(tax_id=tax_id, company_name=f"ООО Ромашка Точка {index}")
        client = APIClient()

        response = client.post(
            REGISTER_URL,
            b2b_registration_payload(email=unique_email("many"), tax_id=tax_id),
            format="json",
        )

        assert response.status_code == status.HTTP_201_CREATED
        assert User.objects.filter(tax_id=tax_id).count() == 13


class TestPasswordResetForUnlinked1CCustomer:
    @patch("apps.users.views.authentication.send_password_reset_email.delay")
    def test_returns_generic_ok_same_as_unknown_email(self, mock_reset_email):
        customer = create_1c_customer()
        client = APIClient()

        linked_response = client.post(PASSWORD_RESET_URL, {"email": customer.email}, format="json")
        unknown_response = client.post(PASSWORD_RESET_URL, {"email": unique_email("does_not_exist")}, format="json")

        assert linked_response.status_code == status.HTTP_200_OK
        assert unknown_response.status_code == status.HTTP_200_OK
        assert linked_response.data == unknown_response.data

    @patch("apps.users.views.authentication.send_password_reset_email.delay")
    def test_reset_email_is_not_sent_for_1c_record(self, mock_reset_email):
        """
        Ответ обезличен, но письмо уходить не должно.

        Иначе получатель почты контрагента задаёт пароль и входит в аккаунт
        с реквизитами юрлица: логин блокирует только статус "pending", а у
        импортированной записи он "unverified".
        """
        customer = create_1c_customer()
        client = APIClient()

        response = client.post(PASSWORD_RESET_URL, {"email": customer.email}, format="json")

        assert response.status_code == status.HTTP_200_OK
        mock_reset_email.assert_not_called()

        customer.refresh_from_db()
        assert customer.password == ""

    @patch("apps.users.views.authentication.send_password_reset_email.delay")
    def test_reset_email_is_sent_for_real_account(self, mock_reset_email):
        """Обычный пользователь сброс пароля получает."""
        user = User.objects.create_user(
            email=unique_email("real_account"),
            password="StrongPassword123!",
            role="retail",
        )
        client = APIClient()

        response = client.post(PASSWORD_RESET_URL, {"email": user.email}, format="json")

        assert response.status_code == status.HTTP_200_OK
        mock_reset_email.assert_called_once()


class TestB2BApprovalActivatesAccount:
    """
    Регистрация создаёт B2B-заявку с is_active=False; одобрение обязано её
    активировать, иначе логин выдаёт токены, но каждый следующий запрос
    отклоняется как обращение неактивного пользователя.
    """

    @patch("apps.users.serializers.send_admin_verification_email.delay")
    def test_approve_action_activates_applicant(self, mock_admin_email):
        from django.contrib.admin.sites import AdminSite
        from django.test import RequestFactory

        from apps.users.admin import UserAdmin

        client = APIClient()
        payload = b2b_registration_payload()
        assert client.post(REGISTER_URL, payload, format="json").status_code == status.HTTP_201_CREATED

        applicant = User.objects.get(email=payload["email"])
        assert applicant.is_active is False

        request = RequestFactory().post("/admin/")
        request.user = User.objects.create_superuser(email=unique_email("root"), password="StrongPassword123!")
        # message_user требует поддержки сообщений — в тестовом запросе её нет
        request._messages = _DummyMessages()

        UserAdmin(User, AdminSite()).approve_b2b_users(request, User.objects.filter(pk=applicant.pk))

        applicant.refresh_from_db()
        assert applicant.verification_status == "verified"
        assert applicant.is_verified is True
        assert applicant.is_active is True


class _DummyMessages:
    def add(self, *args, **kwargs):
        return None
