"""
Unit тесты маршрутизации заявок о регистрации B2B на регионального менеджера.

Покрывает:
- resolve_manager_recipients: страна, код субъекта РФ по ИНН, резерв, дедуп
- send_manager_region_email: успешная отправка, пустой список, отсутствие user
"""

from unittest.mock import patch

import pytest
from django.contrib.auth.models import Group

from apps.common.models import ManagerRoutingRule
from apps.users.models import User
from apps.users.services.region_routing import resolve_manager_recipients, resolve_region_email_recipients
from apps.users.staff_roles import MANAGERS_GROUP, SUPERVISORS_GROUP
from apps.users.tasks import send_manager_region_email
from tests.factories import UserFactory

LOPATINA = "d.lopatina@freesportopt.ru"
GUSEV = "1managermsk@freesportopt.ru"
ISAKOVA = "manager5@freesportopt.ru"
CHERNOV = "managermsk3@freesportopt.ru"
ADMIN = "admin@freesportopt.ru"


def _rule(match_type, match_value, email, active=True):
    return ManagerRoutingRule.objects.create(
        match_type=match_type,
        match_value=match_value,
        manager_email=email,
        is_active=active,
    )


def _staff_manager(email, group=MANAGERS_GROUP, **extra):
    manager = UserFactory(email=email, is_staff=True, **extra)
    manager.groups.add(Group.objects.get_or_create(name=group)[0])
    return manager


def _with_assistant(manager, assistant_email, **extra):
    """Помощник менеджера (GH-462): связка ставится update(), как правка в админке."""
    assistant = _staff_manager(assistant_email, **extra)
    User.objects.filter(pk=manager.pk).update(assistant=assistant)
    return assistant


def _manager_rule(match_type, match_value, manager, email=""):
    return ManagerRoutingRule.objects.create(
        match_type=match_type, match_value=match_value, manager=manager, manager_email=email
    )


@pytest.fixture(autouse=True)
def _clear_routing_rules(db):
    """Изолируем unit-тесты от правил, засеянных data-миграцией."""
    ManagerRoutingRule.objects.all().delete()
    yield


@pytest.fixture
def fallback_rules(db):
    _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", CHERNOV)
    _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", ADMIN)


@pytest.mark.unit
@pytest.mark.django_db
class TestResolveManagerRecipients:
    """Тесты чистой функции разрешения получателей."""

    def test_russia_region_with_manager(self, fallback_rules):
        """РФ + код региона с менеджером → менеджер этого округа."""
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "77", GUSEV)  # ЦФО (Москва)
        assert resolve_manager_recipients("Россия", "7701234567") == [GUSEV]

    def test_yufo_split_by_region(self, fallback_rules):
        """ЮФО делится по регионам: код 23 (Краснодар) → Исакова."""
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "23", ISAKOVA)
        assert resolve_manager_recipients("Россия", "2312345678") == [ISAKOVA]

    def test_ufo_to_lopatina(self, fallback_rules):
        """УФО (код 66) → Лопатина (решение по конфликту в файле)."""
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "66", LOPATINA)
        assert resolve_manager_recipients("Россия", "6612345678") == [LOPATINA]

    def test_foreign_country_ignores_inn(self, fallback_rules):
        """Зарубеж (Беларусь) → менеджер по стране, ИНН игнорируется."""
        _rule(ManagerRoutingRule.MATCH_COUNTRY, "Беларусь", LOPATINA)
        # ИНН выглядит как код региона 77, но страна имеет приоритет.
        assert resolve_manager_recipients("Беларусь", "7701234567") == [LOPATINA]

    def test_unknown_region_falls_back(self, fallback_rules):
        """РФ + неизвестный код региона → резервные адреса."""
        assert set(resolve_manager_recipients("Россия", "0012345678")) == {CHERNOV, ADMIN}

    def test_empty_inn_falls_back(self, fallback_rules):
        """Пустой ИНН → резерв."""
        assert set(resolve_manager_recipients("Россия", "")) == {CHERNOV, ADMIN}

    def test_short_inn_falls_back(self, fallback_rules):
        """Слишком короткий ИНН (< 2 цифр) → резерв."""
        assert set(resolve_manager_recipients("Россия", "7")) == {CHERNOV, ADMIN}

    def test_non_digit_prefix_falls_back(self, fallback_rules):
        """Нечисловой префикс ИНН → резерв."""
        assert set(resolve_manager_recipients("Россия", "AB12345678")) == {CHERNOV, ADMIN}

    def test_inactive_rule_excluded(self, fallback_rules):
        """Неактивное правило исключается → уходит в резерв."""
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "77", GUSEV, active=False)
        assert set(resolve_manager_recipients("Россия", "7701234567")) == {CHERNOV, ADMIN}

    def test_recipients_deduplicated(self, db):
        """Дубли получателей удаляются, порядок сохраняется."""
        _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", CHERNOV)
        _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", CHERNOV)
        assert resolve_manager_recipients("Россия", "") == [CHERNOV]

    def test_no_rules_returns_empty(self, db):
        """Ни одного правила (даже резерва) → пустой список."""
        assert resolve_manager_recipients("Россия", "7701234567") == []

    def test_rule_with_manager_uses_account_email(self, fallback_rules):
        """Правило с учётной записью → письмо на её email, даже если manager_email другой."""
        manager = _staff_manager("gusev.account@freesportopt.ru")
        ManagerRoutingRule.objects.create(
            match_type=ManagerRoutingRule.MATCH_INN_REGION, match_value="77", manager=manager, manager_email=GUSEV
        )
        assert resolve_manager_recipients("Россия", "7701234567") == ["gusev.account@freesportopt.ru"]

    def test_rule_with_manager_without_email_uses_manager_email(self, fallback_rules):
        """У учётной записи менеджера пустой email → письмо на manager_email правила."""
        manager = _staff_manager(None)
        ManagerRoutingRule.objects.create(
            match_type=ManagerRoutingRule.MATCH_INN_REGION, match_value="77", manager=manager, manager_email=GUSEV
        )
        assert resolve_manager_recipients("Россия", "7701234567") == [GUSEV]

    def test_fallback_rule_with_manager_uses_account_email(self, db):
        """Резервное правило с учётной записью → письмо на её email, второй резерв — на свой адрес."""
        manager = _staff_manager("chernov.account@freesportopt.ru")
        ManagerRoutingRule.objects.create(
            match_type=ManagerRoutingRule.MATCH_FALLBACK, match_value="default", manager=manager, manager_email=CHERNOV
        )
        _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", ADMIN)
        assert sorted(resolve_manager_recipients("Россия", "0012345678")) == sorted(
            ["chernov.account@freesportopt.ru", ADMIN]
        )

    def test_rule_without_any_address_falls_back(self, fallback_rules):
        """У менеджера правила нет email и manager_email пуст → резервные адреса, пустой строки нет."""
        ManagerRoutingRule.objects.create(
            match_type=ManagerRoutingRule.MATCH_INN_REGION, match_value="77", manager=_staff_manager(None)
        )
        assert sorted(resolve_manager_recipients("Россия", "7701234567")) == sorted([CHERNOV, ADMIN])


ASSIST = "assist@optisport.ru"
DOKUM = "dokum@optisport.ru"


@pytest.mark.unit
@pytest.mark.django_db
class TestRegionEmailAssistants:
    """GH-462: письмо о заявке получают ещё и помощники менеджеров правил."""

    def test_assistant_of_region_manager_gets_mail(self, fallback_rules):
        """Заявка из региона Гусева: Гусев и Мацегорова, Осепьянц — нет."""
        gusev = _staff_manager(GUSEV)
        _with_assistant(gusev, DOKUM)
        lopatina = _staff_manager(LOPATINA)
        _with_assistant(lopatina, ASSIST)
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "77", gusev)
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "66", lopatina)

        assert resolve_region_email_recipients("Россия", "7701234567") == [GUSEV, DOKUM]
        # Прежняя функция помощников не добавляет.
        assert resolve_manager_recipients("Россия", "7701234567") == [GUSEV]

    def test_without_assistant_recipients_unchanged(self, fallback_rules):
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "77", _staff_manager(GUSEV))

        assert resolve_region_email_recipients("Россия", "7701234567") == [GUSEV]

    def test_rule_only_with_manager_email_has_no_assistants(self, fallback_rules):
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "77", GUSEV)

        assert resolve_region_email_recipients("Россия", "7701234567") == [GUSEV]

    def test_manager_without_email_gives_rule_address_without_assistant(self, fallback_rules):
        manager = _staff_manager(None)
        _with_assistant(manager, DOKUM)
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "77", manager, email=GUSEV)

        assert resolve_region_email_recipients("Россия", "7701234567") == [GUSEV]

    def test_fallback_manager_and_his_assistant(self, db):
        """Регион без адреса → резерв: менеджер X, его помощник и адреса остальных резервных правил."""
        chernov = _staff_manager(CHERNOV)
        _with_assistant(chernov, ASSIST)
        _manager_rule(ManagerRoutingRule.MATCH_FALLBACK, "default", chernov)
        _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", ADMIN)

        assert sorted(resolve_region_email_recipients("Россия", "0012345678")) == sorted([CHERNOV, ADMIN, ASSIST])

    def test_blocked_region_manager_assistant_gets_nothing(self, db):
        """Менеджер региона заблокирован: письмо по резерву и помощнику резервного, его помощнику — нет."""
        gusev = _staff_manager(GUSEV, is_active=False)
        _with_assistant(gusev, DOKUM)
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "77", gusev)
        boss = _staff_manager(CHERNOV, SUPERVISORS_GROUP)
        _with_assistant(boss, ASSIST)
        _manager_rule(ManagerRoutingRule.MATCH_FALLBACK, "default", boss)

        assert resolve_region_email_recipients("Россия", "7701234567") == [CHERNOV, ASSIST]

    @pytest.mark.parametrize("extra", [{"is_active": False}, {"group": SUPERVISORS_GROUP}, {"email": ""}])
    def test_unsuitable_assistant_is_skipped(self, fallback_rules, extra, caplog):
        gusev = _staff_manager(GUSEV)
        email = extra.pop("email", DOKUM)
        _with_assistant(gusev, email, **extra)
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "77", gusev)

        with caplog.at_level("WARNING", logger="apps.users.staff_roles"):
            assert resolve_region_email_recipients("Россия", "7701234567") == [GUSEV]
        assert f"Помощник менеджера {GUSEV} не получит письмо" in caplog.text

    def test_assistant_email_equal_to_rule_address_is_single(self, db):
        """Помощник резервного менеджера с адресом другого резервного правила — одно письмо, регистр не важен."""
        chernov = _staff_manager(CHERNOV)
        _with_assistant(chernov, "Admin@FreeSportOpt.ru")
        _manager_rule(ManagerRoutingRule.MATCH_FALLBACK, "default", chernov)
        _rule(ManagerRoutingRule.MATCH_FALLBACK, "default", ADMIN)

        recipients = resolve_region_email_recipients("Россия", "0012345678")
        assert sorted(email.lower() for email in recipients) == sorted([CHERNOV, ADMIN])

    def test_task_sends_to_assistant_with_manager_link(self, mailoutbox, settings, fallback_rules):
        settings.SITE_URL = "http://localhost"
        gusev = _staff_manager(GUSEV)
        _with_assistant(gusev, DOKUM)
        _manager_rule(ManagerRoutingRule.MATCH_INN_REGION, "77", gusev)
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест", tax_id="7701234567")

        assert send_manager_region_email(user.id) is True

        assert len(mailoutbox) == 1
        assert mailoutbox[0].to == [GUSEV, DOKUM]
        assert f"/manager/users/user/{user.id}/verify/" in mailoutbox[0].body


@pytest.mark.unit
@pytest.mark.django_db
class TestSendManagerRegionEmail:
    """Тесты Celery-таска отправки письма менеджеру."""

    @patch("apps.users.tasks.send_mail")
    def test_send_success(self, mock_send_mail, settings, fallback_rules):
        """Успешная отправка письма менеджеру региона."""
        settings.SITE_URL = "http://localhost"
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "77", GUSEV)

        user = UserFactory(
            role="wholesale_level1",
            company_name="ООО Тест",
            tax_id="7701234567",
            email="b2b77@example.com",
        )

        result = send_manager_region_email(user.id)

        assert result is True
        mock_send_mail.assert_called_once()
        call_kwargs = mock_send_mail.call_args.kwargs
        assert call_kwargs["recipient_list"] == [GUSEV]
        assert "ООО Тест" in call_kwargs["subject"]
        assert call_kwargs["html_message"] is not None
        # Ссылка письма ведёт на страницу подтверждения заявки, а не на полную карточку,
        # и в разделе менеджера: получателя /admin/ не пускает (решение 10 стори 42.4).
        verify_path = f"/manager/users/user/{user.id}/verify/"
        assert verify_path in call_kwargs["html_message"]
        assert verify_path in call_kwargs["message"]

    @patch("apps.users.tasks.send_mail")
    def test_send_includes_registration_phone(self, mock_send_mail, settings, fallback_rules):
        """Телефон, введённый при регистрации, есть и в HTML-, и в текстовой версии письма."""
        settings.SITE_URL = "http://localhost"
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "77", GUSEV)
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест", tax_id="7701234567", phone="+79001234567")

        assert send_manager_region_email(user.id) is True

        call_kwargs = mock_send_mail.call_args.kwargs
        assert "Телефон: +79001234567" in call_kwargs["message"]
        html = " ".join(call_kwargs["html_message"].split())
        assert "<strong>Телефон:</strong> </td> <td" in html
        assert "+79001234567 </td>" in html

    @patch("apps.users.tasks.send_mail")
    def test_send_without_phone_shows_placeholder(self, mock_send_mail, settings, fallback_rules):
        """Пустой телефон (модель допускает blank, например запись из 1С) — строка остаётся, значение «не указан»."""
        settings.SITE_URL = "http://localhost"
        _rule(ManagerRoutingRule.MATCH_INN_REGION, "77", GUSEV)
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест", tax_id="7701234567", phone="")

        assert send_manager_region_email(user.id) is True

        call_kwargs = mock_send_mail.call_args.kwargs
        assert "Телефон: не указан" in call_kwargs["message"]
        assert "не указан </td>" in " ".join(call_kwargs["html_message"].split())

    def test_send_to_rule_manager_account_email(self, mailoutbox, settings, fallback_rules):
        """Задача шлёт письмо на email учётной записи менеджера правила, а не на manager_email (AC7)."""
        settings.SITE_URL = "http://localhost"
        manager = _staff_manager("gusev.account@freesportopt.ru")
        ManagerRoutingRule.objects.create(
            match_type=ManagerRoutingRule.MATCH_INN_REGION, match_value="77", manager=manager, manager_email=GUSEV
        )
        user = UserFactory(role="wholesale_level1", company_name="ООО Тест", tax_id="7701234567")

        assert send_manager_region_email(user.id) is True

        assert len(mailoutbox) == 1
        assert mailoutbox[0].to == ["gusev.account@freesportopt.ru"]

    @patch("apps.users.tasks.send_mail")
    def test_no_recipients_skips(self, mock_send_mail, settings):
        """Нет ни одного правила → письмо не отправляется."""
        settings.SITE_URL = "http://localhost"
        user = UserFactory(role="trainer", company_name="Club", tax_id="0000000000")

        result = send_manager_region_email(user.id)

        assert result is False
        mock_send_mail.assert_not_called()

    def test_user_not_found(self):
        """Несуществующий пользователь → False без исключения."""
        assert send_manager_region_email(999999) is False
