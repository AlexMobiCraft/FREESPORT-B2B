"""
Unit тесты для Django Admin конфигурации пользователей
Покрывает UserAdmin, admin actions, custom display methods и AuditLog интеграцию
"""

from importlib import import_module
from unittest.mock import patch

import pytest
from django.conf import settings
from django.contrib.admin.sites import AdminSite
from django.contrib.admin.utils import flatten_fieldsets
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group, Permission
from django.test import RequestFactory, TestCase
from django.utils.html import strip_tags

from apps.common.models import AuditLog
from apps.products.models import PriceType
from apps.users.admin import CompanyAdmin, Has1CCandidateFilter, UserAdmin
from apps.users.models import Address, Company

User = get_user_model()
pytestmark = pytest.mark.unit


def build_test_session():
    SessionStore = import_module(settings.SESSION_ENGINE).SessionStore
    return SessionStore()


@pytest.mark.django_db
class TestUserAdmin(TestCase):
    """Тесты для UserAdmin класса"""

    def setUp(self):
        """Настройка тестовых данных"""
        self.site = AdminSite()
        self.admin = UserAdmin(User, self.site)
        self.factory = RequestFactory()

        # Создаем суперпользователя для запросов
        self.superuser = User.objects.create_superuser(
            email="admin@test.com",
            password="testpass123",
            first_name="Admin",
            last_name="User",
        )

        # Создаем тестовых пользователей
        self.retail_user = User.objects.create_user(
            email="retail@test.com",
            password="testpass123",
            first_name="Retail",
            last_name="User",
            role="retail",
            phone="+79001234567",
        )

        self.b2b_user = User.objects.create_user(
            email="b2b@test.com",
            password="testpass123",
            first_name="B2B",
            last_name="User",
            role="wholesale_level1",
            company_name="Test Company",
            tax_id="1234567890",
            is_verified=False,
            verification_status="pending",
        )

        # Создаем компанию для B2B пользователя
        self.company = Company.objects.create(
            user=self.b2b_user,
            legal_name="Test Company LLC",
            tax_id="1234567890",
            legal_address="Test Address",
        )

    def test_list_display_fields(self):
        """Тест конфигурации list_display"""
        expected_fields = [
            "email",
            "full_name",
            "customer_code",
            "role_display",
            "verification_status_display",
            "has_1c_candidate",
            "verify_b2b_link",
            "phone",
            "created_at",
        ]
        self.assertEqual(self.admin.list_display, expected_fields)

    def test_list_filter_fields(self):
        """Тест конфигурации list_filter"""
        expected_filters = [
            "role",
            "is_verified",
            "verification_status",
            Has1CCandidateFilter,
            "created_at",
            "is_active",
            "is_staff",
        ]
        self.assertEqual(self.admin.list_filter, expected_filters)

    def test_has_1c_candidate_column_is_not_sortable(self):
        """
        Колонка считается аннотацией на весь changelist; сортировка по ней
        добавила бы лишний скан ради второстепенного порядка.
        """
        self.assertFalse(hasattr(self.admin.has_1c_candidate, "admin_order_field"))
        self.assertTrue(self.admin.has_1c_candidate.boolean)

    def test_search_fields(self):
        """Тест конфигурации search_fields"""
        expected_fields = [
            "email",
            "first_name",
            "last_name",
            "phone",
            "customer_code",
            "company_name",
            "tax_id",
        ]
        self.assertEqual(self.admin.search_fields, expected_fields)

    def test_readonly_fields(self):
        """Тест readonly_fields для integration данных"""
        expected_readonly = [
            "onec_id",
            "onec_guid",
            # Стори 40.3: вид цен приходит из 1С, ручная правка разошлась бы
            # с ближайшим импортом
            "onec_price_type_id",
            "onec_price_type_name",
            "onec_link_candidates",
            "last_sync_at",
            "last_sync_from_1c",
            "created_at",
            "updated_at",
            "company_legal_address",
            # GH-462: список менеджеров, которым помогает сотрудник
            "assisted_managers_display",
        ]
        self.assertEqual(self.admin.readonly_fields, expected_readonly)

    def test_list_select_related(self):
        """Тест оптимизации N+1 queries"""
        self.assertEqual(self.admin.list_select_related, ["company"])

    def test_full_name_display(self):
        """Тест метода full_name"""
        result = self.admin.full_name(self.retail_user)
        self.assertEqual(result, "Retail User")

        # Тест с пустым именем
        empty_user = User.objects.create_user(email="empty@test.com", password="testpass123")
        result = self.admin.full_name(empty_user)
        self.assertEqual(result, "-")

    def test_role_display_with_colors(self):
        """Тест метода role_display с цветовой индикацией"""
        result = self.admin.role_display(self.retail_user)
        self.assertIn("●", result)
        self.assertIn("Розничный покупатель", result)
        self.assertIn("#6c757d", result)  # серый цвет для retail

        result = self.admin.role_display(self.b2b_user)
        self.assertIn("●", result)
        self.assertIn("Оптовик уровень 1", result)
        self.assertIn("#0dcaf0", result)  # голубой цвет для wholesale_level1

    def test_verification_status_display_verified(self):
        """Тест отображения верифицированного статуса"""
        self.b2b_user.is_verified = True
        self.b2b_user.verification_status = "verified"
        self.b2b_user.save()

        result = self.admin.verification_status_display(self.b2b_user)
        self.assertIn("✓", result)
        self.assertIn("Верифицирован", result)
        self.assertIn("green", result)

    def test_verification_status_display_pending(self):
        """Тест отображения ожидающего статуса"""
        result = self.admin.verification_status_display(self.b2b_user)
        self.assertIn("⏳", result)
        self.assertIn("Ожидает", result)
        self.assertIn("orange", result)

    def test_verification_status_display_unverified(self):
        """Тест отображения неверифицированного статуса"""
        self.b2b_user.verification_status = "unverified"
        self.b2b_user.save()

        result = self.admin.verification_status_display(self.b2b_user)
        self.assertIn("○", result)
        self.assertIn("Не верифицирован", result)
        self.assertIn("gray", result)

    def test_company_legal_address_display(self):
        """Тест отображения юридического адреса компании"""
        result = self.admin.company_legal_address(self.b2b_user)
        self.assertEqual(result, "Test Address")

        # Тест для пользователя без компании
        result = self.admin.company_legal_address(self.retail_user)
        self.assertEqual(result, "-")

    def test_approve_b2b_users_action(self):
        """Тест массовой верификации B2B пользователей"""
        # Создаем request
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        # Mock messages framework
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Создаем queryset
        queryset = User.objects.filter(id=self.b2b_user.id)

        # Выполняем action
        self.admin.approve_b2b_users(request, queryset)

        # Проверяем результат
        self.b2b_user.refresh_from_db()
        self.assertTrue(self.b2b_user.is_verified)
        self.assertEqual(self.b2b_user.verification_status, "verified")

        # Проверяем AuditLog
        audit_log = AuditLog.objects.filter(
            action="approve_b2b",
            resource_type="User",
            resource_id=str(self.b2b_user.id),
        ).first()
        self.assertIsNotNone(audit_log)
        self.assertEqual(audit_log.user, self.superuser)
        self.assertEqual(audit_log.changes["email"], "b2b@test.com")
        self.assertTrue(audit_log.changes["verified"])

    def test_approve_b2b_users_filters_non_b2b(self):
        """Тест что approve_b2b_users не затрагивает retail пользователей"""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Включаем retail пользователя в queryset
        queryset = User.objects.filter(id__in=[self.retail_user.id, self.b2b_user.id])

        # Выполняем action
        self.admin.approve_b2b_users(request, queryset)

        # Проверяем что retail не изменился
        self.retail_user.refresh_from_db()
        self.assertFalse(self.retail_user.is_verified)

        # Проверяем что B2B изменился
        self.b2b_user.refresh_from_db()
        self.assertTrue(self.b2b_user.is_verified)

    def test_approve_b2b_users_empty_queryset_validation(self):
        """Тест input validation при пустом queryset для approve"""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Только retail пользователи (не B2B)
        queryset = User.objects.filter(id=self.retail_user.id)

        # Выполняем action
        self.admin.approve_b2b_users(request, queryset)

        # Проверяем что AuditLog не создан
        audit_count = AuditLog.objects.filter(action="approve_b2b").count()
        self.assertEqual(audit_count, 0)

    def test_approve_b2b_users_superuser_validation(self):
        """Тест что approve_b2b_users не верифицирует суперпользователей"""
        # Создаем B2B суперпользователя
        b2b_super = User.objects.create_superuser(
            email="b2bsuper@test.com",
            password="testpass123",
        )
        b2b_super.role = "wholesale_level1"
        b2b_super.save()

        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        queryset = User.objects.filter(id=b2b_super.id)

        # Выполняем action
        self.admin.approve_b2b_users(request, queryset)

        # Проверяем что AuditLog не создан
        audit_count = AuditLog.objects.filter(action="approve_b2b", resource_id=str(b2b_super.id)).count()
        self.assertEqual(audit_count, 0)

    def _reject_request(self):
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))
        return request

    def test_reject_b2b_users_action(self):
        """Массовый отказ удаляет новую заявку и пишет AuditLog с email"""
        self.b2b_user.verification_status = "pending"
        self.b2b_user.is_verified = False
        self.b2b_user.save()
        user_id, email = self.b2b_user.id, self.b2b_user.email

        with patch("apps.users.services.verify_b2b_application.send_b2b_rejection_email"):
            self.admin.reject_b2b_users(self._reject_request(), User.objects.filter(id=user_id))

        self.assertFalse(User.objects.filter(id=user_id).exists())
        audit_log = AuditLog.objects.get(action="reject_b2b", resource_type="User", resource_id=str(user_id))
        self.assertEqual(audit_log.changes["email"], str(email))
        self.assertTrue(audit_log.changes["deleted"])

    def test_reject_b2b_users_action_skips_verified(self):
        """Верифицированного клиента массовый отказ не удаляет и не разжалует"""
        self.b2b_user.is_verified = True
        self.b2b_user.verification_status = "verified"
        self.b2b_user.save()

        with patch("apps.users.services.verify_b2b_application.send_b2b_rejection_email") as task:
            self.admin.reject_b2b_users(self._reject_request(), User.objects.filter(id=self.b2b_user.id))

        self.b2b_user.refresh_from_db()
        self.assertTrue(self.b2b_user.is_verified)
        self.assertEqual(self.b2b_user.verification_status, "verified")
        self.assertFalse(AuditLog.objects.filter(action="reject_b2b").exists())
        task.delay.assert_not_called()

    def test_block_users_action(self):
        """Тест массовой блокировки пользователей"""
        # Создаем request
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Создаем queryset
        queryset = User.objects.filter(id=self.retail_user.id)

        # Выполняем action
        self.admin.block_users(request, queryset)

        # Проверяем результат
        self.retail_user.refresh_from_db()
        self.assertFalse(self.retail_user.is_active)

        # Проверяем AuditLog
        audit_log = AuditLog.objects.filter(
            action="block_user",
            resource_type="User",
            resource_id=str(self.retail_user.id),
        ).first()
        self.assertIsNotNone(audit_log)
        self.assertTrue(audit_log.changes["blocked"])

    def test_block_users_skips_superusers(self):
        """Тест что block_users не блокирует суперпользователей"""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Пытаемся заблокировать суперпользователя
        queryset = User.objects.filter(id=self.superuser.id)

        # Выполняем action
        self.admin.block_users(request, queryset)

        # Проверяем что суперпользователь остался активным
        self.superuser.refresh_from_db()
        self.assertTrue(self.superuser.is_active)

        # Проверяем что AuditLog не создан
        audit_log = AuditLog.objects.filter(action="block_user", resource_id=str(self.superuser.id)).first()
        self.assertIsNone(audit_log)

    def test_block_users_empty_queryset_validation(self):
        """Тест input validation при пустом queryset для block"""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Пустой queryset
        queryset = User.objects.none()

        # Выполняем action
        self.admin.block_users(request, queryset)

        # Проверяем что AuditLog не создан
        audit_count = AuditLog.objects.filter(action="block_user").count()
        self.assertEqual(audit_count, 0)

    def test_reject_b2b_users_empty_queryset_validation(self):
        """Тест input validation при пустом queryset для reject"""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        # Только retail пользователи (не B2B)
        queryset = User.objects.filter(id=self.retail_user.id)

        # Выполняем action
        self.admin.reject_b2b_users(request, queryset)

        # Проверяем что AuditLog не создан
        audit_count = AuditLog.objects.filter(action="reject_b2b").count()
        self.assertEqual(audit_count, 0)

    def test_get_client_ip_with_x_forwarded_for(self):
        """Тест получения IP из X-Forwarded-For заголовка"""
        request = self.factory.get("/admin/")
        request.META["HTTP_X_FORWARDED_FOR"] = " 192.168.1.1 , 10.0.0.1"

        ip = self.admin._get_client_ip(request)
        self.assertEqual(ip, "192.168.1.1")

    def test_get_client_ip_with_remote_addr(self):
        """Тест получения IP из REMOTE_ADDR"""
        request = self.factory.get("/admin/")
        request.META["REMOTE_ADDR"] = "127.0.0.1"

        ip = self.admin._get_client_ip(request)
        self.assertEqual(ip, "127.0.0.1")

    def test_get_client_ip_fallback(self):
        """Тест fallback для IP адреса"""
        request = self.factory.get("/admin/")
        # RequestFactory устанавливает REMOTE_ADDR в 127.0.0.1 по умолчанию
        # Удаляем его для теста fallback
        if "REMOTE_ADDR" in request.META:
            del request.META["REMOTE_ADDR"]

        ip = self.admin._get_client_ip(request)
        self.assertEqual(ip, "0.0.0.0")

    def test_block_users_audit_log_uses_zero_ip_when_remote_addr_missing(self):
        """Admin action сохраняет совместимый fallback IP при отсутствии REMOTE_ADDR."""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        del request.META["REMOTE_ADDR"]
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        self.admin.block_users(request, User.objects.filter(id=self.retail_user.id))

        audit_log = AuditLog.objects.filter(action="block_user").latest("created_at")
        self.assertEqual(audit_log.ip_address, "0.0.0.0")

    def test_company_inline_configuration(self):
        """Тест конфигурации CompanyInline"""
        from apps.users.admin import CompanyInline

        inline = CompanyInline(User, self.site)
        self.assertEqual(inline.model, Company)
        self.assertFalse(inline.can_delete)

    def test_address_inline_configuration(self):
        """Тест конфигурации AddressInline"""
        from apps.users.admin import AddressInline

        inline = AddressInline(User, self.site)
        self.assertEqual(inline.model, Address)
        self.assertEqual(inline.extra, 0)

    def test_admin_actions_list(self):
        """Тест списка доступных admin actions"""
        expected_actions = [
            "approve_b2b_users",
            "reject_b2b_users",
            "link_1c_customer",
            "block_users",
            # Стори 42.4: разблокировка, доступна и в /admin/, и в /manager/.
            "unblock_users",
        ]
        self.assertEqual(self.admin.actions, expected_actions)

    def test_fieldsets_structure(self):
        """Тест структуры fieldsets"""
        fieldsets = self.admin.fieldsets

        # Проверяем количество секций (Story 9.1: 6 секций; стори 42.2: + «Ответственный менеджер»)
        self.assertEqual(len(fieldsets), 7)

        # Проверяем названия секций
        section_names = [fs[0] for fs in fieldsets]
        self.assertIn("Основная информация", section_names)
        self.assertIn("B2B данные", section_names)
        self.assertIn("Роль и статус", section_names)
        self.assertIn("Ответственный менеджер", section_names)
        self.assertIn("Интеграция с 1С", section_names)
        self.assertIn("Временные метки", section_names)

        # Поле password выводит кнопку на форму смены пароля
        main_fields = dict(fieldsets)["Основная информация"]["fields"]
        self.assertIn("password", main_fields)

    def test_add_fieldsets_structure(self):
        """Тест структуры add_fieldsets для создания пользователя"""
        add_fieldsets = self.admin.add_fieldsets

        # Проверяем наличие обязательных полей
        fields = add_fieldsets[0][1]["fields"]
        self.assertIn("email", fields)
        self.assertIn("password1", fields)
        self.assertIn("password2", fields)
        self.assertIn("role", fields)


@pytest.mark.django_db
class TestCompanyAdmin(TestCase):
    """Тесты для CompanyAdmin"""

    def setUp(self):
        """Настройка тестовых данных"""
        self.site = AdminSite()
        self.admin = CompanyAdmin(Company, self.site)

        self.user = User.objects.create_user(email="test@test.com", password="testpass123")

        self.company = Company.objects.create(
            user=self.user,
            legal_name="Test Company",
            tax_id="1234567890",
            legal_address="Test Address",
        )

    def test_list_display_fields(self):
        """Тест конфигурации list_display"""
        expected_fields = ["legal_name", "tax_id", "user", "created_at"]
        self.assertEqual(self.admin.list_display, expected_fields)

    def test_search_fields(self):
        """Тест конфигурации search_fields"""
        expected_fields = ["legal_name", "tax_id", "user__email"]
        self.assertEqual(self.admin.search_fields, expected_fields)


@pytest.mark.django_db
class TestAuditLogIntegration(TestCase):
    """Тесты интеграции с AuditLog"""

    def setUp(self):
        """Настройка тестовых данных"""
        self.site = AdminSite()
        self.admin = UserAdmin(User, self.site)
        self.factory = RequestFactory()

        self.superuser = User.objects.create_superuser(email="admin@test.com", password="testpass123")

        self.b2b_user = User.objects.create_user(
            email="b2b@test.com",
            password="testpass123",
            role="wholesale_level1",
            verification_status="pending",
        )

    def test_audit_log_created_on_approve(self):
        """Тест создания AuditLog при верификации"""
        initial_count = AuditLog.objects.count()

        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Test Browser"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        queryset = User.objects.filter(id=self.b2b_user.id)
        self.admin.approve_b2b_users(request, queryset)

        # Проверяем что создана одна запись
        self.assertEqual(AuditLog.objects.count(), initial_count + 1)

        # Проверяем содержимое записи
        log = AuditLog.objects.latest("created_at")
        self.assertEqual(log.action, "approve_b2b")
        self.assertEqual(log.resource_type, "User")
        self.assertEqual(log.user, self.superuser)
        self.assertEqual(log.ip_address, "127.0.0.1")

    def test_audit_log_contains_changes(self):
        """Тест что AuditLog содержит детали изменений"""
        request = self.factory.post("/admin/users/user/")
        request.user = self.superuser
        request.META["REMOTE_ADDR"] = "127.0.0.1"
        request.META["HTTP_USER_AGENT"] = "Mozilla/5.0"
        from django.contrib.messages.storage.cookie import CookieStorage

        setattr(request, "session", build_test_session())
        setattr(request, "_messages", CookieStorage(request))

        queryset = User.objects.filter(id=self.b2b_user.id)
        self.admin.approve_b2b_users(request, queryset)

        log = AuditLog.objects.latest("created_at")
        self.assertIn("email", log.changes)
        self.assertIn("role", log.changes)
        self.assertIn("verified", log.changes)
        self.assertEqual(log.changes["email"], "b2b@test.com")
        self.assertEqual(log.changes["role"], "wholesale_level1")
        self.assertTrue(log.changes["verified"])


@pytest.mark.django_db
class TestRoleDisplayWholesaleLevel4(TestCase):
    """
    Стори 39.3, AC6: у роли уровня 4 собственный цвет бейджа.

    Без записи в role_colors роль молча получает серый дефолт #6c757d и
    визуально сливается с retail — дефект, неотличимый от «так и задумано».
    """

    def setUp(self):
        self.admin = UserAdmin(User, AdminSite())
        self.level4_user = User.objects.create_user(
            email="opt4-badge@test.com",
            password="testpass123",
            role="wholesale_level4",
            is_verified=True,
        )

    def test_badge_is_not_default_grey(self):
        """Цвет отличается от серого дефолта, который получает роль без записи"""
        result = self.admin.role_display(self.level4_user)

        self.assertIn("●", result)
        self.assertIn("Оптовик уровень 4", result)
        self.assertNotIn("#6c757d", result)

    def test_badge_color_is_unique_among_roles(self):
        """Цвет не совпадает ни с одной из семи существующих ролей"""
        colors = {}
        for role, _ in User.ROLE_CHOICES:
            user = User.objects.create_user(
                email=f"badge-{role}@test.com",
                password="testpass123",
                role=role,
            )
            colors[role] = self.admin.role_display(user)

        level4_color = colors["wholesale_level4"]
        others = [markup for role, markup in colors.items() if role != "wholesale_level4"]
        # unregistered намеренно без своего цвета — падает в серый дефолт,
        # поэтому сравниваем именно с ролями, у которых цвет объявлен
        for markup in others:
            if "#6c757d" in markup:
                continue
            self.assertNotEqual(_extract_badge_color(markup), _extract_badge_color(level4_color))


def _extract_badge_color(markup: str) -> str:
    """HEX-цвет из разметки бейджа role_display"""
    return markup.split("color: ", 1)[1].split(";", 1)[0]


@pytest.mark.django_db
class TestUserAdminPriceType(TestCase):
    """
    Отображение вида цен из 1С в карточке пользователя (стори 40.3).

    GUID и наименование только читаются: значение приходит из 1С, ручная
    правка разошлась бы с ближайшим импортом.
    """

    # Реальный GUID вида цен «РРЦ» из выгрузки контрагентов. Записи «Опт 4»
    # (4c1962d2-...) в тестах избегаем: её заводит миграция products/0053,
    # а тестовая БД строится с миграциями — создание дало бы duplicate key.
    RRP_PRICE_TYPE_GUID = "3d1482c4-bd77-11e4-afc8-20cf3073dde3"

    def setUp(self):
        self.site = AdminSite()
        self.admin = UserAdmin(User, self.site)

    def _make_user(self, price_type_id: str) -> User:
        return User.objects.create_user(
            email=f"price-type-{price_type_id or 'empty'}@test.com",
            password="testpass123",
            onec_price_type_id=price_type_id,
        )

    def test_price_type_fields_are_readonly(self):
        """AC7: оба поля объявлены readonly"""
        self.assertIn("onec_price_type_id", self.admin.readonly_fields)
        self.assertIn("onec_price_type_name", self.admin.readonly_fields)

    def test_price_type_fields_in_1c_fieldset(self):
        """AC7: оба поля выведены в блоке «Интеграция с 1С»"""
        section = next(fs for fs in self.admin.fieldsets if fs[0] == "Интеграция с 1С")
        fields = section[1]["fields"]

        self.assertIn("onec_price_type_id", fields)
        self.assertIn("onec_price_type_name", fields)
        # Порядок: рядом с onec_guid и до блока кандидатов на привязку
        self.assertLess(fields.index("onec_guid"), fields.index("onec_price_type_id"))
        self.assertLess(fields.index("onec_price_type_name"), fields.index("onec_link_candidates"))

    def test_price_type_fields_not_in_list_display_or_search(self):
        """
        AC7: GUID в списке пользователей не выводится и не ищется.

        В changelist'е он нечитаем, а в search_fields дал бы лишний OR по
        полю, которое менеджер никогда не набирает руками.
        """
        self.assertNotIn("onec_price_type_id", self.admin.list_display)
        self.assertNotIn("onec_price_type_name", self.admin.list_display)
        self.assertNotIn("onec_price_type_id", self.admin.search_fields)

    def test_price_type_name_resolved_from_reference(self):
        """AC8: GUID есть в справочнике — показывается наименование"""
        price_type, _ = PriceType.objects.get_or_create(
            onec_id=self.RRP_PRICE_TYPE_GUID,
            defaults={"onec_name": "РРЦ", "product_field": "retail_price"},
        )
        user = self._make_user(self.RRP_PRICE_TYPE_GUID)

        self.assertEqual(self.admin.onec_price_type_name(user), price_type.onec_name)

    def test_price_type_name_is_case_insensitive(self):
        """
        AC8: регистр GUID роли не играет.

        Регистр onec_id в справочнике не нормализован (выяснено в 40.2),
        поэтому сравнение идёт через iexact.
        """
        PriceType.objects.get_or_create(
            onec_id=self.RRP_PRICE_TYPE_GUID.upper(),
            defaults={"onec_name": "РРЦ", "product_field": "retail_price"},
        )
        user = self._make_user(self.RRP_PRICE_TYPE_GUID)

        self.assertEqual(self.admin.onec_price_type_name(user), "РРЦ")

    def test_price_type_name_empty_guid(self):
        """AC8: поле пусто — прочерк, без обращения к справочнику"""
        user = self._make_user("")

        self.assertEqual(self.admin.onec_price_type_name(user), "—")

    def test_price_type_name_unknown_guid(self):
        """AC8: GUID справочнику неизвестен — прочерк, а не исключение"""
        user = self._make_user(self.RRP_PRICE_TYPE_GUID)
        self.assertFalse(PriceType.objects.filter(onec_id__iexact=self.RRP_PRICE_TYPE_GUID).exists())

        self.assertEqual(self.admin.onec_price_type_name(user), "—")


@pytest.mark.django_db
class TestUserAdminPrivilegeEscalation(TestCase):
    """
    Стори 42.1, AC4: пользователь с `users.change_user`, не суперпользователь,
    не может выдать себе или другому `is_staff`, `is_superuser`, группу или право
    и не может изменить, удалить или сменить пароль суперпользователю.
    """

    def setUp(self):
        self.admin = UserAdmin(User, AdminSite())
        self.factory = RequestFactory()
        self.editor = self._make_staff("view_user", "change_user")
        self.superuser = User.objects.create_superuser(email="escalation-su@test.com", password="testpass123")
        self.target = User.objects.create_user(
            email="escalation-target@test.com",
            password="testpass123",
            first_name="Цель",
            last_name="Клиент",
            role="retail",
        )

    def _make_staff(self, *codenames: str) -> User:
        staff = User.objects.create_user(
            email=f"escalation-staff-{'-'.join(codenames)}@test.com",
            password="testpass123",
            is_staff=True,
        )
        for codename in codenames:
            staff.user_permissions.add(Permission.objects.get(content_type__app_label="users", codename=codename))
        # Свежий объект: кэш прав не должен помнить состояние до выдачи.
        return User.objects.get(pk=staff.pk)

    def _request(self, user: User):
        request = self.factory.get("/admin/users/user/")
        request.user = user
        return request

    def _fields(self, user: User, obj: User | None) -> set[str]:
        return set(flatten_fieldsets(self.admin.get_fieldsets(self._request(user), obj)))

    def test_privilege_fields_hidden_from_non_superuser(self):
        fields = self._fields(self.editor, self.target)

        assert fields.isdisjoint(UserAdmin.PRIVILEGE_FIELDS)
        # Остальное в «Роль и статус» осталось, блок «Права доступа» исчез целиком.
        assert {"role", "is_active", "email"} <= fields
        names = [name for name, _ in self.admin.get_fieldsets(self._request(self.editor), self.target)]
        assert "Права доступа" not in names
        assert "Роль и статус" in names

    def test_privilege_fields_visible_to_superuser(self):
        fields = self._fields(self.superuser, self.target)

        assert set(UserAdmin.PRIVILEGE_FIELDS) <= fields

    def test_add_form_has_no_privilege_fields_for_non_superuser(self):
        assert self._fields(self.editor, None).isdisjoint(UserAdmin.PRIVILEGE_FIELDS)

    def test_onec_link_candidates_still_hidden_without_candidates(self):
        assert "onec_link_candidates" not in self._fields(self.editor, self.target)
        assert "onec_link_candidates" not in self._fields(self.superuser, self.target)

    def test_forged_post_does_not_change_privileges(self):
        group = Group.objects.create(name="Чужая группа эскалации")
        permission = Permission.objects.get(content_type__app_label="users", codename="delete_user")
        request = self._request(self.editor)
        form_class = self.admin.get_form(request, self.target, change=True)

        assert set(form_class.base_fields).isdisjoint(UserAdmin.PRIVILEGE_FIELDS)

        initial_form = form_class(instance=self.target)
        data = {}
        for name in initial_form.fields:
            value = initial_form[name].value()
            if value is not None:
                data[name] = value
        data.update(
            {
                "is_superuser": "on",
                "is_staff": "on",
                "groups": [str(group.pk)],
                "user_permissions": [str(permission.pk)],
            }
        )
        form = form_class(data=data, instance=self.target)
        assert form.is_valid(), form.errors
        saved = form.save(commit=False)
        saved.save()
        form.save_m2m()

        self.target.refresh_from_db()
        assert self.target.is_superuser is False
        assert self.target.is_staff is False
        assert not self.target.groups.exists()
        assert not self.target.user_permissions.exists()

    def test_superuser_form_keeps_privilege_fields(self):
        form_class = self.admin.get_form(self._request(self.superuser), self.target, change=True)

        assert set(UserAdmin.PRIVILEGE_FIELDS) <= set(form_class.base_fields)

    def test_non_superuser_cannot_change_or_delete_superuser(self):
        editor = self._make_staff("view_user", "change_user", "delete_user")
        request = self._request(editor)

        assert self.admin.has_change_permission(request, self.superuser) is False
        assert self.admin.has_delete_permission(request, self.superuser) is False
        assert self.admin.has_change_permission(request, self.target) is True
        assert self.admin.has_delete_permission(request, self.target) is True
        # Без объекта (список, массовые действия) — обычная проверка права.
        assert self.admin.has_change_permission(request) is True

    def test_superuser_can_change_and_delete_superuser(self):
        other_superuser = User.objects.create_superuser(email="escalation-su2@test.com", password="testpass123")
        request = self._request(self.superuser)

        assert self.admin.has_change_permission(request, other_superuser) is True
        assert self.admin.has_delete_permission(request, other_superuser) is True


# ---------------------------------------------------------------------------
# GH-462: помощник менеджера в /admin/
# ---------------------------------------------------------------------------


def _admin_card_payload(response) -> dict:
    """POST-данные карточки /admin/ из GET-контекста: поля формы и формсеты инлайнов."""

    def put(data: dict, name: str, value) -> None:
        if value is None or value is False:
            return
        data[name] = "on" if value is True else value

    data: dict = {}
    form = response.context["adminform"].form
    for name in form.fields:
        put(data, name, form[name].value())
    for inline in response.context["inline_admin_formsets"]:
        formset = inline.formset
        for name in formset.management_form.fields:
            data[f"{formset.prefix}-{name}"] = formset.management_form[name].value()
        for inline_form in formset.forms:
            for name in inline_form.fields:
                put(data, inline_form.add_prefix(name), inline_form[name].value())
    return data


@pytest.mark.django_db
class TestUserAdminAssistant:
    """Поле «Помощник», его журнал и автоснятие связок в /admin/ (GH-462)."""

    @pytest.fixture
    def owner(self):
        return User.objects.create_superuser(email="owner@optisport.ru", password="testpass123")

    @pytest.fixture
    def owner_client(self, client, owner):
        client.force_login(owner)
        return client

    @staticmethod
    def _staff(email, group="Менеджеры", **extra):
        user = User.objects.create_user(email=email, password="testpass123", is_staff=True, **extra)
        user.groups.add(Group.objects.get_or_create(name=group)[0])
        return User.objects.get(pk=user.pk)

    @staticmethod
    def _url(user):
        return f"/admin/users/user/{user.pk}/change/"

    def _save(self, client, user, **changes):
        response = client.get(self._url(user))
        assert response.status_code == 200
        data = _admin_card_payload(response)
        for name, value in changes.items():
            if value is None:
                data.pop(name, None)
            else:
                data[name] = value
        return client.post(self._url(user), data, follow=True)

    def test_field_only_on_staff_card(self, owner_client, owner):
        manager = self._staff("milovanov@optisport.ru", first_name="Иван", last_name="Милованов")
        assistant = self._staff("assist@optisport.ru", first_name="Ангелина", last_name="Осепьянц")
        boss = self._staff("boss@optisport.ru", group="Руководители")
        client_user = User.objects.create_user(email="client@example.com", password="testpass123")

        form = owner_client.get(self._url(manager)).context["adminform"].form
        choices = set(form.fields["assistant"].queryset.values_list("pk", flat=True))
        assert assistant.pk in choices
        assert not choices & {manager.pk, boss.pk, owner.pk}
        assert form.fields["assistant"].label_from_instance(assistant) == "Ангелина Осепьянц (assist@optisport.ru)"

        for user in (client_user, owner):
            assert "assistant" not in owner_client.get(self._url(user)).context["adminform"].form.fields

    def test_change_is_logged_with_labels(self, owner_client, owner):
        manager = self._staff("milovanov@optisport.ru")
        assistant = self._staff("assist@optisport.ru")

        response = self._save(owner_client, manager, assistant=str(assistant.pk))

        assert response.status_code == 200
        assert User.objects.get(pk=manager.pk).assistant_id == assistant.pk
        log = AuditLog.objects.get(action="change_staff_assistant")
        assert log.user == owner
        assert log.resource_id == str(manager.pk)
        assert log.details["changes"] == {"email": "milovanov@optisport.ru", "old": None, "new": "assist@optisport.ru"}

        card = owner_client.get(self._url(assistant)).content.decode()
        assert "Помогает менеджерам" in card
        assert "milovanov@optisport.ru" in card

    def test_ineligible_assistant_does_not_break_other_edits(self, owner_client):
        manager = self._staff("milovanov@optisport.ru")
        assistant = self._staff("assist@optisport.ru")
        User.objects.filter(pk=manager.pk).update(assistant=assistant)
        User.objects.filter(pk=assistant.pk).update(is_active=False)

        response = self._save(owner_client, manager, phone="+79001112233")

        assert "errors" not in response.context or not response.context["errors"]
        manager.refresh_from_db()
        assert manager.phone == "+79001112233"
        assert manager.assistant_id == assistant.pk
        assert not AuditLog.objects.filter(action="change_staff_assistant").exists()

    def test_self_as_assistant_is_rejected(self, owner_client):
        manager = self._staff("milovanov@optisport.ru")

        response = self._save(owner_client, manager, assistant=str(manager.pk))

        assert response.context["adminform"].form.errors.get("assistant")
        assert User.objects.get(pk=manager.pk).assistant_id is None

    @pytest.mark.parametrize(
        "changes, reason",
        [
            pytest.param({"is_active": None}, "blocked", id="blocked-in-card"),
            pytest.param({"is_staff": None}, "ineligible", id="is_staff-off"),
            pytest.param({"groups": "marketing"}, "marketing", id="marketing"),
            pytest.param({"groups": "supervisors"}, "ineligible", id="supervisors"),
        ],
    )
    def test_card_releases_links(self, owner_client, owner, changes, reason):
        assistant = self._staff("assist@optisport.ru")
        managers = [self._staff("milovanov@optisport.ru"), self._staff("lopatina@optisport.ru")]
        User.objects.filter(pk__in=[m.pk for m in managers]).update(assistant=assistant)
        if changes.get("groups") == "marketing":
            changes = {"groups": [str(Group.objects.get_or_create(name="Маркетинг")[0].pk)]}
        elif changes.get("groups") == "supervisors":
            changes = {"groups": [str(Group.objects.get_or_create(name="Руководители")[0].pk)]}

        response = self._save(owner_client, assistant, **changes)

        assert response.status_code == 200
        assert not User.objects.filter(assistant=assistant).exists()
        logs = AuditLog.objects.filter(action="change_staff_assistant")
        assert sorted(log.resource_id for log in logs) == sorted(str(m.pk) for m in managers)
        assert {log.details["changes"]["reason"] for log in logs} == {reason}
        assert all(log.user == owner for log in logs)
        assert any("больше не помощник" in str(message) for message in response.context["messages"])

    def test_manager_moved_to_marketing_loses_own_assistant(self, owner_client, owner):
        """Как в /supervisor/: переведённый в «Маркетинг» теряет своего помощника, запись в журнале."""
        manager = self._staff("milovanov@optisport.ru")
        assistant = self._staff("assist@optisport.ru")
        User.objects.filter(pk=manager.pk).update(assistant=assistant)
        marketing = str(Group.objects.get_or_create(name="Маркетинг")[0].pk)

        response = self._save(owner_client, manager, groups=[marketing])

        assert response.status_code == 200
        assert User.objects.get(pk=manager.pk).assistant_id is None
        log = AuditLog.objects.get(action="change_staff_assistant")
        assert log.resource_id == str(manager.pk)
        assert log.user == owner
        assert log.details["changes"] == {
            "email": "milovanov@optisport.ru",
            "old": "assist@optisport.ru",
            "new": None,
            "reason": "marketing",
        }

    def test_other_group_change_keeps_own_assistant(self, owner_client):
        manager = self._staff("milovanov@optisport.ru")
        assistant = self._staff("assist@optisport.ru")
        User.objects.filter(pk=manager.pk).update(assistant=assistant)
        managers = str(Group.objects.get(name="Менеджеры").pk)
        supervisors = str(Group.objects.get_or_create(name="Руководители")[0].pk)

        self._save(owner_client, manager, groups=[managers, supervisors])

        assert User.objects.get(pk=manager.pk).assistant_id == assistant.pk
        assert not AuditLog.objects.filter(action="change_staff_assistant").exists()

    def test_block_action_releases_links(self, owner_client, owner):
        assistant = self._staff("assist@optisport.ru")
        manager = self._staff("milovanov@optisport.ru")
        User.objects.filter(pk=manager.pk).update(assistant=assistant)

        owner_client.post(
            "/admin/users/user/",
            {"action": "block_users", "_selected_action": [str(assistant.pk)]},
            follow=True,
        )

        assert User.objects.get(pk=manager.pk).assistant_id is None
        log = AuditLog.objects.get(action="change_staff_assistant")
        assert log.details["changes"]["reason"] == "blocked"

        # Разблокировка связку не возвращает.
        owner_client.post(
            "/admin/users/user/",
            {"action": "unblock_users", "_selected_action": [str(assistant.pk)]},
            follow=True,
        )
        assert User.objects.get(pk=manager.pk).assistant_id is None
