"""
Модели пользователей для платформы OPTISPORT
Включает кастомную User модель с ролевой системой B2B/B2C
"""

from typing import TYPE_CHECKING, Any

from django.contrib.auth.models import AbstractUser, BaseUserManager
from django.core.exceptions import ValidationError
from django.core.validators import RegexValidator
from django.db import models
from django.db.models.functions import Lower

from apps.users.phone import ANY_PHONE_MESSAGE, ANY_PHONE_PATTERN
from apps.users.staff_roles import RESPONSIBLE_MANAGER_CHOICES

if TYPE_CHECKING:
    pass  # Используется для type hints


def matches_q(condition: models.Q, obj: Any) -> bool:
    """
    Проверяет Q-предикат на объекте в памяти, без запроса в БД.

    Нужен, чтобы условие имело ровно один источник истины: тот же Q уходит и в
    `filter()`, и в property модели. Две независимые формулировки (SQL и Python)
    неизбежно разъезжаются, а расхождение здесь означает, что показанный
    менеджеру кандидат не пройдёт проверку под блокировкой.

    Поддерживаются только лукапы и коннекторы, реально используемые
    предикатами этого модуля. Всё незнакомое — исключение, а не «молча False»:
    тихая ошибка вернула бы неверный ответ вместо падения, то есть ровно то
    расхождение, ради предотвращения которого функция и написана.
    """
    results: list[bool] = []

    for child in condition.children:
        if isinstance(child, models.Q):
            results.append(matches_q(child, obj))
            continue
        if not (isinstance(child, tuple) and len(child) == 2):
            # Q можно комбинировать с выражениями (Exists и т. п.) — они
            # вычислимы только в SQL, и молча их пропустить нельзя.
            raise ValueError(f"matches_q не поддерживает условие '{child!r}': вычислимо только в БД")

        lookup, expected = child
        field_name, _, operation = lookup.partition("__")
        value = getattr(obj, field_name)

        if operation in ("", "exact"):
            results.append(value == expected)
        elif operation == "isnull":
            results.append((value is None) is bool(expected))
        elif operation == "startswith":
            results.append(bool(value) and str(value).startswith(expected))
        elif operation == "in":
            results.append(value in expected)
        else:
            raise ValueError(f"matches_q не поддерживает лукап '{operation}' (условие '{lookup}')")

    if condition.connector == models.Q.AND:
        matched = all(results)
    elif condition.connector == models.Q.OR:
        matched = any(results)
    else:
        # Q.XOR (Django 4.1+) и любой будущий коннектор: трактовать его как AND
        # означало бы вернуть не то множество, что вернёт SQL.
        raise ValueError(f"matches_q не поддерживает коннектор '{condition.connector}'")

    return not matched if condition.negated else matched


def normalize_account_email(email: str | None) -> str | None:
    """
    Единственная нормализация email аккаунта: без пробелов по краям, в нижнем регистре.

    Пустая строка и None дают None: колонка уникальна, и пустые адреса
    хранятся как NULL. Ей пользуются модель (`save`, менеджер), вход (API,
    Django-админка и Basic-auth обмена 1С — через `get_by_natural_key`),
    сброс пароля, регистрация и импорт 1С. Уникальность без учёта регистра
    держит constraint `users_email_lower_uniq`.
    """
    if email is None:
        return None
    normalized = str(email).strip().lower()
    return normalized or None


class UserManager(BaseUserManager["User"]):
    """
    Кастомный менеджер для модели User с email аутентификацией
    """

    @classmethod
    def normalize_email(cls, email: str | None) -> str | None:  # type: ignore[override]
        """Полная нормализация вместо базовой (та приводит к нижнему регистру только домен)."""
        return normalize_account_email(email)

    def get_by_natural_key(self, username: str | None) -> "User":
        """Поиск для входа (ModelBackend, Basic-auth 1С) — по нормализованному email."""
        email = normalize_account_email(username)
        if email is None:
            # get(email=None) — это IS NULL: записей 1С без email много, и
            # MultipleObjectsReturned ModelBackend не ловит (500 вместо 401).
            raise self.model.DoesNotExist
        return self.get(**{self.model.USERNAME_FIELD: email})

    @staticmethod
    def unlinked_1c_record_q() -> models.Q:
        """
        Единственный источник истины для критерия «непривязанная запись 1С».

        Через него выражаются и queryset-фильтр (`unlinked_1c_records`), и
        property модели (`User.is_unlinked_1c_record`).

        Признак «войти нельзя» проверяется двумя способами: импорт оставляет
        пустую строку, а `create_user(password=None)` записывает `"!<случайное>"`.
        Django считает пустой пароль usable (`is_password_usable("")` → True),
        поэтому одного `has_usable_password()` недостаточно. `password__isnull`
        в БД недостижим (колонка NOT NULL) и оставлен ради несохранённых
        экземпляров, где `password` может быть None.
        """
        return (
            models.Q(created_in_1c=True)
            & models.Q(role=User.ROLE_UNREGISTERED)
            & models.Q(verification_status="unverified")
            & (models.Q(password="") | models.Q(password__isnull=True) | models.Q(password__startswith="!"))
        )

    def unlinked_1c_records(self) -> "models.QuerySet[User]":
        """
        Контрагенты, импортированные из 1С и не заведённые на портале.

        Только такие записи могут быть источником привязки: живой аккаунт
        источником быть не может.
        """
        return self.get_queryset().filter(self.unlinked_1c_record_q())

    def create_user(self, email: str, password: str | None = None, **extra_fields: Any) -> "User":
        """Создание обычного пользователя"""
        email = self.normalize_email(email)
        if not email:
            raise ValueError("Email обязателен для создания пользователя")

        user = self.model(email=email, **extra_fields)
        user.set_password(password)
        user.save(using=self._db)
        return user

    def create_superuser(self, email: str, password: str | None = None, **extra_fields: Any) -> "User":
        """Создание суперпользователя"""
        extra_fields.setdefault("is_staff", True)
        extra_fields.setdefault("is_superuser", True)
        extra_fields.setdefault("role", "admin")

        if extra_fields.get("is_staff") is not True:
            raise ValueError("Суперпользователь должен иметь is_staff=True.")
        if extra_fields.get("is_superuser") is not True:
            raise ValueError("Суперпользователь должен иметь is_superuser=True.")

        return self.create_user(email, password, **extra_fields)


class User(AbstractUser):
    """
    Кастомная модель пользователя с email аутентификацией
    Поддерживает роли для B2B и B2C пользователей
    """

    if TYPE_CHECKING:
        # Type hints для автогенерируемых Django методов
        def get_role_display(self) -> str:
            """Отображение названия роли пользователя"""
            role_map = {
                "retail": "Розничный покупатель",
                "wholesale_level1": "Оптовик уровень 1",
                "wholesale_level2": "Оптовик уровень 2",
                "wholesale_level3": "Оптовик уровень 3",
                "wholesale_level4": "Оптовик уровень 4",
                "trainer": "Тренер/Фитнес-клуб",
                "federation_rep": "Представитель федерации",
                "vip": "VIP",
                "special_price": "Спец цена",
                "dealer": "Дилер",
                "admin": "Администратор",
                "unregistered": "Не зарегистрирован на портале",
            }
            return role_map.get(self.role, self.role)

    # Роли пользователей согласно архитектурной документации
    ROLE_CHOICES = [
        ("retail", "Розничный покупатель"),
        ("wholesale_level1", "Оптовик уровень 1"),
        ("wholesale_level2", "Оптовик уровень 2"),
        ("wholesale_level3", "Оптовик уровень 3"),
        ("wholesale_level4", "Оптовик уровень 4"),
        ("trainer", "Тренер/Фитнес-клуб"),
        ("federation_rep", "Представитель федерации"),
        # Роли с собственной ценой из 1С (виды цен «VIP цены», «СПЕЦЦЕНА» и
        # «Дилерская цена»). Саморегистрации нет: роль назначает менеджер или 1С
        # по виду цен соглашения контрагента.
        ("vip", "VIP"),
        ("special_price", "Спец цена"),
        ("dealer", "Дилер"),
        ("admin", "Администратор"),
        # Контрагент, импортированный из 1С и ещё не зарегистрированный на
        # портале. Не B2B-роль: цены розничные, B2B-функции недоступны.
        # Реальную роль назначает менеджер при верификации заявки.
        ("unregistered", "Не зарегистрирован на портале"),
    ]

    # Роль контрагентов 1С без портального аккаунта. По ней регистрация
    # отличает импортированную запись (она не блокирует заявку по ИНН) от
    # аккаунта живого пользователя — см. is_unlinked_1c_record.
    ROLE_UNREGISTERED = "unregistered"

    # Роли, дающие B2B-уровень цен и B2B-функции. Единственный источник истины:
    # через эту константу выражаются is_b2b_user и admin-действия, чтобы список
    # не расходился по копиям. `admin` собственной цены не имеет и B2B-ролью
    # не является; `unregistered` — запись 1С без портального аккаунта.
    B2B_ROLES = (
        "wholesale_level1",
        "wholesale_level2",
        "wholesale_level3",
        "wholesale_level4",
        "trainer",
        "federation_rep",
        "vip",
        "special_price",
        "dealer",
    )

    # Убираем username, используем email для авторизации
    username = None  # type: ignore[assignment]
    email: models.EmailField = models.EmailField("Email адрес", unique=True, blank=True, null=True)

    # Дополнительные поля
    role = models.CharField(
        "Роль пользователя",
        max_length=20,
        choices=ROLE_CHOICES,
        default="retail",
    )

    phone_regex = RegexValidator(
        regex=ANY_PHONE_PATTERN,
        message=ANY_PHONE_MESSAGE,
    )
    phone = models.CharField(
        "Номер телефона",
        validators=[phone_regex],
        max_length=255,  # Увеличено для поддержки нескольких телефонов из 1С
        blank=True,
    )
    customer_code_regex = RegexValidator(
        regex=r"^\d{5}$",
        message="Код клиента должен содержать ровно 5 цифр",
    )
    customer_code = models.CharField(
        "Код клиента",
        max_length=5,
        unique=True,
        null=True,
        blank=True,
        validators=[customer_code_regex],
    )

    # B2B поля
    company_name = models.CharField(
        "Название компании",
        max_length=200,
        blank=True,
        help_text="Для B2B пользователей",
    )

    tax_id = models.CharField("ИНН", max_length=12, blank=True, help_text="ИНН для B2B пользователей")

    # Страна регистрации B2B-клиента — используется для маршрутизации заявки
    # на регионального менеджера (см. apps.users.services.region_routing).
    COUNTRY_RUSSIA = "Россия"
    COUNTRY_CHOICES = [
        (COUNTRY_RUSSIA, "Россия"),
        ("Беларусь", "Беларусь"),
        ("Казахстан", "Казахстан"),
    ]
    country = models.CharField(
        "Страна",
        max_length=20,
        choices=COUNTRY_CHOICES,
        default=COUNTRY_RUSSIA,
        help_text="Страна регистрации B2B-клиента (для маршрутизации на специалиста)",
    )

    # Статус верификации для B2B
    is_verified = models.BooleanField(
        "Верифицирован",
        default=False,
        help_text="B2B пользователи требуют верификации администратором",
    )

    created_at = models.DateTimeField("Дата создания", auto_now_add=True)
    updated_at = models.DateTimeField("Дата обновления", auto_now=True)

    # 1C Integration fields
    SYNC_STATUS_CHOICES = [
        ("pending", "Ожидает синхронизации"),
        ("synced", "Синхронизирован"),
        ("error", "Ошибка синхронизации"),
        ("conflict", "Конфликт данных"),
    ]

    VERIFICATION_STATUS_CHOICES = [
        ("unverified", "Не верифицирован"),
        ("verified", "Верифицирован"),
        ("pending", "Ожидает верификации"),
    ]

    onec_id = models.CharField(
        "ID в 1С",
        max_length=100,
        blank=True,
        null=True,
        unique=True,
        help_text="Уникальный идентификатор клиента в 1С",
    )
    onec_guid = models.UUIDField(
        "GUID в 1С",
        blank=True,
        null=True,
        unique=True,
        help_text="Уникальный GUID клиента в 1С",
    )
    onec_price_type_id = models.CharField(
        "GUID вида цен в 1С",
        max_length=100,
        blank=True,
        default="",
        help_text=(
            "Вид цен из соглашения об условиях продаж (реквизит ТипЦенId выгрузки "
            "контрагентов). Заполняется импортом 1С; роль портала по нему выдаётся "
            "отдельно. Пустое значение означает «соглашения нет» либо «GUID неоднозначен»."
        ),
    )
    sync_status = models.CharField(
        "Статус синхронизации",
        max_length=20,
        choices=SYNC_STATUS_CHOICES,
        default="pending",
        help_text="Статус синхронизации с 1С",
    )
    created_in_1c = models.BooleanField(
        "Создан в 1С",
        default=False,
        help_text="Указывает, что пользователь был создан в 1С",
    )
    needs_1c_export = models.BooleanField(
        "Требует экспорта в 1С",
        default=False,
        help_text="Требует экспорта данных в 1С",
    )
    last_sync_at = models.DateTimeField(
        "Последняя синхронизация",
        null=True,
        blank=True,
        help_text="Дата и время последней синхронизации с 1С",
    )
    last_sync_from_1c = models.DateTimeField(
        "Последняя синхронизация из 1С",
        null=True,
        blank=True,
        help_text="Дата и время последнего импорта данных из 1С",
    )
    sync_error_message = models.TextField(
        "Ошибка синхронизации",
        blank=True,
        help_text="Сообщение об ошибке при синхронизации с 1С",
    )
    verification_status = models.CharField(
        "Статус верификации",
        max_length=20,
        choices=VERIFICATION_STATUS_CHOICES,
        default="unverified",
        help_text="Статус верификации клиента из 1С",
    )
    # PROTECT: клиентов удаляемого менеджера сначала передают другому, иначе
    # они остались бы без ответственного вместо менеджера резерва.
    responsible_manager = models.ForeignKey(
        "self",
        on_delete=models.PROTECT,
        null=True,
        blank=True,
        related_name="managed_clients",
        limit_choices_to=RESPONSIBLE_MANAGER_CHOICES,
        verbose_name="Ответственный менеджер",
    )
    # Помощник менеджера (GH-462): видит клиентов менеджера в /manager/ и получает
    # письма о новых заказах и заявках вместе с ним. Годность помощника проверяется
    # при чтении (`assistant_candidate_q`), а не ограничением поля: связка,
    # оставшаяся после правки вне админки, не даёт ни видимости, ни писем.
    assistant = models.ForeignKey(
        "self",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="assisted_managers",
        verbose_name="Помощник",
    )
    responsible_manager_manual = models.BooleanField(
        "Назначен вручную",
        default=False,
        help_text="Ручное назначение не перезаписывают правила регионов, смена ИНН и импорт 1С",
    )

    USERNAME_FIELD = "email"
    REQUIRED_FIELDS = ["first_name", "last_name"]

    objects: UserManager = UserManager()  # type: ignore[misc,assignment]

    class Meta:
        verbose_name = "Пользователь"
        verbose_name_plural = "Пользователи"
        db_table = "users"
        indexes = [
            # Поиск кандидатов 1С по ИНН идёт при каждом рендере changelist
            # пользователей и каждой B2B-регистрации. Индекс обычный, не
            # unique: на один ИНН приходится до 74 контрагентов (филиалы,
            # точки, договоры) — уникальность здесь наложить нельзя.
            models.Index(fields=["tax_id"], name="users_tax_id_idx"),
        ]
        constraints = [
            # Email уникален без учёта регистра. save() и так пишет адрес в
            # нижнем регистре; constraint ловит запись в обход save()
            # (bulk_create, update(), сырой SQL). Сообщение показывает форма
            # Django-админки при дубле другого регистра.
            models.UniqueConstraint(
                Lower("email"),
                name="users_email_lower_uniq",
                violation_error_message="Пользователь с таким email уже существует.",
            ),
        ]

    def __str__(self) -> str:
        return f"{self.email or ''} ({self.get_role_display()})"

    def save(self, *args: Any, **kwargs: Any) -> None:
        # Нормализация только в памяти: при update_fields без email значение в
        # БД не меняется, а после миграции 0029 оно там уже нормализовано.
        self.email = normalize_account_email(self.email)
        self.customer_code = self.customer_code or None
        previous = None
        if self.pk is not None:
            previous = (
                type(self)
                .objects.filter(pk=self.pk)
                .only("customer_code", "tax_id", "country", "responsible_manager", "responsible_manager_manual")
                .first()
            )
            if (
                previous
                and previous.customer_code
                and previous.customer_code != self.customer_code
                and self.orders.exists()
            ):
                raise ValidationError({"customer_code": "Нельзя менять customer_code после создания заказа."})

        # Автоназначение ответственного менеджера по правилу региона — здесь, а
        # не в pre_save: сигнал не может дописать update_fields, а привязка к 1С
        # (link_1c_customer) сохраняет новый ИНН именно через update_fields.
        # previous is None — новая запись (или pk задан, а строки ещё нет).
        update_fields = kwargs.get("update_fields")
        saved_fields = None if update_fields is None else set(update_fields)
        region_changed = (saved_fields is None or bool({"tax_id", "country"} & saved_fields)) and (
            previous is None or previous.tax_id != self.tax_id or previous.country != self.country
        )
        # Снятый флаг «Назначен вручную» возвращает назначение по правилу. Если
        # в той же правке выбран другой менеджер, выбор сохраняется — даже при
        # смене ИНН или страны.
        manual_released = (
            previous is not None
            and (saved_fields is None or "responsible_manager_manual" in saved_fields)
            and previous.responsible_manager_manual
            and not self.responsible_manager_manual
        )
        manager_chosen = (
            manual_released and previous is not None and previous.responsible_manager_id != self.responsible_manager_id
        )
        if (region_changed or manual_released) and not manager_chosen:
            from apps.users.services.responsible_manager import assign_responsible_manager

            if assign_responsible_manager(self) and update_fields is not None:
                kwargs["update_fields"] = {*update_fields, "responsible_manager"}
        super().save(*args, **kwargs)

    @property
    def full_name(self) -> str:
        """Полное имя пользователя"""
        return f"{self.first_name} {self.last_name}".strip()

    @property
    def is_b2b_user(self) -> bool:
        """Является ли пользователь B2B клиентом"""
        return self.role in self.B2B_ROLES

    @property
    def is_unlinked_1c_record(self) -> bool:
        """
        Контрагент, импортированный из 1С и не заведённый на портале.

        Такие записи не блокируют регистрацию по ИНН: одно юрлицо ведётся в 1С
        как несколько контрагентов, и отказ закрыл бы вход всей компании.

        Условия не дублируются здесь, а берутся из queryset-предиката
        `UserManager.unlinked_1c_record_q()`: показанный менеджеру кандидат
        обязан проходить ту же проверку под блокировкой.
        """
        return matches_q(UserManager.unlinked_1c_record_q(), self)

    @property
    def is_wholesale_user(self) -> bool:
        """Является ли пользователь оптовым покупателем"""
        wholesale_roles = [
            "wholesale_level1",
            "wholesale_level2",
            "wholesale_level3",
            "wholesale_level4",
        ]
        return self.role in wholesale_roles

    @property
    def wholesale_level(self) -> int | None:
        """Возвращает уровень оптового покупателя (1, 2, 3) или None"""
        if self.role.startswith("wholesale_level"):
            # Извлекаем число из 'wholesale_level1', 'wholesale_level2', etc.
            level_part = self.role.replace("wholesale_level", "")
            return int(level_part) if level_part.isdigit() else None
        return None


class Company(models.Model):
    """
    Модель компании для B2B пользователей
    """

    user = models.OneToOneField(
        User,
        on_delete=models.CASCADE,
        related_name="company",
        verbose_name="Пользователь",
    )

    legal_name = models.CharField("Юридическое название", max_length=255, blank=True)
    tax_id = models.CharField("ИНН", max_length=12, blank=True)
    kpp = models.CharField("КПП", max_length=9, blank=True)
    legal_address = models.TextField("Юридический адрес", blank=True)

    # Банковские реквизиты
    bank_name = models.CharField("Название банка", max_length=200, blank=True)
    bank_bik = models.CharField("БИК банка", max_length=9, blank=True)
    account_number = models.CharField("Расчетный счет", max_length=20, blank=True)

    created_at = models.DateTimeField("Дата создания", auto_now_add=True)
    updated_at = models.DateTimeField("Дата обновления", auto_now=True)

    class Meta:
        verbose_name = "Компания"
        verbose_name_plural = "Компании"
        db_table = "companies"

    def __str__(self) -> str:
        return f"{self.legal_name} (ИНН: {self.tax_id})"


class Address(models.Model):
    """
    Модель адресов для пользователей
    """

    ADDRESS_TYPES = [
        ("shipping", "Адрес доставки"),
        ("legal", "Юридический адрес"),
    ]

    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name="addresses",
        verbose_name="Пользователь",
    )

    address_type = models.CharField("Тип адреса", max_length=10, choices=ADDRESS_TYPES, default="shipping")

    full_name = models.CharField("Полное имя получателя", max_length=100)
    phone = models.CharField("Телефон", max_length=12)
    city = models.CharField("Город", max_length=100)
    street = models.CharField("Улица", max_length=200)
    building = models.CharField("Дом", max_length=10)
    building_section = models.CharField("Корпус/строение", max_length=20, blank=True)
    apartment = models.CharField("Квартира/офис", max_length=10, blank=True)
    postal_code = models.CharField("Почтовый индекс", max_length=6)

    is_default = models.BooleanField("Адрес по умолчанию", default=False)

    created_at = models.DateTimeField("Дата создания", auto_now_add=True)
    updated_at = models.DateTimeField("Дата обновления", auto_now=True)

    class Meta:
        verbose_name = "Адрес"
        verbose_name_plural = "Адреса"
        db_table = "addresses"
        # Убираем неправильное unique_together ограничение

    def save(self, *args: Any, **kwargs: Any) -> None:
        """
        Переопределяем save для корректной логики is_default.
        Если этот адрес устанавливается как основной, снимаем флаг
        со всех других адресов того же типа для этого пользователя.
        """
        # Обрабатываем логику is_default перед сохранением
        if self.is_default and hasattr(self, "user") and self.user:
            # Сбросить флаг is_default у всех других адресов
            # этого же типа для этого пользователя
            Address.objects.filter(user=self.user, address_type=self.address_type).exclude(pk=self.pk).update(
                is_default=False
            )

        # Сохраняем объект
        super().save(*args, **kwargs)

    def __str__(self) -> str:
        return f"{self.full_name} - {self.city}, {self.street} {self.building}"

    @property
    def full_address(self) -> str:
        """Полный адрес строкой"""
        parts = [self.postal_code, self.city, self.street, self.building]
        if self.building_section:
            parts.append(f"корп. {self.building_section}")
        if self.apartment:
            parts.append(f"кв. {self.apartment}")
        return ", ".join(parts)


class Favorite(models.Model):
    """
    Модель избранных товаров пользователей
    """

    user = models.ForeignKey(
        User,
        on_delete=models.CASCADE,
        related_name="favorites",
        verbose_name="Пользователь",
    )

    product = models.ForeignKey(
        "products.Product",
        on_delete=models.CASCADE,
        related_name="favorited_by",
        verbose_name="Товар",
    )

    created_at = models.DateTimeField("Дата добавления", auto_now_add=True)

    class Meta:
        verbose_name = "Избранное"
        verbose_name_plural = "Избранные товары"
        db_table = "favorites"
        unique_together = ("user", "product")
        ordering = ["-created_at"]

    def __str__(self) -> str:
        return f"{self.user.email or ''} - {self.product.name}"
