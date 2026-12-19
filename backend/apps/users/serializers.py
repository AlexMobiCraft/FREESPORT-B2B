"""
Serializers для API управления пользователями
"""

import logging
import re
from decimal import Decimal
from functools import partial
from typing import Any, cast

from django.conf import settings
from django.contrib.auth import authenticate
from django.contrib.auth.password_validation import validate_password
from django.core import signing
from django.db import IntegrityError, transaction
from django.db.models import Q
from drf_spectacular.extensions import OpenApiSerializerExtension
from rest_framework import serializers

from apps.common.consent_texts import MAX_VERSION_LENGTH, is_current_consent_text_version
from apps.common.models import AuditLog, UserConsent
from apps.common.serializers import CONSENT_TEXT_OUTDATED, consent_text_outdated_error
from apps.orders.models import Order
from apps.products.pricing_policy import ASSIGNED_PRICE_ROLES
from apps.products.utils.images import product_main_image_url

from .models import Address, Company, Favorite, User, matches_q, normalize_account_email
from .phone import ANY_PHONE_PATTERN, get_phone_format, is_known_phone_country, is_valid_phone_for_country
from .services.identity_resolution import CustomerIdentityResolver
from .tasks import (
    send_admin_verification_email,
    send_manager_region_email,
    send_portal_link_confirmation_email,
    send_user_pending_email,
)

logger = logging.getLogger(__name__)

PORTAL_LINK_CONFIRM_SALT = "portal-link-confirm"

PDP_CONSENT_REQUIRED_MESSAGE = "Необходимо согласие на обработку персональных данных."
EMAIL_ALREADY_REGISTERED_MESSAGE = "Пользователь с таким email уже существует."
# Код действия AuditLog: регистрация сняла email с непривязанной записи 1С.
RELEASE_1C_RECORD_EMAIL_ACTION = "release_1c_record_email"
PHONE_REQUIRED_MESSAGE = "Укажите номер телефона."
FIRST_NAME_REQUIRED_MESSAGE = "Имя обязательно."
LAST_NAME_REQUIRED_MESSAGE = "Фамилия обязательна."

INVALID_SELF_SERVICE_ROLE_MESSAGE = "Недопустимая роль для регистрации."

# B2B-роли с собственной ценой из 1С: назначает менеджер или 1С, не заявитель.
ASSIGNED_ROLES = ASSIGNED_PRICE_ROLES


def releasable_email_owner_q() -> Q:
    """
    Владелец email, с которого регистрация вправе снять адрес.

    Это `unlinked_1c_record_q()` плюс запрет на флаги сотрудника: `is_staff`
    и `is_superuser` в общий предикат не входят, но запись с любым из них —
    уже не просто контрагент 1С, и регистрация её не трогает (прежний 400).
    Правило действует только в регистрации: сброс пароля, импорт и привязка
    по-прежнему опираются на общий предикат. Один Q для `validate()`, проверки
    под блокировкой и разбора IntegrityError — своих наборов условий нет.
    """
    return User.objects.unlinked_1c_record_q() & Q(is_staff=False, is_superuser=False)


def get_self_service_roles() -> frozenset[str]:
    """
    Роли, которые заявитель вправе выбрать себе сам при регистрации.

    Это именно белый список, а не запрет отдельных ролей: `admin` дал бы метку
    администратора в интерфейсе, `unregistered` ставит только импорт 1С, и такой
    аккаунт не попал бы в admin-действие верификации (оно фильтрует B2B-роли).

    Базой служит `User.B2B_ROLES` — тот же источник истины, что у `is_b2b_user`
    и admin-действий, иначе списки разошлись бы при добавлении новой роли.
    Роли с ценой из 1С (`vip`, `special_price`, `dealer`) из него вычитаются: их назначает менеджер или 1С по
    виду цен соглашения, самовыбор дал бы клиенту чужой уровень цен.
    Розница добавляется флагом `REGISTRATION_ALLOW_RETAIL`: сейчас она выключена
    (портал — B2B-площадка), но отключение временное, поэтому включение не должно
    требовать релиза. Единый источник для choices поля `role`, серверной проверки
    и ответа GET /api/v1/users/roles/.
    """
    roles = set(User.B2B_ROLES) - ASSIGNED_ROLES

    if getattr(settings, "REGISTRATION_ALLOW_RETAIL", False):
        roles.add("retail")

    return frozenset(roles)


class UserRegistrationSerializer(serializers.ModelSerializer):
    """
    Serializer для регистрации новых пользователей
    """

    # Первая вставка и один повтор после конфликта с записью 1С, созданной
    # параллельным импортом (см. `_insert_account`).
    ACCOUNT_INSERT_ATTEMPTS = 2

    password = serializers.CharField(
        write_only=True,
        validators=[validate_password],
        style={"input_type": "password"},
    )
    password_confirm = serializers.CharField(write_only=True, style={"input_type": "password"})
    # Роль объявлена явно, чтобы схема API перечисляла ровно то, что принимает
    # сервер: модельное поле дало бы все значения ROLE_CHOICES, включая admin и
    # unregistered. Список подставляется в __init__ — он зависит от настройки.
    role = serializers.ChoiceField(
        choices=[],
        required=True,
        error_messages={"invalid_choice": INVALID_SELF_SERVICE_ROLE_MESSAGE},
    )
    pdp_consent = serializers.BooleanField(
        write_only=True,
        required=True,
        error_messages={
            "required": PDP_CONSENT_REQUIRED_MESSAGE,
            "invalid": PDP_CONSENT_REQUIRED_MESSAGE,
            "null": PDP_CONSENT_REQUIRED_MESSAGE,
        },
    )
    marketing_consent = serializers.BooleanField(write_only=True, required=False, default=False)
    # Версии формулировок, которые показывает официальная форма (стори 41.9).
    # Приходят из константы фронта, собранной в тот же бандл, что и сами тексты:
    # вкладка, открытая до правки формулировки, пришлёт прежнюю версию и будет
    # отклонена. Факт показа текста человеку сервер отсюда не выводит.
    pdp_consent_text_version = serializers.CharField(
        write_only=True,
        required=True,
        max_length=MAX_VERSION_LENGTH,
        error_messages={
            "required": CONSENT_TEXT_OUTDATED,
            "blank": CONSENT_TEXT_OUTDATED,
            "null": CONSENT_TEXT_OUTDATED,
            # Массив, объект или boolean — тот же отказ, что и прочие ошибки поля версии.
            "invalid": CONSENT_TEXT_OUTDATED,
            "max_length": CONSENT_TEXT_OUTDATED,
        },
    )
    # Маркетинговый чекбокс необязателен, поэтому версия требуется только когда
    # согласие действительно дано, — иначе форма без галочки была бы обязана
    # присылать версию текста, по которому ничего не записывается.
    marketing_consent_text_version = serializers.CharField(
        write_only=True,
        required=False,
        # Пустая строка допустима: форма без отмеченного маркетингового чекбокса
        # шлёт версию, но проверяться она будет только вместе с согласием.
        allow_blank=True,
        default="",
        max_length=MAX_VERSION_LENGTH,
        error_messages={
            "null": CONSENT_TEXT_OUTDATED,
            "invalid": CONSENT_TEXT_OUTDATED,
            "max_length": CONSENT_TEXT_OUTDATED,
        },
    )

    class Meta:
        model = User
        fields = [
            "email",
            "password",
            "password_confirm",
            "first_name",
            "last_name",
            "phone",
            "role",
            "company_name",
            "tax_id",
            "country",
            "pdp_consent",
            "marketing_consent",
            "pdp_consent_text_version",
            "marketing_consent_text_version",
        ]
        extra_kwargs = {
            # Уникальность email проверяется вручную в validate(): порядок
            # проверок важен, сообщение об уже занятом адресе должно быть
            # единым для портальных аккаунтов и импортированных записей 1С.
            # Автогенерируемый UniqueValidator сработал бы раньше validate().
            "email": {"required": True, "validators": []},
            # Имя и фамилия обязательны и непусты: менеджер получает заявку с
            # ФИО. Модель оставляет их blank=True ради записей из 1С (у юрлиц
            # фамилии нет), поэтому требование живёт только в регистрации.
            # Строку из пробелов trim_whitespace превращает в "", дальше —
            # ошибка blank.
            "first_name": {
                "required": True,
                "allow_blank": False,
                "error_messages": {
                    "required": FIRST_NAME_REQUIRED_MESSAGE,
                    "blank": FIRST_NAME_REQUIRED_MESSAGE,
                    "null": FIRST_NAME_REQUIRED_MESSAGE,
                },
            },
            "last_name": {
                "required": True,
                "allow_blank": False,
                "error_messages": {
                    "required": LAST_NAME_REQUIRED_MESSAGE,
                    "blank": LAST_NAME_REQUIRED_MESSAGE,
                    "null": LAST_NAME_REQUIRED_MESSAGE,
                },
            },
            # Модельный валидатор допускает номера всех стран разом, а при
            # регистрации формат зависит от выбранной страны — его проверяет
            # validate_phone(), поэтому автогенерируемые валидаторы снимаем.
            "phone": {
                "required": True,
                "allow_blank": False,
                "validators": [],
                "error_messages": {
                    "required": PHONE_REQUIRED_MESSAGE,
                    "blank": PHONE_REQUIRED_MESSAGE,
                    "null": PHONE_REQUIRED_MESSAGE,
                },
            },
        }

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        # Список читается на каждое создание сериализатора, а не на импорт
        # модуля: иначе смена REGISTRATION_ALLOW_RETAIL (в том числе через
        # override_settings в тестах) не дошла бы до поля.
        # Пары (значение, подпись) из ROLE_CHOICES: плоский список ролей дал бы
        # в схеме подписи вида «trainer - trainer» вместо человекочитаемых.
        allowed = get_self_service_roles()
        self.fields["role"].choices = [  # type: ignore[attr-defined]
            choice for choice in User.ROLE_CHOICES if choice[0] in allowed
        ]

    def validate_role(self, value: str) -> str:
        """
        Разрешает при регистрации только клиентские роли.

        Дублирует проверку `ChoiceField` намеренно: поле отсекает значение по
        списку, зафиксированному при создании сериализатора, а этот метод
        сверяется с актуальным. Роль обязательна (`required=True`) — у модели
        есть default="retail", и без этого запрос без поля создал бы розничный
        аккаунт в обход запрета.
        """
        if value not in get_self_service_roles():
            raise serializers.ValidationError(INVALID_SELF_SERVICE_ROLE_MESSAGE)
        return value

    def validate_phone(self, value: str) -> str:
        """
        Номер должен соответствовать формату страны из этого же запроса.

        Страна читается из исходных данных, а не из `validated_data`: на уровне
        поля разобранных соседей не видно, а проверка в `validate()` пропадала бы
        при любой field-level ошибке другого поля. Страна не передана — формат
        России (как `default` модели). Страна передана, но некорректна (null,
        пустая, список, незнакомое значение) — формат не проверяем: её отклонит
        собственное поле, а вторая ошибка по телефону только запутала бы.
        """
        country = self.initial_data.get("country", User.COUNTRY_RUSSIA)
        if not is_known_phone_country(country):
            return value
        if not is_valid_phone_for_country(value, country):
            sample = get_phone_format(country).sample
            raise serializers.ValidationError(f"Номер телефона должен быть в формате: '{sample}'")
        return value

    def validate_tax_id(self, value: str) -> str:
        """
        Нормализация ИНН: остаются только ASCII-цифры.

        Разделители и пробелы (частый случай при копировании из счёта или 1С)
        убираются здесь, поэтому в поиске кандидатов и в БД оказывается
        значение, которое найдётся точным сравнением.
        Длина проверяется в validate(), т.к. зависит от страны регистрации.
        """
        if not value:
            return value

        return re.sub(r"[^0-9]", "", value)

    def validate_pdp_consent(self, value: bool) -> bool:
        """Согласие на обработку ПДн — только исходный JSON `true`.

        `BooleanField` превращает `"true"`, `"on"`, `1` в `True`, а 152-ФЗ требует
        явного согласия. Проверка на уровне поля, как у подписки
        (`SubscribeSerializer.validate_pdp_consent`): в `validate()` её скрыла бы
        любая field-level ошибка соседнего поля.
        """
        if self.initial_data.get("pdp_consent") is not True:
            raise serializers.ValidationError(PDP_CONSENT_REQUIRED_MESSAGE)
        return value

    def validate_pdp_consent_text_version(self, value: str) -> str:
        """Сверить заявленную версию текста ПДн с действующей формулировкой.

        Версии проверяются на уровне поля, а не в `validate()`: DRF не вызывает
        `validate()` при любой field-level ошибке, а в самом `validate()` первыми
        идут пароли — устаревшая формулировка пряталась бы за ошибкой роли или
        несовпадением паролей и уходила бы без машинного кода `consent_text_outdated`.

        Источник — `registration`. Ветка привязки к 1С (`1c_link`) ссылается на те
        же поверхности реестра — человек заполнял ту же форму, отличается исход, а
        не текст; равенство версий двух источников закреплено тестом
        `test_1c_link_reuses_registration_surfaces`. Исход здесь ещё не известен:
        он вычисляется после сохранения.
        """
        if not is_current_consent_text_version(UserConsent.SOURCE_REGISTRATION, "pdp_contract", value):
            raise consent_text_outdated_error()
        return value

    def validate_marketing_consent_text_version(self, value: str) -> str:
        """Сверить версию маркетингового текста — только если согласие дано.

        Без галочки записи `marketing_email` не появится, и требовать актуальность
        её формулировки не за что. На уровне поля разобранных значений соседних
        полей не видно, поэтому галочка читается из исходных данных — тем же полем
        `marketing_consent`, что разбирает её для `validated_data`.
        """
        if self._marketing_consent_given() and not is_current_consent_text_version(
            UserConsent.SOURCE_REGISTRATION, "marketing_email", value
        ):
            raise consent_text_outdated_error()
        return value

    def _marketing_consent_given(self) -> bool:
        """Дано ли маркетинговое согласие — по правилам поля `marketing_consent`.

        Некорректное значение галочки — её собственная ошибка валидации; версию при
        нём не проверяем: неизвестно, дано ли согласие.
        """
        field = self.fields["marketing_consent"]
        try:
            return bool(field.run_validation(field.get_value(self.initial_data)))
        except serializers.ValidationError:
            return False

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Валидация полей"""
        # Проверка совпадения паролей
        if attrs["password"] != attrs["password_confirm"]:
            raise serializers.ValidationError({"password_confirm": "Пароли не совпадают."})

        # Согласие на ПДн проверено в `validate_pdp_consent`.
        # Версии формулировок согласия здесь не сверяются — см.
        # `validate_pdp_consent_text_version` и `validate_marketing_consent_text_version`.

        # Валидация B2B полей
        role = attrs.get("role", "retail")
        if role == "retail":
            # У розничного покупателя ИНН не запрашивается. Значение, оставшееся
            # в форме после переключения роли, отбрасываем: иначе матч по ИНН
            # (приоритет выше email) привязал бы заявку к чужому юрлицу из 1С.
            attrs["tax_id"] = ""
        else:
            # Для B2B пользователей требуется название компании
            if not attrs.get("company_name"):
                raise serializers.ValidationError(
                    {"company_name": ("Название компании обязательно для B2B " "пользователей.")}
                )

            # ИНН требуется для всех B2B ролей, включая trainer: по нему
            # менеджер сверяет заявку с контрагентом 1С при верификации, и по
            # нему же определяется региональный менеджер (region_routing).
            tax_id = attrs.get("tax_id")
            if not tax_id:
                raise serializers.ValidationError({"tax_id": "ИНН обязателен для B2B пользователей."})

            # Маска российского ИНН применима только к клиентам из РФ:
            # у Беларуси УНП — 9 цифр, у Казахстана БИН/ИИН — 12.
            if attrs.get("country", User.COUNTRY_RUSSIA) == User.COUNTRY_RUSSIA:
                if len(tax_id) not in [10, 12]:
                    raise serializers.ValidationError({"tax_id": "ИНН должен содержать 10 или 12 цифр."})
            elif not 8 <= len(tax_id) <= 12:
                raise serializers.ValidationError({"tax_id": "Налоговый номер должен содержать от 8 до 12 цифр."})

        resolver = CustomerIdentityResolver()
        attrs["email"] = normalize_account_email(attrs["email"])

        # Email — единственный признак, по которому регистрация отклоняется
        # как дубль аккаунта: он уникален и принадлежит конкретному человеку.
        # Исключение — непривязанная запись 1С: портального аккаунта у неё нет,
        # сброс пароля для неё намеренно молчит, и отказ оставлял бы клиента в
        # тупике. Такой email create() снимает с записи под блокировкой.
        # Запись с флагом сотрудника исключением не считается (releasable_email_owner_q).
        # Сравнение точное: email в БД хранится нормализованным (User.save,
        # миграция 0029, constraint по Lower("email")), и ввод нормализован
        # той же normalize_account_email, поэтому адрес в другом регистре
        # находится, а запись 1С с ним снимается так же, как с точным совпадением.
        if User.objects.filter(email=attrs["email"]).exclude(releasable_email_owner_q()).exists():
            raise serializers.ValidationError({"email": EMAIL_ALREADY_REGISTERED_MESSAGE})

        # ИНН публичен (ЕГРЮЛ, счета, сайт компании), поэтому сам по себе
        # правом на контрагента 1С не является: заявка не привязывается к
        # найденной записи и ничего в ней не меняет. Связывание с 1С выполняет
        # менеджер при верификации — он сверяет реквизиты вне портала.
        if tax_id := attrs.get("tax_id"):
            self._reject_if_tax_id_belongs_to_account(resolver, tax_id)

        return attrs

    def _reject_if_tax_id_belongs_to_account(self, resolver: CustomerIdentityResolver, tax_id: str) -> None:
        """
        Отклоняет регистрацию, если ИНН уже принадлежит живому аккаунту.

        Записи, импортированные из 1С и не заведённые на портале, регистрацию
        не блокируют: по одному ИНН в 1С заводят десятки контрагентов
        (филиалы, точки, договоры), и отказ закрыл бы вход всей компании.
        """
        # Нормализация не через resolver.normalize_inn: тот принимает только
        # 10 и 12 цифр, а validate() допускает 8-12 для Беларуси и Казахстана,
        # и 9-значный УНП молча проскакивал бы проверку дублей.
        # validate_tax_id уже оставил в значении одни цифры.
        normalized_inn = tax_id.strip()
        if not normalized_inn:
            return

        candidates = resolver.find_by_tax_id(normalized_inn)
        if not candidates:
            return

        if any(not candidate.is_unlinked_1c_record for candidate in candidates):
            raise serializers.ValidationError({"tax_id": "Компания с данным ИНН уже зарегистрирована."})

        # Заявку пропускаем, но менеджеру нужен след: с каким контрагентом 1С
        # её предстоит связать при одобрении. DEBUG, а не INFO: логгер модуля в
        # проде стоит на INFO ради строки о снятии email, а ИНН ИП и физлица —
        # персональные данные, и строка пишется ещё до исхода регистрации.
        logger.debug(
            "Регистрация по ИНН %s: найдено %s непривязанных записей 1С (id=%s), связывание вручную",
            normalized_inn,
            len(candidates),
            [candidate.id for candidate in candidates],
        )

    def create(self, validated_data: dict[str, Any]) -> User:
        """Создание нового пользователя"""
        # Удаляем password_confirm из данных
        validated_data.pop("password_confirm")
        marketing_consent = validated_data.pop("marketing_consent", False)
        validated_data.pop("pdp_consent")
        # Версии уже сверены в validate(); у `User` таких полей нет — версия
        # ложится в `UserConsent`, куда её кладёт view (значением из реестра).
        validated_data.pop("pdp_consent_text_version", None)
        validated_data.pop("marketing_consent_text_version", None)

        # Извлекаем пароль
        password = validated_data.pop("password")

        user = self._insert_account(validated_data, password)

        # Устанавливаем статусы на основе роли
        if user.role == "retail":
            # Розничные покупатели получают немедленный доступ
            user.is_active = True
            user.verification_status = "verified"
            user.is_verified = True
        else:
            # B2B пользователи требуют верификации
            user.is_active = False
            user.verification_status = "pending"
            user.is_verified = False

        user.save()

        # Асинхронная отправка email уведомлений для B2B (Story 29.4).
        # Только после commit: вьюха пишет согласия в той же транзакции, и при
        # их сбое пользователь откатывается — задача, поставленная раньше,
        # ушла бы воркеру с id несуществующей записи.
        if user.role != "retail":
            transaction.on_commit(partial(send_admin_verification_email.delay, user.id))
            transaction.on_commit(partial(send_user_pending_email.delay, user.id))
            # Дополнительно — уведомление регионального менеджера по стране/ИНН.
            transaction.on_commit(partial(send_manager_region_email.delay, user.id))

        # Флаг читает view (authentication.py, ветка `_marketing_consent`) —
        # без него отмеченное пользователем согласие на рассылку теряется молча,
        # запись `marketing_email` просто не создаётся. Второй такой же
        # присваивание есть в `_link_matched_1c_customer`: у ветки привязки
        # собственная точка возврата, и одной строкой здесь она не покрывается.
        user._marketing_consent = marketing_consent  # type: ignore[attr-defined]
        return user

    def _insert_account(self, validated_data: dict[str, Any], password: str) -> User:
        """
        Вставляет аккаунт, при необходимости сняв email с непривязанной записи 1С.

        Проверка дубля в validate() — read-then-write: два параллельных запроса
        с одним email оба её проходят, и второй упирается в unique БД. Вставка
        идёт в savepoint, чтобы отказ не ломал внешнюю транзакцию вьюхи, а
        клиент получал тот же 400, что и при последовательной регистрации.

        Повтор — не больше одного и только при подтверждённом конфликте по email
        с записью 1С, появившейся во время вставки: под блокировкой владельца
        адреса не было (блокировать было нечего), а после отказа unique адрес
        занят непривязанной записью 1С — её только что создал параллельный
        импорт контрагентов. Новая попытка заблокирует эту запись и снимет
        с неё email; без повтора такой конфликт уходил клиенту HTTP 500.
        """
        email = validated_data["email"]
        for attempt in range(1, self.ACCOUNT_INSERT_ATTEMPTS + 1):
            released: tuple[User, str] | None = None
            try:
                with transaction.atomic():
                    # Снятие email и создание аккаунта — в одном savepoint: если
                    # регистрация откатится (конфликт, сбой согласия во вьюхе),
                    # email записи 1С вернётся вместе с ней.
                    released = self._release_email_of_unlinked_1c_record(email)
                    user = User.objects.create_user(password=password, **validated_data)
                    if released is not None:
                        self._log_released_email(*released, new_user=user)
                return user
            except IntegrityError:
                if (
                    attempt < self.ACCOUNT_INSERT_ATTEMPTS
                    and released is None
                    and User.objects.filter(releasable_email_owner_q(), email=email).exists()
                ):
                    continue
                # К моменту ошибки конкурент уже закоммитил строку (PostgreSQL ждёт
                # его исхода на unique), поэтому под READ COMMITTED она видна. Иной
                # конфликт уникальности — не дубль email, его не маскируем. После
                # отката savepoint email снова на непривязанной записи 1С — она
                # дублем не считается, иначе чужой конфликт выдавался бы за email.
                if not User.objects.filter(email=email).exclude(releasable_email_owner_q()).exists():
                    raise
                # Список явно: из save() DRF не нормализует ошибку, как из validate(),
                # и строка ушла бы клиенту вместо привычного `{"email": ["..."]}`.
                raise serializers.ValidationError({"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]}) from None
        # Недостижимо: последняя попытка либо возвращает аккаунт, либо бросает.
        raise AssertionError("цикл вставки аккаунта завершился без результата")

    @staticmethod
    def _release_email_of_unlinked_1c_record(email: str) -> tuple[User, str] | None:
        """
        Снимает email с непривязанной записи 1С, если адрес занят именно ею.

        Проверка из validate() повторяется под select_for_update: между ними
        конкурент мог создать аккаунт с этим email или выдать записи флаг
        сотрудника. Критерий — `releasable_email_owner_q()`, тот же Q, что
        у фильтра в validate().

        Запись 1С не меняется ни в чём, кроме email: пароль, роль, статус,
        активность и идентификаторы 1С остаются прежними. Связывание с
        контрагентом выполняет менеджер (spec-1c-manager-link-counterparty).

        Returns:
            (запись 1С, прежний email) — если email снят; None — если строки с
            этим email под блокировкой нет. Обычно это свободный email: так
            проходит любая регистрация без записи 1С с этим адресом. Реже —
            конкурент уже снял email и создал аккаунт: дубль тогда отсечёт
            unique при вставке, и вызывающий вернёт обычный 400.

        Raises:
            serializers.ValidationError: email принадлежит живому аккаунту.
        """
        owner = User.objects.select_for_update().filter(email=email).first()
        if owner is None:
            return None

        if not matches_q(releasable_email_owner_q(), owner):
            # Список явно, как в обработчике IntegrityError: из save() DRF
            # ошибку не нормализует.
            raise serializers.ValidationError({"email": [EMAIL_ALREADY_REGISTERED_MESSAGE]})

        previous_email = str(owner.email)
        owner.email = None
        # updated_at явно: auto_now обновляется, только если поле есть в update_fields.
        owner.save(update_fields=["email", "updated_at"])
        return owner, previous_email

    @staticmethod
    def _log_released_email(record: User, previous_email: str, *, new_user: User) -> None:
        """
        След снятия email: AuditLog с адресом и лог INFO без него.

        Адрес — персональные данные, поэтому в лог приложения идут только id;
        прежний email нужен разбору спорного случая и хранится в AuditLog.
        actor отсутствует: снятие выполняет регистрация, а не сотрудник.

        AuditLog пишется в транзакции регистрации и откатывается вместе с ней.
        Сообщение лога откатить нельзя, поэтому оно выводится только после
        коммита: при сбое записи согласия во вьюхе аккаунта с этим id не будет.

        Колбэк `robust=True`: к его вызову аккаунт и согласие уже закоммичены,
        и сбой журнала не должен ни отдать клиенту 500, ни сорвать постановку
        B2B-писем, зарегистрированных позже. Функция именованная, а не partial:
        `robust` пишет в лог `func.__qualname__`, которого у partial нет, и
        обработчик сбоя сам упал бы с AttributeError.
        """
        record_id = record.pk
        new_user_id = new_user.pk
        AuditLog.log_action(
            user=None,
            action=RELEASE_1C_RECORD_EMAIL_ACTION,
            resource_type="User",
            resource_id=record.pk,
            changes={
                "onec_record_id": record.pk,
                "previous_email": previous_email,
                "new_user_id": new_user.pk,
            },
        )

        def log_release_after_commit() -> None:
            logger.info(
                "Регистрация сняла email с непривязанной записи 1С id=%s, создан аккаунт id=%s",
                record_id,
                new_user_id,
            )

        transaction.on_commit(log_release_after_commit, robust=True)

    def _link_matched_1c_customer(self, customer: User, form_email: str, password: str) -> User:
        """
        НЕ ИСПОЛЬЗУЕТСЯ. Автопривязка отключена 2026-07-26.

        Метод ставил пароль на запись 1С, найденную по ИНН, а при несовпадении
        email отправлял ссылку подтверждения на адрес заявителя и затем
        переписывал на него email записи. ИНН публичен, а email заполнен лишь
        у 149 из 4606 записей 1С — то есть знание одного ИНН позволяло занять
        контрагента чужой компании.

        Оставлен в коде вместе с PortalLinkConfirmView по решению 2026-07-26:
        привязку могут вернуть, но только с настоящим доказательством права
        на компанию. Вызовов нет — регистрация создаёт обычную заявку.
        """
        # Отметка рассылки ставится здесь, а не только в конце `create()`:
        # путь привязки возвращает найденную запись 1С своим `return`, минуя
        # хвост `create()`. Значение берётся из `validated_data` сериализатора —
        # DRF передаёт в `create()` копию словаря, и вызывающий может её уже
        # опустошить (именно так делал `create()` до ffee94d5). Без этой строки
        # возврат привязки молча потерял бы согласие на рассылку.
        customer._marketing_consent = bool(  # type: ignore[attr-defined]
            self.validated_data.get("marketing_consent", False)
        )

        resolver = CustomerIdentityResolver()
        existing_email = resolver.normalize_email(customer.email)

        if form_email == existing_email:
            # Email совпадает — пароль и переход в pending одной атомарной
            # операцией (иначе возникает окно с рабочим паролем без блокировки
            # входа, т.к. UserLoginView проверяет только verification_status).
            customer.set_password(password)
            customer.verification_status = "pending"
            customer.save(update_fields=["password", "verification_status"])
            transaction.on_commit(partial(send_admin_verification_email.delay, customer.id))
            # Дополнительно — уведомление регионального менеджера по стране/ИНН.
            transaction.on_commit(partial(send_manager_region_email.delay, customer.id))
            customer._pending_admin_review = True  # type: ignore[attr-defined]
        else:
            # Email отличается — пароль пока не сохраняем, ссылка уходит на
            # НОВЫЙ email формы (доказывает лишь его живость).
            token = signing.dumps(
                {"user_id": customer.id, "new_email": form_email},
                salt=PORTAL_LINK_CONFIRM_SALT,
            )
            confirm_url = f"{settings.SITE_URL}/portal-link/confirm/{token}/"
            transaction.on_commit(
                partial(send_portal_link_confirmation_email.delay, customer.id, form_email, confirm_url)
            )
            customer._pending_link_confirmation = True  # type: ignore[attr-defined]

        return customer


class UserRegistrationRequestSchemaExtension(OpenApiSerializerExtension):
    """Выражает в схеме условную обязательность `marketing_consent_text_version`.

    На уровне DRF поле объявлено `required=False` с `default=""` — иначе форма без
    отмеченного маркетингового чекбокса была бы обязана присылать версию текста, по
    которому ничего не записывается. Обязательным оно становится в
    `validate_marketing_consent_text_version()`, когда согласие действительно дано, и
    без этого блока схема разрешала бы payload, который сервер гарантированно отклонит
    `400 consent_text_outdated`.

    `if`/`then` (JSON Schema 2020-12, доступна в OpenAPI 3.1), а не `dependentRequired`:
    последний срабатывает на само присутствие `marketing_consent`, а сервер требует
    версию только при значении `true`. Обе формы всегда шлют `marketing_consent`, в том
    числе `false`, — `dependentRequired` требовал бы версию и от них.

    Расширение регистрируется самим фактом объявления класса, поэтому живёт рядом с
    сериализатором: `apps/users/serializers.py` импортируется вью, а отдельный модуль
    схемы пришлось бы импортировать вручную из `AppConfig.ready()`.
    """

    target_class = UserRegistrationSerializer

    def map_serializer(self, auto_schema: Any, direction: Any) -> dict[str, Any]:
        # cast: `_map_serializer` не аннотирован, а `warn_return_any` в mypy.ini включён.
        schema = cast(dict[str, Any], auto_schema._map_serializer(self.target, direction, bypass_extensions=True))

        # Ответного компонента у сериализатора нет (все consent-поля write_only), но
        # условие всё равно ставится только на запрос: в ответе его смысла нет.
        if direction == "request":
            # Формат номера зависит от страны из того же запроса, поэтому серверные
            # валидаторы поля сняты (см. `extra_kwargs`), а схеме нужен общий шаблон.
            schema["properties"]["phone"]["pattern"] = ANY_PHONE_PATTERN
            schema["properties"]["phone"][
                "description"
            ] = "Россия и Казахстан: +7 и 10 цифр; Беларусь: +375 и 9 цифр. Формат выбирается по полю country."
            schema["if"] = {
                "properties": {"marketing_consent": {"const": True}},
                "required": ["marketing_consent"],
            }
            schema["then"] = {
                "required": ["marketing_consent_text_version"],
                # Не просто «поле присутствует»: `default: ""` в схеме разрешал бы
                # пустую строку, которую сервер отклонит тем же кодом.
                "properties": {"marketing_consent_text_version": {"minLength": 1}},
            }

        return schema


class PortalLinkConfirmSerializer(serializers.Serializer):
    """
    Serializer для подтверждения привязки 1С-клиента к регистрации на портале
    (случай, когда email формы отличался от email в 1С).
    """

    token = serializers.CharField()
    new_password = serializers.CharField(
        write_only=True,
        validators=[validate_password],
        style={"input_type": "password"},
    )
    new_password_confirm = serializers.CharField(write_only=True, style={"input_type": "password"})

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if attrs["new_password"] != attrs["new_password_confirm"]:
            raise serializers.ValidationError({"new_password_confirm": "Пароли не совпадают."})
        return attrs


class UserLoginSerializer(serializers.Serializer):
    """
    Serializer для входа пользователя
    """

    email = serializers.EmailField()
    password = serializers.CharField(style={"input_type": "password"})

    def validate(self, attrs):
        """Валидация данных для входа"""
        from django.contrib.auth import get_user_model

        User = get_user_model()
        # Email в БД хранится нормализованным: вход без учёта регистра и пробелов.
        email = normalize_account_email(attrs.get("email"))
        password = attrs.get("password")

        if email and password:
            # Epic 29.2: Получаем пользователя напрямую (включая неактивных)
            # для проверки verification_status в UserLoginView
            try:
                user = User.objects.get(email=email)
            except User.DoesNotExist:
                raise serializers.ValidationError(
                    "Неверный email или пароль.",
                    code="authorization",
                )

            # Проверяем пароль
            if not user.check_password(password):
                raise serializers.ValidationError(
                    "Неверный email или пароль.",
                    code="authorization",
                )

            # Примечание: Проверка is_active и verification_status выполняется
            # в UserLoginView для обеспечения правильной обработк (403 для pending)

            attrs["user"] = user
            return attrs
        else:
            raise serializers.ValidationError("Необходимо указать email и пароль.", code="authorization")


class UserProfileSerializer(serializers.ModelSerializer):
    """
    Serializer для просмотра и обновления профиля пользователя
    """

    full_name = serializers.CharField(read_only=True)
    is_b2b_user = serializers.BooleanField(read_only=True)
    is_wholesale_user = serializers.BooleanField(read_only=True)
    wholesale_level = serializers.IntegerField(read_only=True)

    class Meta:
        model = User
        fields = [
            "id",
            "email",
            "first_name",
            "last_name",
            "full_name",
            "phone",
            "role",
            "company_name",
            "tax_id",
            "is_verified",
            "is_b2b_user",
            "is_wholesale_user",
            "wholesale_level",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "email",
            "role",
            "is_verified",
            "created_at",
            "updated_at",
        ]

    def validate_tax_id(self, value):
        """Валидация ИНН"""
        if value:
            # Простая валидация длины ИНН (10 или 12 цифр)
            if not value.isdigit() or len(value) not in [10, 12]:
                raise serializers.ValidationError("ИНН должен содержать 10 или 12 цифр.")
        return value

    def to_representation(self, instance):
        """Conditionally remove company_name and tax_id for non-B2B users."""
        ret = super().to_representation(instance)
        if not instance.is_b2b_user:
            ret.pop("company_name", None)
            ret.pop("tax_id", None)
        return ret


class AddressSerializer(serializers.ModelSerializer):
    """
    Serializer для адресов пользователя
    """

    full_address = serializers.CharField(read_only=True)

    class Meta:
        model = Address
        fields = [
            "id",
            "address_type",
            "full_name",
            "phone",
            "city",
            "street",
            "building",
            "apartment",
            "postal_code",
            "is_default",
            "full_address",
            "created_at",
            "updated_at",
        ]
        read_only_fields = ["id", "created_at", "updated_at"]

    def validate_postal_code(self, value):
        """Валидация почтового индекса"""
        if not value.isdigit() or len(value) != 6:
            raise serializers.ValidationError("Почтовый индекс должен содержать 6 цифр.")
        return value

    def save(self, **kwargs):
        """Автоматически устанавливаем пользователя из контекста"""
        if "user" in self.context:
            kwargs["user"] = self.context["user"]
        return super().save(**kwargs)


class CompanySerializer(serializers.ModelSerializer):
    """
    Serializer для компании B2B пользователя
    """

    class Meta:
        model = Company
        fields = [
            "id",
            "legal_name",
            "tax_id",
            "kpp",
            "legal_address",
            "bank_name",
            "bank_bik",
            "account_number",
            "created_at",
            "updated_at",
        ]
        read_only_fields = ["id", "created_at", "updated_at"]

    def validate_tax_id(self, value):
        """Валидация ИНН компании"""
        if not value.isdigit() or len(value) not in [10, 12]:
            raise serializers.ValidationError("ИНН должен содержать 10 или 12 цифр.")
        return value

    def validate_kpp(self, value):
        """Валидация КПП"""
        if value and (not value.isdigit() or len(value) != 9):
            raise serializers.ValidationError("КПП должен содержать 9 цифр.")
        return value


class UserDashboardSerializer(serializers.Serializer):
    """
    Serializer для персонального дашборда пользователя
    """

    user_info = UserProfileSerializer(read_only=True)
    orders_count = serializers.IntegerField(read_only=True)
    favorites_count = serializers.IntegerField(read_only=True)
    addresses_count = serializers.IntegerField(read_only=True)

    # Дополнительная статистика для B2B
    total_order_amount = serializers.DecimalField(max_digits=10, decimal_places=2, read_only=True, required=False)
    avg_order_amount = serializers.DecimalField(max_digits=10, decimal_places=2, read_only=True, required=False)

    # Статус верификации для B2B
    verification_status = serializers.CharField(read_only=True, required=False)

    def to_representation(self, instance: Any) -> dict[str, Any]:
        """Conditionally remove B2B fields for non-B2B users."""
        ret = cast(dict[str, Any], super().to_representation(instance))
        user = instance.user_info
        if user and not user.is_b2b_user:
            ret.pop("total_order_amount", None)
            ret.pop("avg_order_amount", None)
            ret.pop("verification_status", None)
        return ret


class FavoriteSerializer(serializers.ModelSerializer):
    """
    Serializer для избранных товаров.

    Данные о цене и изображении получаются из первого активного
    ProductVariant, т.к. эти поля хранятся на уровне варианта, а не Product.
    `product_sku` — артикул товара (`Product.article`), не служебный код варианта.
    """

    product_name = serializers.CharField(source="product.name", read_only=True)
    product_price = serializers.SerializerMethodField()
    product_image = serializers.SerializerMethodField()
    product_slug = serializers.CharField(source="product.slug", read_only=True)
    product_sku = serializers.CharField(source="product.article", read_only=True)
    is_available = serializers.SerializerMethodField()

    class Meta:
        model = Favorite
        fields = [
            "id",
            "product",
            "product_name",
            "product_price",
            "product_image",
            "product_slug",
            "product_sku",
            "is_available",
            "created_at",
        ]
        read_only_fields = ["id", "created_at"]

    def _get_first_active_variant(self, product: Any) -> Any:
        """Получить первый активный вариант товара."""
        return product.variants.filter(is_active=True).first()

    def get_product_price(self, obj: Favorite) -> str | None:
        """
        Получить розничную цену из первого активного варианта товара.
        Возвращает строку для совместимости с DecimalField.
        """
        variant = self._get_first_active_variant(obj.product)
        if variant and variant.retail_price is not None:
            return str(variant.retail_price)
        return None

    def get_is_available(self, obj: Favorite) -> bool:
        """
        Есть ли у товара активный вариант. Отдельное поле: артикул есть не у всех.
        """
        return self._get_first_active_variant(obj.product) is not None

    def get_product_image(self, obj: Favorite) -> str | None:
        """
        Получить изображение товара — тот же кадр, что в каталоге:
        первое из Product.base_images, затем фото первого активного варианта.
        """
        product = obj.product
        return product_main_image_url(product, self._get_first_active_variant(product))


class FavoriteCreateSerializer(serializers.ModelSerializer):
    """
    Serializer для добавления товара в избранное
    """

    class Meta:
        model = Favorite
        fields = ["product"]

    def validate_product(self, value):
        """Проверка существования товара"""
        from apps.products.models import Product

        if not Product.objects.filter(id=value.id, is_active=True).exists():
            raise serializers.ValidationError("Товар не найден или недоступен.")
        return value

    def validate(self, attrs):
        """Проверка на дублирование в избранном"""
        user = self.context["request"].user
        product = attrs["product"]

        if Favorite.objects.filter(user=user, product=product).exists():
            raise serializers.ValidationError({"product": "Товар уже добавлен в избранное."})

        return attrs

    def create(self, validated_data):
        """Создание записи в избранном"""
        validated_data["user"] = self.context["request"].user
        return super().create(validated_data)


class OrderHistorySerializer(serializers.ModelSerializer):
    """
    Serializer для истории заказов пользователя
    """

    items_count = serializers.SerializerMethodField()
    customer_display_name = serializers.ReadOnlyField()
    status_display = serializers.CharField(source="get_status_display", read_only=True)
    payment_status_display = serializers.CharField(source="get_payment_status_display", read_only=True)

    class Meta:
        model = Order
        fields = [
            "id",
            "order_number",
            "status",
            "status_display",
            "payment_status",
            "payment_status_display",
            "total_amount",
            "discount_amount",
            "delivery_cost",
            "items_count",
            "customer_display_name",
            "created_at",
            "updated_at",
        ]
        read_only_fields = fields

    def get_items_count(self, obj: Order) -> int:
        """Получение количества товаров в заказе"""
        return int(obj.total_items)


class PasswordResetRequestSerializer(serializers.Serializer):
    """
    Serializer для запроса на сброс пароля
    """

    email = serializers.EmailField()

    def validate_email(self, value: str) -> str:
        """Нормализация email — той же функцией, что и при сохранении аккаунта."""
        return normalize_account_email(value) or value


class PasswordResetConfirmSerializer(serializers.Serializer):
    """
    Serializer для подтверждения сброса пароля
    """

    uid = serializers.CharField()
    token = serializers.CharField()
    new_password = serializers.CharField(
        write_only=True,
        validators=[validate_password],
        style={"input_type": "password"},
    )

    def validate_new_password(self, value: str) -> str:
        """Валидация нового пароля"""
        return value


class ValidateTokenSerializer(serializers.Serializer):
    """
    Serializer для валидации токена сброса пароля
    """

    uid = serializers.CharField()
    token = serializers.CharField()


class LogoutSerializer(serializers.Serializer):
    """
    Serializer для logout endpoint.

    Валидирует refresh token для его инвалидации через blacklist механизм.
    """

    refresh = serializers.CharField(required=True, help_text="Refresh token для инвалидации")

    def validate_refresh(self, value: str) -> str:
        """Валидация refresh токена"""
        if not value:
            raise serializers.ValidationError("Refresh token не может быть пустым")
        return value
