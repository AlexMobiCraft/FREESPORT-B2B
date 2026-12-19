"""
Unit тесты для Celery email tasks (Story 29.4).

Тестирует:
- Отправку email админам при B2B регистрации
- Отправку email пользователю о pending статусе
- Обработку несуществующих пользователей
- Retry логику при SMTP ошибках
"""

from smtplib import SMTPException
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth.models import Group
from django.core import mail
from django.utils import timezone

from apps.users.models import User
from apps.users.staff_roles import MANAGERS_GROUP, MARKETING_GROUP, SUPERVISORS_GROUP
from apps.users.tasks import monitor_pending_verification_queue, send_admin_verification_email, send_user_pending_email
from tests.factories import UserFactory


@pytest.fixture
def verification_recipient(db):
    """Fixture to create a notification recipient for B2B verification."""
    from apps.common.models import NotificationRecipient

    return NotificationRecipient.objects.create(
        email="admin@example.com",
        name="Admin",
        is_active=True,
        notify_user_verification=True,
        notify_pending_queue=True,
    )


@pytest.mark.unit
@pytest.mark.django_db
class TestSendAdminVerificationEmail:
    """Unit тесты для send_admin_verification_email task."""

    @patch("apps.users.tasks.send_mail")
    def test_send_admin_verification_email_success(self, mock_send_mail, settings, verification_recipient):
        """Успешная отправка email админу при B2B регистрации."""
        # Настраиваем ADMINS (хотя теперь используется NotificationRecipient)
        settings.ADMINS = [("Admin", "admin@example.com")]
        settings.SITE_URL = "http://localhost:3000"

        # Создаем B2B пользователя
        user = UserFactory(
            role="wholesale_level1",
            company_name="Test Company",
            email="b2b@example.com",
            first_name="Иван",
            last_name="Петров",
        )

        result = send_admin_verification_email(user.id)

        assert result is True
        mock_send_mail.assert_called_once()

        # Проверяем параметры вызова
        call_kwargs = mock_send_mail.call_args
        assert "Test Company" in call_kwargs.kwargs["subject"]
        assert "admin@example.com" in call_kwargs.kwargs["recipient_list"]
        assert call_kwargs.kwargs["html_message"] is not None
        # Ссылка письма ведёт на страницу подтверждения заявки, а не на полную карточку.
        verify_path = f"/admin/users/user/{user.id}/verify/"
        assert verify_path in call_kwargs.kwargs["html_message"]
        assert verify_path in call_kwargs.kwargs["message"]

    @patch("apps.users.tasks.send_mail")
    def test_send_admin_email_no_admins_configured(self, mock_send_mail, settings):
        """Пропуск отправки если нет получателей в БД."""
        # Очищаем получателей (в этом тесте нам не нужен verification_recipient)
        from apps.common.models import NotificationRecipient

        NotificationRecipient.objects.all().delete()

        user = UserFactory(role="trainer", company_name="Fitness Club")

        result = send_admin_verification_email(user.id)

        assert result is False
        mock_send_mail.assert_not_called()

    def test_send_admin_email_user_not_found(self):
        """Обработка несуществующего пользователя."""
        result = send_admin_verification_email(99999)

        assert result is False

    @patch("apps.users.tasks.send_mail")
    def test_send_admin_email_with_tax_id(self, mock_send_mail, settings, verification_recipient):
        """Email с ИНН для wholesale пользователей."""
        settings.ADMINS = [("Admin", "admin@test.com")]
        settings.SITE_URL = "http://localhost"

        user = UserFactory(
            role="wholesale_level2",
            company_name="ООО Тест",
            tax_id="1234567890",
            email="wholesale@test.com",
        )

        result = send_admin_verification_email(user.id)

        assert result is True
        mock_send_mail.assert_called_once()

    @patch("apps.users.tasks.send_mail")
    def test_send_admin_email_contains_phone(self, mock_send_mail, verification_recipient):
        """Телефон клиента виден в обеих версиях письма."""
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест", phone="+79991234567")

        send_admin_verification_email(user.id)

        call_kwargs = mock_send_mail.call_args.kwargs
        assert "+79991234567" in call_kwargs["html_message"]
        assert "Телефон: +79991234567" in call_kwargs["message"]

    @patch("apps.users.tasks.send_mail")
    def test_send_admin_email_without_phone(self, mock_send_mail, verification_recipient):
        """Без телефона в письме пишется «не указан», а не пустое место."""
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест", phone="")

        send_admin_verification_email(user.id)

        call_kwargs = mock_send_mail.call_args.kwargs
        assert "Телефон: не указан" in call_kwargs["message"]
        assert "не указан" in call_kwargs["html_message"]

    @pytest.mark.parametrize(
        "first_name, last_name, expected",
        [("Анна", "Смирнова", "Анна Смирнова"), ("", "", "region@optisport.ru")],
    )
    @patch("apps.users.tasks.send_mail")
    def test_send_admin_email_contains_responsible_manager(
        self, mock_send_mail, verification_recipient, first_name, last_name, expected
    ):
        """В обеих версиях письма виден ответственный менеджер: ФИО, а без него — email."""
        manager = UserFactory(email="region@optisport.ru", first_name=first_name, last_name=last_name, is_staff=True)
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест")
        # update(): save() переназначил бы менеджера по правилам регионов.
        User.objects.filter(pk=user.pk).update(responsible_manager=manager)

        send_admin_verification_email(user.id)

        call_kwargs = mock_send_mail.call_args.kwargs
        assert f"Менеджер: {expected}" in call_kwargs["message"]
        assert "Менеджер:" in call_kwargs["html_message"]
        assert expected in call_kwargs["html_message"]

    @patch("apps.users.tasks.send_mail")
    def test_send_admin_email_without_responsible_manager(self, mock_send_mail, verification_recipient):
        """Без ответственного строка остаётся с пометкой «не назначен»."""
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест")
        User.objects.filter(pk=user.pk).update(responsible_manager=None)

        send_admin_verification_email(user.id)

        call_kwargs = mock_send_mail.call_args.kwargs
        assert "Менеджер: не назначен" in call_kwargs["message"]
        assert "не назначен" in call_kwargs["html_message"]

    @patch("apps.users.tasks.send_mail")
    def test_section_staff_get_manager_section_link(self, mock_send_mail, settings, verification_recipient):
        """Руководитель и менеджер получают ссылку в /manager/: /admin/ их не пускает."""
        from apps.common.models import NotificationRecipient

        settings.SITE_URL = "https://optisport.ru"
        # Адрес учётной записи и получателя различаются регистром — это один человек.
        _staff("Boss@Optisport.ru", SUPERVISORS_GROUP)
        _staff("manager@optisport.ru", MANAGERS_GROUP)
        _staff("marketing@optisport.ru", MARKETING_GROUP)
        _staff("root@optisport.ru", SUPERVISORS_GROUP, is_superuser=True)
        for email in ("boss@optisport.ru", "manager@optisport.ru", "marketing@optisport.ru", "root@optisport.ru"):
            NotificationRecipient.objects.create(email=email, name=email, notify_user_verification=True)
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест")
        responsible = UserFactory(first_name="Анна", last_name="Смирнова", is_staff=True)
        User.objects.filter(pk=user.pk).update(responsible_manager=responsible)

        assert send_admin_verification_email(user.id) is True

        assert mock_send_mail.call_count == 2
        by_recipients = {
            frozenset(call.kwargs["recipient_list"]): call.kwargs for call in mock_send_mail.call_args_list
        }
        admin_mail = by_recipients[frozenset({"admin@example.com", "marketing@optisport.ru", "root@optisport.ru"})]
        manager_mail = by_recipients[frozenset({"boss@optisport.ru", "manager@optisport.ru"})]
        admin_link = f"https://optisport.ru/admin/users/user/{user.id}/verify/"
        manager_link = f"https://optisport.ru/manager/users/user/{user.id}/verify/"
        for part in ("message", "html_message"):
            assert admin_link in admin_mail[part]
            assert manager_link in manager_mail[part]
            assert "/admin/" not in manager_mail[part]
            # Менеджер клиента виден обеим группам получателей.
            assert "Анна Смирнова" in admin_mail[part]
            assert "Анна Смирнова" in manager_mail[part]


def _staff(email, group_name, is_superuser=False):
    """Сотрудник в группе роли: менеджер, руководитель, маркетинг или суперпользователь."""
    staff = UserFactory(email=email, is_staff=True, is_superuser=is_superuser)
    staff.groups.add(Group.objects.get_or_create(name=group_name)[0])
    return staff


@pytest.mark.unit
@pytest.mark.django_db
class TestSendUserPendingEmail:
    """Unit тесты для send_user_pending_email task."""

    @patch("apps.users.tasks.send_mail")
    def test_send_user_pending_email_success(self, mock_send_mail):
        """Успешная отправка pending email пользователю."""
        user = UserFactory(
            first_name="Алексей",
            email="user@example.com",
            role="trainer",
            company_name="Sport Club",
        )

        result = send_user_pending_email(user.id)

        assert result is True
        mock_send_mail.assert_called_once()

        call_kwargs = mock_send_mail.call_args
        assert user.email in call_kwargs.kwargs["recipient_list"]
        assert "[OPTISPORT]" in call_kwargs.kwargs["subject"]

    def test_send_user_email_user_not_found(self):
        """Обработка несуществующего пользователя."""
        result = send_user_pending_email(99999)

        assert result is False

    @patch("apps.users.tasks.send_mail")
    def test_send_user_email_federation_rep(self, mock_send_mail):
        """Email для представителя федерации."""
        user = UserFactory(
            role="federation_rep",
            company_name="Федерация тенниса",
            email="federation@test.com",
        )

        result = send_user_pending_email(user.id)

        assert result is True
        mock_send_mail.assert_called_once()

    def test_email_shows_company_name_from_registration(self):
        """Название компании подставляется в обе части письма, без сырых тегов шаблона."""
        user = UserFactory(
            first_name="Алексей",
            email="user@example.com",
            role="wholesale_level1",
            company_name="ООО Спорт-Опт",
        )

        assert send_user_pending_email(user.id) is True

        message = mail.outbox[0]
        html_body, _ = message.alternatives[0]
        assert "(ООО Спорт-Опт)" in message.body
        assert "(ООО Спорт-Опт)" in html_body
        assert "{{" not in message.body
        assert "{{" not in html_body

    def test_plain_text_company_name_is_not_html_escaped(self):
        """В текстовой части спецсимволы названия остаются как есть, в HTML экранируются."""
        user = UserFactory(role="wholesale_level1", company_name='ООО "Спорт" & Ко', email="user@example.com")

        assert send_user_pending_email(user.id) is True

        message = mail.outbox[0]
        html_body, _ = message.alternatives[0]
        assert '(ООО "Спорт" & Ко)' in message.body
        assert "&amp;amp;" not in message.body
        assert "&amp;" in html_body

    def test_email_without_company_name_has_no_empty_brackets(self):
        """Без названия компании скобки не выводятся."""
        user = UserFactory(role="trainer", company_name="", email="user@example.com")

        assert send_user_pending_email(user.id) is True

        message = mail.outbox[0]
        html_body, _ = message.alternatives[0]
        assert "()" not in message.body
        assert "()" not in html_body

    def test_email_contains_real_site_contacts(self):
        """Контакты в письме совпадают с подвалом сайта, заглушек нет."""
        user = UserFactory(role="trainer", company_name="Sport Club", email="user@example.com")

        assert send_user_pending_email(user.id) is True

        message = mail.outbox[0]
        html_body, _ = message.alternatives[0]
        for body in (message.body, html_body):
            assert "+7 968 273-21-68" in body
            assert "info@optisport.ru" in body
            assert "XXX" not in body
            assert "support@optisport.ru" not in body
        assert 'href="tel:+79682732168"' in html_body
        assert 'href="mailto:info@optisport.ru"' in html_body


@pytest.mark.unit
@pytest.mark.django_db
class TestMonitorPendingVerificationQueue:
    """Unit тесты для monitor_pending_verification_queue task."""

    @patch("apps.users.tasks.send_mail")
    def test_no_alert_below_threshold(self, mock_send_mail, settings):
        """Нет alert если pending < threshold."""
        settings.ADMINS = [("Admin", "admin@test.com")]

        # Создаем 5 pending пользователей (ниже threshold=10)
        for i in range(5):
            UserFactory(
                role="trainer",
                verification_status="pending",
                email=f"user{i}@test.com",
            )

        result = monitor_pending_verification_queue()

        assert result["pending_count"] == 5
        assert result["alert_sent"] is False
        mock_send_mail.assert_not_called()

    @patch("apps.users.tasks.send_mail")
    def test_alert_above_threshold(self, mock_send_mail, settings, verification_recipient):
        """Alert отправляется если pending > threshold."""
        settings.ADMINS = [("Admin", "admin@test.com")]

        # Создаем 11 pending пользователей (выше threshold=10)
        for i in range(11):
            UserFactory(
                role="wholesale_level1",
                verification_status="pending",
                email=f"pending{i}@test.com",
            )

        result = monitor_pending_verification_queue()

        assert result["pending_count"] == 11
        assert result["alert_sent"] is True
        mock_send_mail.assert_called_once()

        # Проверяем subject содержит количество
        call_kwargs = mock_send_mail.call_args
        assert "11" in call_kwargs.kwargs["subject"]

    @patch("apps.users.tasks.send_mail")
    def test_no_alert_if_no_admins(self, mock_send_mail, settings):
        """Нет alert если нет получателей в БД."""
        from apps.common.models import NotificationRecipient

        NotificationRecipient.objects.all().delete()

        for i in range(15):
            UserFactory(
                role="trainer",
                verification_status="pending",
                email=f"noadmin{i}@test.com",
            )

        result = monitor_pending_verification_queue()

        assert result["pending_count"] == 15
        assert result["alert_sent"] is False
        mock_send_mail.assert_not_called()


@pytest.mark.unit
@pytest.mark.django_db
class TestEmailRetryLogic:
    """Тесты для retry логики при SMTP ошибках."""

    @patch("apps.users.tasks.send_mail")
    def test_smtp_error_triggers_retry(self, mock_send_mail, settings, verification_recipient):
        """SMTP ошибка должна вызывать retry."""
        settings.ADMINS = [("Admin", "admin@test.com")]
        settings.SITE_URL = "http://localhost"

        mock_send_mail.side_effect = SMTPException("Connection refused")

        user = UserFactory(role="trainer", company_name="Test Club")

        # Task должен поднять исключение для retry
        with pytest.raises(Exception):
            # Вызываем task напрямую (без .delay) для тестирования
            send_admin_verification_email(user.id)
        """SMTP ошибка должна вызывать retry."""
        settings.ADMINS = [("Admin", "admin@test.com")]
        settings.SITE_URL = "http://localhost"

        mock_send_mail.side_effect = SMTPException("Connection refused")

        user = UserFactory(role="trainer", company_name="Test Club")

        # Task должен поднять исключение для retry
        with pytest.raises(Exception):
            # Вызываем task напрямую (без .delay) для тестирования
            send_admin_verification_email(user.id)
