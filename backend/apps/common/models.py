from __future__ import annotations

import secrets
import uuid
from typing import TYPE_CHECKING, Any, cast

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
from django.core.exceptions import ValidationError
from django.db import models
from django.db.models import Q
from django.utils import timezone
from django.utils.translation import gettext_lazy as _

from apps.common.utils.html_sanitizer import sanitize_rich_html
from apps.users.staff_roles import MANAGERS_GROUP, RESPONSIBLE_MANAGER_CHOICES, SUPERVISORS_GROUP

if TYPE_CHECKING:
    pass  # Используется для type hints


class TimeStampedModel(models.Model):
    """Абстрактная модель с полями created_at и updated_at."""

    created_at: models.DateTimeField = models.DateTimeField(
        _("Дата создания"),
        auto_now_add=True,
        help_text="Дата и время создания записи",
    )
    updated_at: models.DateTimeField = models.DateTimeField(
        _("Дата обновления"),
        auto_now=True,
        help_text="Дата и время последнего обновления записи",
    )

    class Meta:
        abstract = True


class SyncLog(TimeStampedModel):
    """Базовая модель для логов синхронизации."""

    sync_type = models.CharField(
        _("Тип синхронизации"),
        max_length=50,
        db_index=True,
        help_text="Тип операции синхронизации (импорт, экспорт и т.д.)",
    )
    status = models.CharField(
        _("Статус"),
        max_length=20,
        db_index=True,
        help_text="Текущий статус операции",
    )
    started_at: models.DateTimeField = models.DateTimeField(
        _("Начало"),
        auto_now_add=True,
        db_index=True,
        help_text="Время начала операции",
    )
    completed_at: models.DateTimeField = models.DateTimeField(
        _("Завершение"),
        null=True,
        blank=True,
        help_text="Время завершения операции (успешно)",
    )
    records_processed = models.PositiveIntegerField(
        _("Обработано записей"),
        default=0,
        help_text="Количество обработанных записей",
    )
    errors_count = models.PositiveIntegerField(
        _("Количество ошибок"),
        default=0,
        help_text="Количество обнаруженных ошибок",
    )
    error_details = models.JSONField(
        _("Детали ошибок"),
        default=dict,
        blank=True,
        help_text="Детальная информация об ошибках в формате JSON",
    )
    duration_ms = models.PositiveIntegerField(
        _("Длительность (мс)"),
        null=True,
        blank=True,
        help_text="Время выполнения в миллисекундах",
    )
    correlation_id = models.UUIDField(
        _("ID корреляции"),
        unique=True,
        db_index=True,
        null=True,
        blank=True,
        help_text="Уникальный идентификатор для группы связанных операций",
    )

    class Meta:
        verbose_name = _("Лог синхронизации")
        verbose_name_plural = _("Логи синхронизации")
        ordering = ["-started_at"]
        indexes = [
            models.Index(fields=["correlation_id", "started_at"]),
            models.Index(fields=["sync_type", "status", "started_at"]),
        ]

    def __str__(self) -> str:
        return f"{self.sync_type} - {self.started_at.strftime('%Y-%m-%d %H:%M')}"


class CustomerSyncLog(TimeStampedModel):
    """Лог синхронизации конкретного клиента."""

    class OperationType(models.TextChoices):
        """Типы операций синхронизации."""

        CREATED = "created", _("Создан")
        UPDATED = "updated", _("Обновлен")
        SKIPPED = "skipped", _("Пропущен")
        ERROR = "error", _("Ошибка")
        IMPORT_FROM_1C = "import_from_1c", _("Импорт из 1С")
        EXPORT_TO_1C = "export_to_1c", _("Экспорт в 1С")
        CUSTOMER_IDENTIFICATION = "customer_identification", _("Идентификация клиента")
        CONFLICT_RESOLUTION = "conflict_resolution", _("Разрешение конфликта")
        SYNC_CHANGES = "sync_changes", _("Синхронизация изменений")
        BATCH_OPERATION = "batch_operation", _("Пакетная операция")
        DATA_VALIDATION = "data_validation", _("Валидация данных")
        NOTIFICATION_FAILED = "notification_failed", _("Ошибка уведомления")

    class StatusType(models.TextChoices):
        """Статусы операций синхронизации."""

        SUCCESS = "success", _("Успешно")
        FAILED = "failed", _("Ошибка")
        ERROR = "error", _("Ошибка")
        WARNING = "warning", _("Предупреждение")
        SKIPPED = "skipped", _("Пропущено")
        PENDING = "pending", _("Ожидание")

    customer = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        verbose_name=_("Клиент"),
        help_text="Связанный пользователь",
    )
    operation_type = models.CharField(
        _("Тип операции"),
        max_length=50,
        choices=OperationType.choices,
        db_index=True,
        help_text="Тип операции с клиентом",
    )
    status = models.CharField(
        _("Статус"),
        max_length=20,
        choices=StatusType.choices,
        db_index=True,
        help_text="Статус операции",
    )
    details = models.JSONField(
        _("Детали"),
        default=dict,
        blank=True,
        help_text="Детальная информация об операции в формате JSON",
    )
    duration_ms = models.PositiveIntegerField(
        _("Длительность (мс)"),
        null=True,
        blank=True,
        help_text="Время выполнения в миллисекундах",
    )
    correlation_id = models.UUIDField(
        _("ID корреляции"),
        db_index=True,
        help_text="ID для группировки связанных операций",
    )
    session = models.CharField(
        _("Сессия"),
        max_length=255,
        db_index=True,
        help_text="Идентификатор сессии пользователя",
    )
    ip_address = models.GenericIPAddressField(
        _("IP адрес"),
        null=True,
        blank=True,
        help_text="IP адрес клиента",
    )
    user_agent = models.TextField(
        _("User Agent"),
        blank=True,
        help_text="User Agent строка браузера",
    )
    onec_id = models.CharField(
        _("ID в 1С"),
        max_length=36,
        db_index=True,
        help_text="Идентификатор клиента в системе 1С",
    )
    error_message = models.TextField(
        _("Сообщение об ошибке"),
        blank=True,
        help_text="Текстовое описание ошибки",
    )

    class Meta:
        verbose_name = _("Лог синхронизации клиента")
        verbose_name_plural = _("Логи синхронизации клиентов")
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["correlation_id", "created_at"]),
            models.Index(fields=["customer", "operation_type", "created_at"]),
        ]

    def __str__(self) -> str:
        date_str = self.created_at.strftime("%Y-%m-%d %H:%M")
        return f"{self.operation_type} - {self.customer} ({date_str})"

    def get_duration_display(self) -> str:
        """Отображение длительности в человекочитаемом формате."""
        if self.duration_ms is None:
            return str(_("Не определено"))

        if self.duration_ms < 1000:
            return str(_("Менее 1 секунды"))
        elif self.duration_ms < 60000:
            seconds = self.duration_ms / 1000
            return str(_(f"{seconds:.1f} сек"))
        elif self.duration_ms < 3600000:
            minutes = self.duration_ms // 60000
            seconds = (self.duration_ms % 60000) // 1000
            return str(_(f"{minutes} мин {seconds} сек"))
        else:
            hours = self.duration_ms // 3600000
            minutes = (self.duration_ms % 3600000) // 60000
            return str(_(f"{hours} ч {minutes} мин"))

    @property
    def correlation_id_short(self) -> str:
        """Короткая версия correlation_id для отображения в списках."""
        return str(self.correlation_id)[:8] + "..." if self.correlation_id else "-"

    @property
    def customer_email(self) -> str:
        """Email клиента, если доступен."""
        if self.customer:
            customer: Any = self.customer
            if hasattr(customer, "email"):
                return str(customer.email or "")
        return str(_("Нет email"))

    @property
    def customer_name(self) -> str:
        """Имя клиента для отображения."""
        if self.customer:
            customer: Any = self.customer
            if hasattr(customer, "get_full_name"):
                return str(customer.get_full_name())
            return str(customer)
        return str(_("Неизвестный клиент"))


class SyncConflict(TimeStampedModel):
    """Модель для отслеживания конфликтов синхронизации."""

    # ...
    customer = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        verbose_name=_("Клиент"),
        help_text="Клиент, с которым связан конфликт",
    )
    conflict_type = models.CharField(
        _("Тип конфликта"),
        max_length=50,
        db_index=True,
        help_text="Тип обнаруженного конфликта данных",
    )
    resolution_strategy = models.CharField(
        _("Стратегия разрешения"),
        max_length=50,
        db_index=True,
        help_text="Выбранная стратегия разрешения конфликта",
    )
    is_resolved = models.BooleanField(
        _("Разрешен"),
        default=False,
        db_index=True,
        help_text="Флаг разрешения конфликта",
    )
    resolved_at = models.DateTimeField(
        _("Дата разрешения"),
        null=True,
        blank=True,
        help_text="Дата и время разрешения конфликта",
    )
    details = models.JSONField(
        _("Детали"),
        default=dict,
        blank=True,
        help_text="Детальная информация о конфликте в формате JSON",
    )

    class Meta:
        verbose_name = _("Конфликт синхронизации")
        verbose_name_plural = _("Конфликты синхронизации")
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["customer", "conflict_type", "created_at"]),
            models.Index(fields=["is_resolved", "resolved_at"]),
        ]

    def __str__(self) -> str:
        date_str = self.created_at.strftime("%Y-%m-%d %H:%M")
        return f"{self.conflict_type} - {self.customer} ({date_str})"


class AuditLog(TimeStampedModel):
    """Аудит лог действий пользователей."""

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        verbose_name=_("Пользователь"),
        help_text="Пользователь, выполнивший действие",
    )
    action = models.CharField(
        _("Действие"),
        max_length=50,
        db_index=True,
        help_text="Тип действия (создание, обновление, удаление)",
    )
    resource_type = models.CharField(
        _("Тип ресурса"),
        max_length=50,
        db_index=True,
        help_text="Тип измененного ресурса",
    )
    resource_id = models.CharField(
        _("ID ресурса"),
        max_length=50,
        db_index=True,
        help_text="Идентификатор измененного ресурса",
    )
    details = models.JSONField(
        _("Детали"),
        default=dict,
        blank=True,
        help_text="Детальная информация об действии в формате JSON",
    )
    ip_address = models.GenericIPAddressField(
        _("IP адрес"),
        null=True,
        blank=True,
        help_text="IP адрес пользователя",
    )
    user_agent = models.TextField(
        _("User Agent"),
        blank=True,
        help_text="User Agent строка браузера",
    )

    class Meta:
        verbose_name = _("Аудит лог")
        verbose_name_plural = _("Аудит логи")
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["user", "action", "created_at"]),
            models.Index(fields=["resource_type", "resource_id", "created_at"]),
        ]

    def __str__(self) -> str:
        date_str = self.created_at.strftime("%Y-%m-%d %H:%M")
        return f"{self.user} - {self.action} {self.resource_type} ({date_str})"

    @property
    def changes(self) -> dict[str, Any]:
        """Получить словарь изменений из деталей."""
        return cast(dict[str, Any], self.details.get("changes", {}))

    @staticmethod
    def log_action(
        user: Any,
        action: str,
        resource_type: str,
        resource_id: Any,
        details: dict | None = None,
        changes: dict | None = None,
        ip_address: str | None = None,
        user_agent: str = "",
    ) -> "AuditLog":
        """
        Утилита для создания записи в аудит логе.

        Args:
            user: Пользователь, выполнивший действие
            action: Тип действия (approve_b2b, reject_b2b, etc.)
            resource_type: Тип затронутого ресурса (User, Product, etc.)
            resource_id: ID затронутого ресурса
            details: Дополнительные детали
            changes: Словарь изменений (старое -> новое)
            ip_address: IP адрес клиента
            user_agent: User Agent строка

        Returns:
            Созданный объект AuditLog
        """
        if details is None:
            details = {}

        if changes:
            details["changes"] = changes

        return AuditLog.objects.create(
            user=user,
            action=action,
            resource_type=resource_type,
            resource_id=str(resource_id),
            details=details,
            ip_address=ip_address,
            user_agent=user_agent,
        )


class Category(models.Model):
    """
    Модель категории для новостей и других типов контента.
    Поддерживает иерархическую структуру и SEO-оптимизацию.
    """

    name = models.CharField(
        _("Название"),
        max_length=100,
        unique=True,
        db_index=True,
        help_text="Название категории (уникальное)",
    )
    slug = models.SlugField(
        _("URL-идентификатор"),
        max_length=100,
        unique=True,
        db_index=True,
        help_text="URL-дружественный идентификатор (генерируется из названия)",
    )
    description = models.TextField(
        _("Описание"),
        blank=True,
        help_text="SEO-описание категории для мета-тегов",
    )
    meta_keywords = models.TextField(
        _("Meta-ключевые слова"),
        blank=True,
        help_text="SEO-ключевые слова через запятую",
    )
    meta_description = models.TextField(
        _("Meta-описание"),
        blank=True,
        help_text="SEO-описание для поисковых систем",
    )
    parent = models.ForeignKey(
        "self",
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        verbose_name=_("Родительская категория"),
        help_text="Родительская категория для иерархии",
    )
    is_active = models.BooleanField(
        _("Активна"),
        default=True,
        db_index=True,
        help_text="Флаг активности категории",
    )
    created_at = models.DateTimeField(
        _("Дата создания"),
        auto_now_add=True,
        help_text="Дата и время создания категории",
    )
    updated_at = models.DateTimeField(
        _("Дата обновления"),
        auto_now=True,
        help_text="Дата и время последнего обновления категории",
    )

    class Meta:
        verbose_name = _("Категория")
        verbose_name_plural = _("Категории")
        ordering = ["name"]
        indexes = [
            models.Index(fields=["parent", "name"]),
            models.Index(fields=["is_active", "name"]),
        ]

    def __str__(self) -> str:
        return self.name

    def get_absolute_url(self) -> str:
        """Возвращает абсолютный URL категории."""
        from django.conf import settings
        from django.urls import reverse

        if self.parent:
            return reverse("common:category-detail", kwargs={"slug": self.slug})
        else:
            return reverse("common:category-list")

    def clean(self):
        """Валидация модели."""
        super().clean()
        if self.parent and self.parent == self:
            from django.core.exceptions import ValidationError

            raise ValidationError(
                _("Категория не может быть родительской для самой себя"),
                code="self_parent",
            )


def generate_unsubscribe_token() -> str:
    """Создаёт непрозрачный URL-safe токен отписки из 32 случайных байт."""
    return secrets.token_urlsafe(32)


class Newsletter(models.Model):
    """Модель для подписки на email-рассылку."""

    email = models.EmailField(
        _("Email"),
        unique=True,
        db_index=True,
        help_text="Email адрес для подписки",
    )
    unsubscribe_token = models.CharField(
        _("Токен отписки"),
        max_length=43,
        unique=True,
        default=generate_unsubscribe_token,
        editable=False,
    )
    is_active = models.BooleanField(
        _("Активна"),
        default=True,
        db_index=True,
        help_text="Флаг активности подписки",
    )
    subscribed_at = models.DateTimeField(
        _("Дата подписки"),
        auto_now_add=True,
        help_text="Дата и время подписки",
    )
    unsubscribed_at = models.DateTimeField(
        _("Дата отписки"),
        null=True,
        blank=True,
        help_text="Дата и время отписки от рассылки",
    )
    ip_address = models.GenericIPAddressField(
        _("IP адрес"),
        null=True,
        blank=True,
        help_text="IP адрес при подписке/отписке",
    )
    user_agent = models.TextField(
        _("User Agent"),
        blank=True,
        help_text="User Agent строка браузера",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        verbose_name=_("Пользователь"),
        help_text="Пользователь, если подписка создана через аутентификацию",
    )

    class Meta:
        verbose_name = _("Подписка на рассылку")
        verbose_name_plural = _("Подписки на рассылку")
        ordering = ["-subscribed_at"]
        indexes = [
            models.Index(fields=["email", "is_active"]),
            models.Index(fields=["is_active", "subscribed_at"]),
        ]

    def __str__(self) -> str:
        return self.email

    def rotate_unsubscribe_token(self) -> None:
        """Делает все прежние ссылки отписки недействительными."""
        self.unsubscribe_token = generate_unsubscribe_token()

    def unsubscribe(self) -> None:
        """Идемпотентно деактивирует подписку, сохраняя дату первой отписки."""
        if not self.is_active:
            return
        self.is_active = False
        self.unsubscribed_at = timezone.now()
        self.save(update_fields=["is_active", "unsubscribed_at"])

    def clean(self):
        """Валидация email адреса."""
        super().clean()
        if self.email:
            self.email = self.email.lower().strip()


# Допустимые значения `UserConsent.source`. Список объявлен на уровне модуля,
# а не в классе: тело вложенного `class Meta` не видит пространство имён внешнего
# класса (Python пропускает class scope при разрешении имён), а CheckConstraint
# нужен именно там. Расхождение с `SOURCE_CHOICES` ловит
# `test_source_values_match_choices`.
USER_CONSENT_SOURCE_VALUES = ["newsletter", "registration", "1c_link", "unknown"]


class UserConsent(models.Model):
    """Фиксация согласий пользователей (152-ФЗ)."""

    # Семантика типов (решение Alex, стори 41.3, 2026-08-30).
    # `pdp_contract` читается шире своей исторической метки: это «согласие на
    # обработку ПДн на заявленном правовом основании», а не исключительно
    # договор поставки. Подписка на рассылку — законный частный случай:
    # обработка адреса является техническим условием отправки письма,
    # о котором человек попросил сам. Поэтому эндпоинт подписки
    # (`apps/common/views.py`, `subscribe`) осознанно пишет ДВЕ записи:
    # `pdp_contract` (ФЗ-152 ст. 9) и `marketing_email` (ФЗ-38 ст. 18) —
    # разные правовые основания, разные сроки отзыва.
    # Метку не переименовываем: смена текста choices тянет миграцию без
    # выигрыша в поведении. Отдельный тип `pdp_newsletter` рассмотрен
    # и отклонён как избыточный.
    CONSENT_TYPE_CHOICES = [
        ("pdp_contract", "Согласие на обработку ПДн для исполнения договора"),
        ("marketing_email", "Согласие на получение рекламных рассылок"),
    ]

    # Источник согласия (стори 41.9). Точек записи в коде две, а источников три:
    # `registration` и `1c_link` — это одна и та же пара `create` в
    # `UserRegistrationView.post`, различаемая уже вычисленным `pending_1c_link`.
    # `unknown` зарезервирован за строками, существовавшими до миграции 0019;
    # код, пишущий новое согласие, обязан передать фактический источник.
    SOURCE_NEWSLETTER = "newsletter"
    SOURCE_REGISTRATION = "registration"
    SOURCE_1C_LINK = "1c_link"
    SOURCE_UNKNOWN = "unknown"

    SOURCE_CHOICES = [
        (SOURCE_NEWSLETTER, "Подписка на рассылку"),
        (SOURCE_REGISTRATION, "Регистрация"),
        (SOURCE_1C_LINK, "Регистрация с привязкой к записи 1С"),
        (SOURCE_UNKNOWN, "Неизвестен (запись до внедрения аудита)"),
    ]

    # Псевдоним модульного списка: обращаться к нему удобнее через модель.
    SOURCE_VALUES = USER_CONSENT_SOURCE_VALUES

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="consents",
        verbose_name="Пользователь",
    )
    session_key = models.CharField(
        max_length=40,
        blank=True,
        db_index=True,
        verbose_name="Ключ сессии",
        help_text="Для анонимных пользователей",
    )
    consent_type = models.CharField(
        max_length=30,
        choices=CONSENT_TYPE_CHOICES,
        db_index=True,
        verbose_name="Тип согласия",
    )
    given_at = models.DateTimeField(
        auto_now_add=True,
        db_index=True,
        verbose_name="Дата согласия",
    )
    ip_address = models.GenericIPAddressField(null=True, blank=True, verbose_name="IP адрес")
    user_agent = models.CharField(
        max_length=512,
        blank=True,
        verbose_name="User Agent",
    )
    policy_version = models.CharField(
        max_length=20,
        default="1.0",
        verbose_name="Версия политики",
    )
    # `default` намеренно НЕ задан ни у одного из двух полей ниже: со значением
    # по умолчанию забытый источник или забытая версия тихо записались бы как
    # «неизвестно» — ровно та беда, которую чинит стори 41.9. Одноразовое
    # значение `unknown` живёт только в миграции 0019 (`preserve_default=False`),
    # чтобы сохранить строки, созданные до внедрения аудита.
    source = models.CharField(
        max_length=20,
        choices=SOURCE_CHOICES,
        db_index=True,
        verbose_name="Источник согласия",
        help_text="Где человек дал согласие: подписка, регистрация, привязка к 1С",
    )
    consent_text_version = models.CharField(
        max_length=64,
        db_index=True,
        verbose_name="Версия текста согласия",
        help_text=(
            "Версия формулировки чекбокса из реестра apps/common/consent_texts.json "
            "(вид «метка-хеш»). Отдельна от policy_version: та описывает политику ПДн, "
            "эта — формулировку чекбокса, действовавшую при записи и совпавшую с версией из запроса."
        ),
    )

    class Meta:
        verbose_name = "Согласие пользователя"
        verbose_name_plural = "Согласия пользователей"
        ordering = ["-given_at"]
        constraints = [
            models.CheckConstraint(  # type: ignore[call-arg]  # django-stubs 4.2 не знает condition=
                condition=models.Q(user__isnull=False) | ~models.Q(session_key=""),
                name="userconsent_user_or_session_required",
            ),
            # Код, забывший передать источник или версию, обязан упасть на вставке,
            # а не записать тихий мусор в доказательство согласия (ФЗ-152 ст. 9).
            # Источник проверяется не на «непустоту», а на принадлежность
            # перечислению: `choices` в Django — валидация уровня формы, база
            # без этого ограничения приняла бы любую непустую строку, и опечатка
            # («registartion») легла бы в юридически значимый журнал молча.
            models.CheckConstraint(  # type: ignore[call-arg]  # django-stubs 4.2 не знает condition=
                condition=models.Q(source__in=USER_CONSENT_SOURCE_VALUES),
                name="userconsent_source_valid",
            ),
            models.CheckConstraint(  # type: ignore[call-arg]  # django-stubs 4.2 не знает condition=
                condition=~models.Q(consent_text_version=""),
                name="userconsent_text_version_required",
            ),
        ]

    def __str__(self) -> str:
        if self.user:
            who = self.user.email
        elif self.session_key:
            who = f"аноним ({self.session_key[:8]})"
        else:
            who = "аноним"

        given_at = timezone.localtime(self.given_at)
        return f"{who} — {self.get_consent_type_display()} — {given_at:%d.%m.%Y}"


class News(models.Model):
    """
    Модель новости для системы управления контентом.
    Поддерживает категории, автора, изображение и публикацию.
    """

    title: models.CharField = models.CharField(
        "Заголовок",
        max_length=200,
        db_index=True,
        help_text="Заголовок новости (отображается в списке и заголовке страницы)",
    )
    slug: models.SlugField = models.SlugField(
        "URL-идентификатор",
        max_length=200,
        unique=True,
        db_index=True,
        help_text="Уникальный идентификатор для URL (генерируется из заголовка)",
    )
    excerpt: models.TextField = models.TextField(
        "Краткое описание",
        blank=True,
        help_text="Краткое описание новости для превью (до 200 символов)",
    )
    content: models.TextField = models.TextField(
        "Содержание",
        help_text="Полное содержимое новости (HTML или Markdown)",
    )
    image: models.ImageField = models.ImageField(
        "Изображение",
        upload_to="news/images/%Y/%m/%d/",
        blank=True,
        null=True,
        help_text="Изображение для новости (опционально)",
    )
    author: models.CharField = models.CharField(
        "Автор",
        max_length=100,
        blank=True,
        help_text="Имя автора (опционально)",
    )
    category: models.ForeignKey = models.ForeignKey(
        Category,
        on_delete=models.CASCADE,
        related_name="news",
        verbose_name="Категория",
        help_text="Категория новости (выбор из существующих)",
        null=True,
        blank=True,
        db_index=True,
    )
    is_published: models.BooleanField = models.BooleanField(
        "Опубликовано",
        default=False,
        db_index=True,
        help_text="Флаг публикации новости",
    )
    published_at: models.DateTimeField = models.DateTimeField(
        "Дата публикации",
        null=True,
        blank=True,
        help_text="Дата и время публикации новости",
    )
    created_at: models.DateTimeField = models.DateTimeField(
        "Дата создания",
        auto_now_add=True,
        help_text="Дата и время создания записи",
    )
    updated_at: models.DateTimeField = models.DateTimeField(
        "Дата обновления",
        auto_now_add=True,
        help_text="Дата и время последнего обновления записи",
    )

    class Meta:
        verbose_name = _("Новость")
        verbose_name_plural = _("Новости")
        ordering = ["-published_at"]
        indexes = [
            models.Index(fields=["is_published", "published_at"]),
            models.Index(fields=["category", "published_at"]),
        ]

    def __str__(self) -> str:
        return str(self.title)

    def save(self, *args: Any, **kwargs: Any) -> None:
        # Сайт выводит HTML как есть — очистка закрывает любой путь записи
        # (раздел маркетинга, /admin/). excerpt — запасной content на странице.
        self.content = sanitize_rich_html(self.content)
        self.excerpt = sanitize_rich_html(self.excerpt)
        super().save(*args, **kwargs)

    def get_absolute_url(self) -> str:
        """Возвращает абсолютный URL новости."""
        from django.conf import settings
        from django.urls import reverse

        return reverse("common:news-detail", kwargs={"slug": self.slug})


class BlogPost(models.Model):
    """
    Модель статьи блога для системы управления контентом.
    Поддерживает категории, автора, изображение, публикацию и SEO-оптимизацию.
    """

    title: models.CharField = models.CharField(
        "Заголовок",
        max_length=200,
        db_index=True,
        help_text="Заголовок статьи (отображается в списке и заголовке страницы)",
    )
    slug: models.SlugField = models.SlugField(
        "URL-идентификатор",
        max_length=200,
        unique=True,
        db_index=True,
        help_text="Уникальный идентификатор для URL (генерируется из заголовка)",
    )
    subtitle: models.CharField = models.CharField(
        "Подзаголовок",
        max_length=200,
        blank=True,
        help_text="Подзаголовок статьи (опционально)",
    )
    excerpt: models.TextField = models.TextField(
        "Краткое описание",
        blank=True,
        help_text="Краткое описание статьи для превью (до 200 символов)",
    )
    content: models.TextField = models.TextField(
        "Содержание",
        help_text="Полное содержимое статьи (HTML или Markdown)",
    )
    image: models.ImageField = models.ImageField(
        "Изображение",
        upload_to="blog/images/%Y/%m/%d/",
        blank=True,
        null=True,
        help_text="Изображение для статьи (опционально)",
    )
    author: models.CharField = models.CharField(
        "Автор",
        max_length=100,
        blank=True,
        help_text="Имя автора (опционально)",
    )
    category: models.ForeignKey = models.ForeignKey(
        Category,
        on_delete=models.SET_NULL,
        related_name="blog_posts",
        verbose_name="Категория",
        help_text="Категория статьи (выбор из существующих)",
        null=True,
        blank=True,
        db_index=True,
    )
    is_published: models.BooleanField = models.BooleanField(
        "Опубликовано",
        default=False,
        db_index=True,
        help_text="Флаг публикации статьи",
    )
    published_at: models.DateTimeField = models.DateTimeField(
        "Дата публикации",
        null=True,
        blank=True,
        help_text="Дата и время публикации статьи",
    )
    meta_title: models.CharField = models.CharField(
        "SEO заголовок",
        max_length=200,
        blank=True,
        help_text="SEO заголовок для поисковых систем (опционально)",
    )
    meta_description: models.TextField = models.TextField(
        "SEO описание",
        blank=True,
        help_text="SEO описание для поисковых систем (опционально)",
    )
    created_at: models.DateTimeField = models.DateTimeField(
        "Дата создания",
        auto_now_add=True,
        help_text="Дата и время создания записи",
    )
    updated_at: models.DateTimeField = models.DateTimeField(
        "Дата обновления",
        auto_now=True,
        help_text="Дата и время последнего обновления записи",
    )

    class Meta:
        verbose_name = _("Статья блога")
        verbose_name_plural = _("Статьи блога")
        ordering = ["-published_at"]
        indexes = [
            models.Index(fields=["is_published", "published_at"]),
            models.Index(fields=["category", "published_at"]),
        ]

    def __str__(self) -> str:
        return str(self.title)

    def save(self, *args: Any, **kwargs: Any) -> None:
        # Сайт выводит HTML как есть — очистка закрывает любой путь записи
        # (раздел маркетинга, /admin/). excerpt — запасной content на странице.
        self.content = sanitize_rich_html(self.content)
        self.excerpt = sanitize_rich_html(self.excerpt)
        super().save(*args, **kwargs)

    def get_absolute_url(self) -> str:
        """Возвращает абсолютный URL статьи блога."""
        from django.conf import settings
        from django.urls import reverse

        return reverse("blog-detail", kwargs={"slug": self.slug})


class NewsletterCampaign(models.Model):
    """
    Рассылка одного материала — новости или статьи блога — подписчикам `Newsletter`.

    Ровно один из `news`/`blog_post` задан, на материал — одна кампания: повторный
    запуск досылает в ту же кампанию, а `NewsletterDelivery` не даёт отправить
    статью одному адресу дважды. Удаление материала каскадом стирает кампанию,
    а её строки доставки остаются с `campaign=NULL`: отправленные письма
    продолжают считаться в суточном потолке рассылки.
    """

    news = models.OneToOneField(
        News,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="newsletter_campaign",
        verbose_name="Новость",
    )
    blog_post = models.OneToOneField(
        BlogPost,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name="newsletter_campaign",
        verbose_name="Статья блога",
    )
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="+",
        verbose_name="Запустил",
    )
    created_at = models.DateTimeField("Создана", auto_now_add=True)
    last_run_at = models.DateTimeField("Последний запуск", null=True, blank=True)

    class Meta:
        verbose_name = "Рассылка материала"
        verbose_name_plural = "Рассылки материалов"
        constraints = [
            models.CheckConstraint(
                condition=(
                    Q(news__isnull=False, blog_post__isnull=True) | Q(news__isnull=True, blog_post__isnull=False)
                ),
                name="newslettercampaign_exactly_one_article",
            ),
        ]

    def __str__(self) -> str:
        return f"Рассылка: {self.article}"

    @property
    def article(self) -> News | BlogPost | None:
        return self.news if self.news_id else self.blog_post


class NewsletterDelivery(models.Model):
    """
    Доставка материала одному подписчику: одна строка на пару «кампания + подписка».

    Строки не удаляются вместе с кампанией (материалом) или подпиской —
    `SET_NULL`: строки `sent` за последние сутки — это учёт суточного потолка
    `NEWSLETTER_DAILY_CAP`, и удаление разосланного материала или подписки не
    должно его освобождать (лимит Яндекса считает уже ушедшие письма).
    """

    STATUS_PENDING = "pending"
    STATUS_SENDING = "sending"
    STATUS_SENT = "sent"
    STATUS_SUPPRESSED = "suppressed"
    STATUS_FAILED = "failed"
    # Не ушла за срок досылки `NEWSLETTER_RESEND_DAYS`; повторный запуск возвращает в очередь.
    STATUS_EXPIRED = "expired"
    STATUS_CHOICES = [
        (STATUS_PENDING, "В очереди"),
        (STATUS_SENDING, "Отправляется"),
        (STATUS_SENT, "Отправлено"),
        (STATUS_SUPPRESSED, "Подавлено (подписка неактивна)"),
        (STATUS_FAILED, "Ошибка"),
        (STATUS_EXPIRED, "Отменено (истёк срок досылки)"),
    ]

    campaign = models.ForeignKey(
        NewsletterCampaign,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="deliveries",
        verbose_name="Рассылка",
    )
    newsletter = models.ForeignKey(
        Newsletter,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="deliveries",
        verbose_name="Подписка",
    )
    status = models.CharField(
        "Статус",
        max_length=10,
        choices=STATUS_CHOICES,
        default=STATUS_PENDING,
        db_index=True,
    )
    error = models.TextField("Ошибка", blank=True)
    claimed_at = models.DateTimeField("Взята в отправку", null=True, blank=True)
    sent_at = models.DateTimeField("Отправлено", null=True, blank=True)
    created_at = models.DateTimeField("Создана", auto_now_add=True)

    class Meta:
        verbose_name = "Доставка рассылки"
        verbose_name_plural = "Доставки рассылки"
        constraints = [
            models.UniqueConstraint(
                fields=["campaign", "newsletter"],
                name="newsletterdelivery_one_per_subscription",
            ),
        ]
        indexes = [
            # Суточный потолок: число `sent` за последние 24 часа по всем кампаниям.
            models.Index(fields=["status", "sent_at"], name="common_nld_status_sent_idx"),
        ]

    def __str__(self) -> str:
        return f"{self.campaign_id} → {self.newsletter_id}: {self.status}"


class NewsletterMailboxFailure(models.Model):
    """
    Отказ почтового ящика при отправке рассылки или тестового письма.

    От последней записи отсчитывается пауза: 24 часа автодосылка не шлёт, а
    тестовое письмо не отправляется — каждая попытка продлевала бы блокировку
    Яндекса, общую с письмами о заказах. Журнал, а не поле кампании: у теста
    кампании нет, а пауза — свойство ящика.
    """

    occurred_at = models.DateTimeField("Когда", default=timezone.now)
    error = models.TextField("Ответ сервера", blank=True)

    class Meta:
        verbose_name = "Отказ почтового ящика рассылки"
        verbose_name_plural = "Отказы почтового ящика рассылки"
        indexes = [
            models.Index(fields=["occurred_at"], name="common_nmf_occurred_idx"),
        ]

    def __str__(self) -> str:
        # Часовой пояс сайта — как «ДД.ММ в ЧЧ:ММ» в сообщениях админки.
        return f"{timezone.localtime(self.occurred_at):%d.%m.%Y %H:%M}: {self.error[:60]}"


class NotificationRecipient(TimeStampedModel):
    """
    Получатель email-уведомлений системы.

    Позволяет гибко управлять списком получателей различных типов уведомлений
    через Django Admin без необходимости менять settings.ADMINS.
    """

    email = models.EmailField(
        _("Email"),
        unique=True,
        db_index=True,
        help_text="Email адрес получателя уведомлений",
    )
    name = models.CharField(
        _("Имя"),
        max_length=100,
        blank=True,
        help_text="Имя получателя для персонализации писем",
    )
    is_active = models.BooleanField(
        _("Активен"),
        default=True,
        db_index=True,
        help_text="Флаг активности получателя",
    )

    # Типы уведомлений о заказах
    notify_new_orders = models.BooleanField(
        _("Новые заказы"),
        default=False,
        help_text="Уведомления о новых заказах",
    )
    notify_order_cancelled = models.BooleanField(
        _("Отмена заказов"),
        default=False,
        help_text="Уведомления об отмене заказов",
    )

    # Типы уведомлений о пользователях
    notify_user_verification = models.BooleanField(
        _("Верификация B2B"),
        default=False,
        help_text="Уведомления о новых заявках на верификацию B2B партнёров",
    )
    notify_pending_queue = models.BooleanField(
        _("Alert очереди"),
        default=False,
        help_text="Уведомления о превышении очереди pending верификаций",
    )

    # Типы уведомлений о товарах и отчётах
    notify_low_stock = models.BooleanField(
        _("Малый остаток"),
        default=False,
        help_text="Уведомления о малом остатке товаров",
    )
    notify_daily_summary = models.BooleanField(
        _("Ежедневный отчёт"),
        default=False,
        help_text="Ежедневные сводные отчёты",
    )
    notify_exchange_alerts = models.BooleanField(
        _("Сбои обмена с 1С"),
        default=False,
        help_text="Уведомления о заказах, которые 1С не забирает дольше порога",
    )

    class Meta:
        verbose_name = _("Получатель уведомлений")
        verbose_name_plural = _("Получатели уведомлений")
        ordering = ["email"]
        indexes = [
            models.Index(fields=["is_active", "notify_new_orders"]),
            models.Index(fields=["is_active", "notify_user_verification"]),
        ]

    def __str__(self) -> str:
        if self.name:
            return f"{self.name} <{self.email}>"
        return self.email

    def clean(self):
        """Валидация email адреса."""
        super().clean()
        if self.email:
            self.email = self.email.lower().strip()


class ManagerRoutingRule(TimeStampedModel):
    """
    Правило региона: получатель письма о регистрации B2B-клиента и
    ответственный менеджер клиента (эпик 42).

    Ключ правила — страна регистрации или код субъекта РФ (первые 2 цифры
    ИНН). На код региона и на страну допускается одно активное правило.
    Резервных (``fallback``) активных правил может быть несколько: каждое
    добавляет получателя письма, а ответственного даёт только одно — то, у
    которого задан ``manager``. Правило без ``manager`` работает только для
    писем (на ``manager_email``), клиенты его региона уходят на резерв.
    Редактируется через Django Admin без деплоя.
    """

    MATCH_INN_REGION = "inn_region"
    MATCH_COUNTRY = "country"
    MATCH_FALLBACK = "fallback"
    MATCH_TYPE_CHOICES = [
        (MATCH_INN_REGION, "Код субъекта РФ (по ИНН)"),
        (MATCH_COUNTRY, "Страна"),
        (MATCH_FALLBACK, "Резерв (fallback)"),
    ]

    match_type = models.CharField(
        _("Тип совпадения"),
        max_length=20,
        choices=MATCH_TYPE_CHOICES,
        db_index=True,
        help_text="По коду субъекта РФ (первые 2 цифры ИНН), по стране или резерв",
    )
    match_value = models.CharField(
        _("Значение"),
        max_length=50,
        blank=True,
        help_text=('2-значный код региона ("23"), название страны ("Беларусь") ' 'или "default" для резерва'),
    )
    manager_name = models.CharField(
        _("Имя менеджера"),
        max_length=100,
        blank=True,
        help_text="Имя менеджера для персонализации письма",
    )
    # PROTECT: удаление учётной записи (SQL-обновление при SET_NULL) обошло
    # бы post_save правила и пересчёт клиентов. Сначала менеджера заменяют.
    manager = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="routing_rules",
        limit_choices_to=RESPONSIBLE_MANAGER_CHOICES,
        verbose_name="Менеджер",
        help_text="Учётная запись ответственного менеджера; письма уходят на её email",
    )
    manager_email = models.EmailField(
        _("Email менеджера"),
        blank=True,
        help_text="Адрес, на который уходит уведомление о регистрации. Используется, пока менеджер не выбран",
    )
    federal_district = models.CharField(
        _("Федеральный округ"),
        max_length=30,
        blank=True,
        help_text="Справочно: округ / зона ответственности",
    )
    is_active = models.BooleanField(
        _("Активно"),
        default=True,
        db_index=True,
        help_text="Неактивные правила исключаются из маршрутизации",
    )

    class Meta:
        verbose_name = _("Правило маршрутизации менеджеров")
        verbose_name_plural = _("Правила маршрутизации менеджеров")
        ordering = ["match_type", "match_value", "manager_email"]
        indexes = [
            models.Index(
                fields=["match_type", "match_value", "is_active"],
                name="common_mrr_type_val_act_idx",
            ),
        ]
        # Литералы вместо MATCH_*: атрибуты класса внутри Meta недоступны.
        constraints = [
            models.UniqueConstraint(
                fields=["match_type", "match_value"],
                condition=Q(is_active=True, match_type__in=["inn_region", "country"]),
                name="common_mrr_one_active_per_key",
                violation_error_message=(
                    "Для этого кода региона или страны уже есть активное правило. Выключите его или измените."
                ),
            ),
            models.UniqueConstraint(
                fields=["match_type"],
                condition=Q(is_active=True, match_type="fallback", manager__isnull=False),
                name="common_mrr_one_fallback_manager",
                violation_error_message=(
                    "Ответственного по резервному правилу может давать только одно активное правило с менеджером."
                ),
            ),
        ]

    def __str__(self) -> str:
        # Тот же выбор адреса, что и у письма (region_routing._rule_recipients).
        manager = self.manager if self.manager_id else None
        recipient = manager.email if manager is not None and manager.email else self.manager_email
        return f"{self.get_match_type_display()}:{self.match_value or '—'} → {recipient}"

    def clean_fields(self, exclude=None):
        """
        Резервное правило назначает клиентов только руководителю (стори 42.7).

        Проверка здесь, а не в ``clean()``: ``clean_fields`` знает исключённые
        поля. Строка ``list_editable`` правит только ``manager_email`` и
        ``is_active``, и ошибка поля ``manager`` из ``clean()`` уронила бы её
        ``ValueError`` формы, у которой этого поля нет. Поле, не прошедшее
        проверку формы, тоже исключено — его ошибка уже показана.
        """
        errors: dict[str, Any] = {}
        try:
            super().clean_fields(exclude=exclude)
        except ValidationError as error:
            errors = error.update_error_dict(errors)
        if (
            "manager" not in (exclude or ())
            and "manager" not in errors
            and self.match_type == self.MATCH_FALLBACK
            and self.manager_id is not None
            and not Group.objects.filter(name=SUPERVISORS_GROUP, user=self.manager_id).exists()
        ):
            errors["manager"] = [
                "Резервное правило назначает клиентов руководителю — выберите сотрудника из группы «Руководители»."
            ]
        if errors:
            raise ValidationError(errors)

    def clean(self):
        """Нормализация значений и проверка ключа правила."""
        super().clean()
        if self.manager_email:
            self.manager_email = self.manager_email.lower().strip()
        if self.match_value:
            self.match_value = self.match_value.strip()
        if not self.manager_id and not self.manager_email:
            raise ValidationError("Укажите менеджера или email для писем")
        self._reject_manager_account_email()
        if self.match_type == self.MATCH_INN_REGION and not (len(self.match_value) == 2 and self.match_value.isdigit()):
            raise ValidationError({"match_value": "Код региона — две цифры, например 23"})
        # "Россия" — значение User.COUNTRY_RUSSIA; модель User сюда не
        # импортируется, чтобы common не зависел от users на уровне моделей.
        # Пустую страну массовый пересчёт сопоставил бы клиентам без страны,
        # а поштучное разрешение считает их Россией и ищет правило по ИНН.
        if self.match_type == self.MATCH_COUNTRY and not self.match_value:
            raise ValidationError({"match_value": "Укажите страну"})
        if self.match_type == self.MATCH_COUNTRY and self.match_value == "Россия":
            raise ValidationError({"match_value": "Для России правило задаётся кодом региона"})

    def _reject_manager_account_email(self) -> None:
        """
        Адрес без ``manager`` не должен принадлежать менеджеру с доступом в ``/manager/``.

        Письмо о заявке дало бы ему ссылку в ``/manager/`` (``split_by_manager_section``),
        а клиента автоназначение отдаёт резервному руководителю: по ссылке — 404.
        Руководителя не проверяем: он видит всех клиентов. Неактивное правило писем
        не шлёт — его можно сохранить, чтобы выключить уже записанное.
        """
        if self.manager_id or not self.manager_email or not self.is_active:
            return
        is_manager_account = (
            get_user_model()
            .objects.filter(
                email__iexact=self.manager_email,
                is_active=True,
                is_staff=True,
                is_superuser=False,
                groups__name=MANAGERS_GROUP,
            )
            .exclude(groups__name=SUPERVISORS_GROUP)
            .exists()
        )
        if not is_manager_account:
            return
        if self.match_type == self.MATCH_FALLBACK:
            message = (
                "Это адрес учётной записи менеджера: по ссылке из письма он не откроет клиента, "
                "которого резерв назначает руководителю. Укажите адрес без учётной записи менеджера."
            )
        else:
            message = (
                "Это адрес учётной записи менеджера. Выберите его в поле «Менеджер»: иначе клиенты "
                "региона уйдут резервному руководителю, и ссылка из письма у менеджера не откроется."
            )
        raise ValidationError({"manager_email": message})
