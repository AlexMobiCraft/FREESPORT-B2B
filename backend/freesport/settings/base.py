"""
Базовые настройки Django для платформы OPTISPORT
Общая конфигурация для всех окружений
"""

import os
import sys
from datetime import timedelta
from pathlib import Path

from corsheaders.defaults import default_headers
from decouple import Csv, config

# Временно отключаем патч для исправления проблем с кодировкой psycopg2 на Windows
# try:
#     import monkey_patch_psycopg2
#     monkey_patch_psycopg2.apply_monkey_patch()
# except ImportError:
#     pass  # Патч не применен, но продолжаем работу


# Настройка кодировки для Windows консоли
if sys.platform == "win32":
    import locale

    # Попытка установить UTF-8 кодировку
    try:
        locale.setlocale(locale.LC_ALL, "ru_RU.UTF-8")
    except locale.Error:
        try:
            locale.setlocale(locale.LC_ALL, "Russian_Russia.1251")
        except locale.Error:
            pass

# Корневая директория проекта
BASE_DIR = Path(__file__).resolve().parent.parent.parent

# ВНИМАНИЕ: секретный ключ должен быть изменен в продакшене!
SECRET_KEY = config("SECRET_KEY", default="django-insecure-development-key-change-in-production")

# Основные Django приложения
DJANGO_APPS = [
    # django.contrib.admin с сайтом SuperuserAdminSite: /admin/ только суперпользователю (эпик 42)
    "freesport.apps.FreesportAdminConfig",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
]

# Сторонние приложения
THIRD_PARTY_APPS = [
    "rest_framework",
    "rest_framework_simplejwt",
    "rest_framework_simplejwt.token_blacklist",  # Story 30.1: JWT Token Blacklist
    "corsheaders",
    "django_redis",
    "drf_spectacular",
    "django_ratelimit",
    "django_filters",
]

# Локальные приложения OPTISPORT
LOCAL_APPS = [
    "apps.users",
    "apps.products",
    "apps.orders",
    "apps.cart",
    "apps.pages",
    "apps.common",
    "apps.integrations.apps.IntegrationsConfig",
    "apps.delivery",
    "apps.banners",
    "apps.bonuses",
]

INSTALLED_APPS = DJANGO_APPS + THIRD_PARTY_APPS + LOCAL_APPS

# Middleware в порядке выполнения
MIDDLEWARE = [
    "corsheaders.middleware.CorsMiddleware",
    "django.middleware.security.SecurityMiddleware",
    "whitenoise.middleware.WhiteNoiseMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
    "django_ratelimit.middleware.RatelimitMiddleware",
]

# Заголовки, которые фронтенд с другого origin (вход через :3000) может слать в API:
# стандартный набор django-cors-headers и ключ идемпотентности оформления заказа
CORS_ALLOW_HEADERS = (*default_headers, "idempotency-key")

ROOT_URLCONF = "freesport.urls"

# Конфигурация шаблонов
TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [BASE_DIR / "templates"],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.debug",
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "freesport.wsgi.application"

# Конфигурация базы данных PostgreSQL
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.postgresql",
        "NAME": config("DB_NAME", default="freesport"),
        "USER": config("DB_USER", default="postgres"),
        "PASSWORD": config("DB_PASSWORD", default="password123"),
        "HOST": config("DB_HOST", default="localhost"),
        "PORT": config("DB_PORT", default="5432", cast=int),
        "OPTIONS": {
            "connect_timeout": 10,
            "client_encoding": "UTF8",
        },
    }
}

# Кастомная модель пользователя
AUTH_USER_MODEL = "users.User"

# Валидаторы паролей
AUTH_PASSWORD_VALIDATORS = [
    {
        "NAME": ("django.contrib.auth.password_validation.UserAttributeSimilarityValidator"),
    },
    {
        "NAME": "django.contrib.auth.password_validation.MinimumLengthValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.CommonPasswordValidator",
    },
    {
        "NAME": "django.contrib.auth.password_validation.NumericPasswordValidator",
    },
]

# Конфигурация Django REST Framework
REST_FRAMEWORK = {
    "DEFAULT_AUTHENTICATION_CLASSES": [
        # Story JWT-Blacklist: Кастомный auth с проверкой Redis blacklist
        "apps.users.authentication.BlacklistCheckJWTAuthentication",
        "rest_framework.authentication.SessionAuthentication",
    ],
    "DEFAULT_PERMISSION_CLASSES": [
        # Changed from IsAuthenticated to AllowAny (fix: 401 on public endpoints)
        # Protected views must explicitly set permission_classes = [IsAuthenticated]
        "rest_framework.permissions.AllowAny",
    ],
    "DEFAULT_RENDERER_CLASSES": [
        "rest_framework.renderers.JSONRenderer",
    ],
    "DEFAULT_FILTER_BACKENDS": [
        "django_filters.rest_framework.DjangoFilterBackend",
        "rest_framework.filters.OrderingFilter",
        "rest_framework.filters.SearchFilter",
    ],
    "DEFAULT_PAGINATION_CLASS": "rest_framework.pagination.PageNumberPagination",
    "PAGE_SIZE": 20,
    "PAGE_SIZE_QUERY_PARAM": "page_size",
    "DEFAULT_SCHEMA_CLASS": "drf_spectacular.openapi.AutoSchema",
    "DEFAULT_THROTTLE_CLASSES": [
        "apps.common.throttling.ProxyAwareAnonRateThrottle",
        "apps.common.throttling.ProxyAwareUserRateThrottle",
    ],
    "DEFAULT_THROTTLE_RATES": {
        "anon": "6000/min",  # Increased to fix SSR 429 errors
        "subscribe": "30/min",
        "unsubscribe": "30/min",
        "site_events": "120/min",
        "user": "10000/day",
    },
}

# ============================================================================
# JWT Authentication Configuration (Story 1.3, Story 30.1)
# ============================================================================
# Story 30.1: JWT Token Blacklist Setup
# - ROTATE_REFRESH_TOKENS: создаёт новый refresh токен при каждом обновлении
# - BLACKLIST_AFTER_ROTATION: автоматически добавляет старый токен в blacklist
# - Требует приложение 'rest_framework_simplejwt.token_blacklist' в INSTALLED_APPS
# - Таблицы: token_blacklist_outstandingtoken, token_blacklist_blacklistedtoken
SIMPLE_JWT = {
    "ACCESS_TOKEN_LIFETIME": timedelta(minutes=60),
    "REFRESH_TOKEN_LIFETIME": timedelta(days=7),
    "ROTATE_REFRESH_TOKENS": True,  # Story 30.1: Ротация refresh токенов
    "BLACKLIST_AFTER_ROTATION": True,  # Story 30.1: Автоматический blacklist
    "UPDATE_LAST_LOGIN": True,
    "ALGORITHM": "HS256",
    "SIGNING_KEY": SECRET_KEY,
    "VERIFYING_KEY": None,
    "AUDIENCE": None,
    "ISSUER": None,
    "JWK_URL": None,
    "LEEWAY": 60,  # Fix 401: Allow 60s clock skew
    "AUTH_HEADER_TYPES": ("Bearer",),
    "AUTH_HEADER_NAME": "HTTP_AUTHORIZATION",
    "USER_ID_FIELD": "id",
    "USER_ID_CLAIM": "user_id",
    "USER_AUTHENTICATION_RULE": ("rest_framework_simplejwt.authentication.default_user_authentication_rule"),
    "AUTH_TOKEN_CLASSES": ("rest_framework_simplejwt.tokens.AccessToken",),
    "TOKEN_TYPE_CLAIM": "token_type",
    "TOKEN_USER_CLASS": "rest_framework_simplejwt.models.TokenUser",
    "JTI_CLAIM": "jti",
}

# ============================================================================
# Политика саморегистрации
# ============================================================================
# Розничная саморегистрация выключена: портал работает как B2B-площадка, и
# розничные заявки никто не верифицирует. Отключение временное — розница
# вернётся отдельным сайтом на этом же бэкенде, поэтому список ролей строится
# из флага, а не зашит в код: включение не требует релиза, только правки
# окружения и рестарта.
#
# Флаг управляет тремя местами сразу (см. apps/users/serializers.py:
# get_self_service_roles): choices поля `role` при регистрации, серверной
# проверкой роли и списком ролей, который отдаёт GET /api/v1/users/roles/.
# Розничный фронтенд, когда появится, поднимается с REGISTRATION_ALLOW_RETAIL=True.
REGISTRATION_ALLOW_RETAIL = config("REGISTRATION_ALLOW_RETAIL", default=False, cast=bool)

# Конфигурация Redis кеша
CACHES = {
    "default": {
        "BACKEND": "django_redis.cache.RedisCache",
        "LOCATION": config("REDIS_URL", default="redis://:redis123@redis:6379/0"),
        "OPTIONS": {
            "CLIENT_CLASS": "django_redis.client.DefaultClient",
        },
    }
}

CELERY_BROKER_URL = config(
    "CELERY_BROKER_URL",
    default=config("REDIS_URL", default="redis://:redis123@redis:6379/0"),
)
CELERY_RESULT_BACKEND = config(
    "CELERY_RESULT_BACKEND",
    default=CELERY_BROKER_URL,
)

# Таймауты брокера и бэкенда результатов (Redis — один и тот же).
# По умолчанию Celery подключает бэкенд результатов ещё до публикации и
# повторяет 20 раз, а `redis_socket_timeout` равен 120 с, поэтому недоступный
# или зависший Redis держал `.delay` в запросе оформления заказа дольше
# таймаута gunicorn (60 с). Замер в образе бэкенда (Celery 5.4.0, kombu 5.5.4,
# redis 5.0.1), время одного `.delay`: соединение отклонено 19 с → 0,2 с,
# имя не разрешается 70 с → 7 с, соединение принято без ответа >170 с → 9 с.
# Настройки общие для всех задач проекта, включая `self.retry` и запись
# результатов в воркере: при коротком сбое Redis они сдадутся раньше, зато не
# повесят запрос. Таймауты кэша `django-redis` здесь не меняются.
_CELERY_REDIS_RETRY = {"max_retries": 1, "interval_start": 0, "interval_step": 0.2, "interval_max": 0.2}
CELERY_BROKER_TRANSPORT_OPTIONS = {"socket_connect_timeout": 2, "socket_timeout": 3}
CELERY_REDIS_SOCKET_CONNECT_TIMEOUT = 2
CELERY_REDIS_SOCKET_TIMEOUT = 3
CELERY_TASK_PUBLISH_RETRY_POLICY = _CELERY_REDIS_RETRY
CELERY_RESULT_BACKEND_TRANSPORT_OPTIONS = {"retry_policy": _CELERY_REDIS_RETRY}

# Celery Beat Schedule (Story 29.4 - мониторинг pending верификаций)
CELERY_BEAT_SCHEDULE = {
    "monitor-pending-verification-queue": {
        "task": "apps.users.tasks.monitor_pending_verification_queue",
        "schedule": 60 * 60 * 8,  # Каждые 8 часов (9:00, 17:00 при запуске в 9:00)
    },
    "cleanup-stale-import-sessions": {
        "task": "apps.products.tasks.cleanup_stale_import_sessions",
        "schedule": 60 * 60,  # Раз в час (Story 3.1 AC6)
    },
    # Уборка осиротевших каталогов обмена 1С (стори onec-exchange-dir-isolation, AC5).
    #
    # Расписание объявлено дважды — здесь и в `freesport/celery.py`. Замер в
    # контейнере 28.08.2026 показал, что побеждает ИМЕННО ЭТОТ словарь:
    # `app.conf` ленив, присваивание `app.conf.beat_schedule` в celery.py
    # выполняется до финализации конфига, и загруженные из настроек значения
    # ложатся поверх (эффективное расписание `cleanup-stale-import-sessions` —
    # 3600 с отсюда, а не `crontab(minute="30")` оттуда). Поэтому регистрация
    # обязана быть здесь; дубль в celery.py оставлен как страховка.
    "cleanup-stale-exchange-dirs": {
        "task": "apps.products.tasks.cleanup_stale_exchange_dirs",
        "schedule": 60 * 60 * 6,  # Каждые 6 часов, порог уборки — 24 ч
    },
    # Алерт о заказах, которые 1С не забирает (стори 1c-orders-pull-schedule-and-stuck-alert).
    # Регистрировать только здесь: см. комментарий выше про приоритет над celery.py.
    "alert-orders-stuck-in-1c": {
        "task": "apps.orders.tasks.alert_orders_stuck_in_1c",
        "schedule": 60 * 10,  # Каждые 10 минут
    },
    # Автодосылка рассылки новостей (GH-475): разбор общей очереди под advisory-блокировкой.
    # Интервал равен порогу брошенной `sending`; `expires` < интервала — опоздавший
    # прогон не копится в очереди Redis следом за свежим. Регистрировать только здесь.
    "process-newsletter-queue": {
        "task": "apps.common.tasks.process_newsletter_queue",
        "schedule": 60 * 15,  # Каждые 15 минут
        "options": {"expires": 60 * 14},
    },
}

# Алерт о зависших в 1С заказах: сколько заказ может ждать забора, как часто напоминать.
ORDERS_STUCK_ALERT_THRESHOLD_MINUTES = 30
ORDERS_STUCK_ALERT_REPEAT_HOURS = 6

# Баннеры
MARKETING_BANNER_LIMIT = 5  # FR12: Максимальное количество маркетинговых баннеров

# Интернационализация
LANGUAGE_CODE = "ru-ru"
TIME_ZONE = "Europe/Moscow"
USE_I18N = True
USE_TZ = True

# Статические файлы
STATIC_URL = "/static/"
STATIC_ROOT = BASE_DIR / "staticfiles"
STATICFILES_DIRS = [BASE_DIR / "static"]

# Медиа файлы
MEDIA_URL = "/media/"
MEDIA_ROOT = BASE_DIR / "media"

# Права доступа для загружаемых файлов
# Необходимо для корректного чтения файлов Nginx'ом, когда бэкенд и
# веб-сервер работают от разных пользователей
FILE_UPLOAD_PERMISSIONS = 0o644
FILE_UPLOAD_DIRECTORY_PERMISSIONS = 0o755

# Лимит POST/GET параметров для Django Admin с большими inline формами
# Увеличен для поддержки атрибутов с большим количеством значений
# (напр. "Размер" с 466+ значениями)
DATA_UPLOAD_MAX_NUMBER_FIELDS = 5000

# Интеграция с 1С
# Путь к директории с данными импорта из 1С
# Поддерживает переменную окружения ONEC_DATA_DIR
ONEC_DATA_DIR = os.environ.get("ONEC_DATA_DIR", str(BASE_DIR / "data" / "import_1c"))

# Приватный корень для runtime-каталогов обмена с 1С.
# Держим его вне MEDIA_ROOT, чтобы файлы обмена не раздавались nginx.
# Поддерживает переменную окружения ONEC_PRIVATE_DIR для production.
ONEC_PRIVATE_DIR = Path(os.environ.get("ONEC_PRIVATE_DIR", str(BASE_DIR / "var" / "onec")))

# Копии файлов обмена заказами (`mode=query`, `orders_*.xml` от БУС) для разбора
# инцидентов. Пусто — `BASE_DIR/var/1c_exchange/logs` (локальная разработка).
# На production задаётся каталог на постоянном томе `onec_private`: в образе
# `/app/var` принадлежит root, и процесс с uid 1000 не может создать там каталог.
EXCHANGE_LOG_DIR = os.environ.get("EXCHANGE_LOG_DIR", "")

# Имя корневой категории 1С для фильтрации при импорте
# Подкатегории этой категории импортируются как корневые на сайте
ROOT_CATEGORY_NAME = os.environ.get("ROOT_CATEGORY_NAME", "СПОРТ")

# Fallback-бренд для товаров без бренда в 1С (пустое <Значение/> у свойства «Бренд»).
# Имя задаётся настройкой, а не хардкодом: прежний «No Brand» выводил латинскую
# надпись на публичную витрину (Story 41.16, E09). Поиск бренда идёт по slug и
# normalized_name, поэтому переименование в админке не создаёт дубликат.
IMPORT_FALLBACK_BRAND_NAME = os.environ.get("IMPORT_FALLBACK_BRAND_NAME", "Без ТМ")
IMPORT_FALLBACK_BRAND_SLUG = os.environ.get("IMPORT_FALLBACK_BRAND_SLUG", "bez-tm")

# Сериализация импорта 1С: каталог обмена общий для всех сессий, а воркер
# Celery работает в prefork на nproc процессов. Без лока соседние задачи
# обрабатывают один каталог одновременно и сносят файлы друг друга
# (инцидент выгрузки 25.08.2026 — потеряно ~18 000 строк остатков).
# TTL обязан переживать самый долгий импорт (полный каталог — минуты),
# но истекать сам, чтобы упавший воркер не заблокировал обмен навсегда.
ONEC_IMPORT_LOCK_TTL = config("ONEC_IMPORT_LOCK_TTL", default=1800, cast=int)
# Пауза перед повторной попыткой взять лок: 1С отдаёт сегмент каждые ~6,5 с.
ONEC_IMPORT_LOCK_RETRY_COUNTDOWN = config("ONEC_IMPORT_LOCK_RETRY_COUNTDOWN", default=10, cast=int)
# 180 попыток × 10 с = 30 минут ожидания — с запасом на очередь из 16 сегментов.
ONEC_IMPORT_LOCK_MAX_RETRIES = config("ONEC_IMPORT_LOCK_MAX_RETRIES", default=180, cast=int)

# Каталог резервных копий БД. Путь ОБЯЗАН быть абсолютным: команда `backup_db`
# исполняется с рабочим каталогом `/app`, и прежний относительный умолчательный
# путь `backend/backup_db` резолвился в `/app/backend/backup_db` — каталог
# принадлежит uid 999, а процесс работает под 1000:1000 (`user` в
# docker-compose.prod.yml). Итог: `Permission denied` на каждом полном импорте,
# ошибка глоталась в WARNING, и прод жил без бэкапов неизвестно сколько.
# В проде каталог обязан быть на постоянном bind-mount, иначе копии исчезают
# при первой же пересборке контейнера.
BACKUP_DIR = config("BACKUP_DIR", default=str(BASE_DIR / "backup_db"))

# Бэкап перед полным импортом каталога. Отключать — только осознанно: смысл шага
# в том, чтобы полный импорт из 1С можно было откатить.
BACKUP_BEFORE_IMPORT = config("BACKUP_BEFORE_IMPORT", default=True, cast=bool)

# Минимальный интервал между бэкапами перед импортом. Без него одна выгрузка 1С
# даёт десятки полных `pg_dump`: на прод-прогоне 27.08.2026 из 172 сессий 37
# пришли с `file_type=all` (это `mode=complete`, забирающий остатки каталога), и
# каждая дёргала бэкап. Тридцать семь копий одного и того же состояния подряд —
# это нагрузка на БД во время обмена, а не защита. Первый бэкап в окне делается,
# остальные пропускаются с явной записью в лог.
BACKUP_MIN_INTERVAL_SECONDS = config("BACKUP_MIN_INTERVAL_SECONDS", default=3600, cast=int)

if sys.version_info >= (3, 8):
    from typing import TypedDict

    class OneCExchangeConfig(TypedDict):
        SESSION_COOKIE_NAME: str
        SESSION_LIFETIME_SECONDS: int
        FILE_LIMIT_BYTES: int
        ZIP_SUPPORT: bool
        COMMERCEML_VERSION: str


ONEC_EXCHANGE = {
    "SESSION_COOKIE_NAME": "FREESPORT_1C_SESSION",
    "SESSION_LIFETIME_SECONDS": 3600,  # 1 hour
    "FILE_LIMIT_BYTES": 100 * 1024 * 1024,  # 100MB per chunk
    "ZIP_SUPPORT": True,
    "COMMERCEML_VERSION": "3.1",  # CommerceML protocol version
    "TEMP_DIR": ONEC_PRIVATE_DIR / "1c_temp",  # Temporary directory for chunked uploads
    "IMPORT_DIR": ONEC_PRIVATE_DIR / "1c_import",  # Private directory for routed import files
    # Реквизиты заказа для УТ 11 (фиксированные значения — операция и статус)
    "ORDER_DEFAULTS": {
        "OPERATION": "Реализация",
        "STATUS": "Не согласован",
        # Организация, Склад и Соглашение определяются динамически
        # через ORGANIZATION_BY_VAT и DEFAULT_* ниже
    },
    # -------------------------------------------------------------------------
    # Настройки экспорта заказов в 1С
    # -------------------------------------------------------------------------
    # Маппинг ставки НДС (int) → организация и склад
    # Fallback для старых данных, где у варианта ещё нет warehouse_name
    "ORGANIZATION_BY_VAT": {
        22: {"name": "ИП Семерюк Д.В.", "warehouse": "1 СДВ склад"},
        20: {"name": "ИП Семерюк Д.В.", "warehouse": "1 СДВ склад"},
        10: {"name": "ИП Семерюк Д.В.", "warehouse": "1 СДВ склад"},
        5: {"name": "ИП Терещенко Л.В.", "warehouse": "2 ТЛВ склад"},
    },
    # Основное правило: склад варианта -> организация + ставка НДС.
    # Склад без vat_rate (1 СДВ склад, №1 АНГАР Cosmo) — НДС переменный, берётся
    # из ставки товара в 1С; vat_rate задаёт фиксированную ставку склада.
    # Ключ — точное название склада из storages.xml: под ним склад уходит в заказ 1С.
    "WAREHOUSE_RULES": {
        "1 СДВ склад": {"organization": "ИП Семерюк Д.В."},
        "№1 АНГАР Cosmo": {"organization": "ИП Семерюк Д.В."},
        "Intex ОСНОВНОЙ": {"organization": "ИП Семерюк Д.В.", "vat_rate": 22},
        "2 ТЛВ склад": {"organization": "ИП Терещенко Л.В.", "vat_rate": 5},
    },
    # Маппинг GUID склада из rests.xml -> имя склада из storages.xml
    "WAREHOUSE_NAME_BY_ID": {
        "8f06f4f1-b3f0-11ea-81c3-00155d3cae02": "1 СДВ склад",
        "7aec9712-7825-11f0-8fa2-fa163ea88911": "№1 АНГАР Cosmo",
        "37985d34-e784-11ef-9a90-fa163ea88911": "Intex ОСНОВНОЙ",
        "b41f7acc-58e5-11f0-90b3-fa163ea88911": "2 ТЛВ склад",
    },
    # Значения по умолчанию (используются если vat_rate не задан у варианта)
    "DEFAULT_VAT_RATE": 22,
    "DEFAULT_ORGANIZATION": "ИП Семерюк Д.В.",
    "DEFAULT_WAREHOUSE": "1 СДВ склад",
    # Соглашение и действие строки — фиксированные значения
    "DEFAULT_AGREEMENT": "Стандартное",
    "DEFAULT_ITEM_ACTION": "Резервировать",
    # Маппинг роли покупателя → вид цены в 1С
    "PRICE_TYPE_BY_ROLE": {
        "retail": "РРЦ",
        "wholesale_level1": "Опт 1 (300-600 тыс.руб в квартал)",
        "wholesale_level2": "Опт 2 (150-300 тыс.руб в квартал)",
        "wholesale_level3": "Опт 3 (50-150 тыс.руб в квартал)",
        "wholesale_level4": "Опт 4 (до 50 тыс.руб в квартал)",
        "trainer": "Тренерская",
        "federation_rep": "Партнер",
        "admin": "РРЦ",
    },
    "PRICE_TYPE_ID_BY_NAME": {
        "РРЦ": "3d1482c4-bd77-11e4-afc8-20cf3073dde3",
        "Опт 1 (300-600 тыс.руб в квартал)": "90d2c899-b3f2-11ea-81c3-00155d3cae02",
        "Опт 2 (150-300 тыс.руб в квартал)": "a91bdb02-b3f2-11ea-81c3-00155d3cae02",
        "Опт 3 (50-150 тыс.руб в квартал)": "c05f0e2b-b3f2-11ea-81c3-00155d3cae02",
        "Опт 4 (до 50 тыс.руб в квартал)": "4c1962d2-f8ed-11eb-81f3-00155d3cae02",
        "Тренерская": "b86fb8c5-ea2d-11eb-81f3-00155d3cae02",
        "МРЦ": "37c47a93-e1b8-11ec-a301-04421a23d8e8",
    },
    "DEFAULT_PRICE_TYPE": "РРЦ",
}

# Тип первичного ключа по умолчанию
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"

# Настройки документации API с drf-spectacular
SPECTACULAR_SETTINGS = {
    "TITLE": "OPTISPORT API",
    "DESCRIPTION": "RESTful API для B2B/B2C платформы спортивных товаров OPTISPORT",
    "VERSION": "1.0.0",
    "SERVE_INCLUDE_SCHEMA": False,
    "SCHEMA_PATH_PREFIX": "/api/v1",
    "SCHEMA_PATH_PREFIX_TRIM": True,
    "COMPONENT_SPLIT_REQUEST": True,
    "SORT_OPERATIONS": False,
    "ENABLE_DJANGO_DEPLOY_CHECK": False,
    "DISABLE_ERRORS_AND_WARNINGS": True,
    # OpenAPI 3.1 настройки согласно architecture.md
    "OAS_VERSION": "3.1.0",
    "SCHEMA_COERCE_METHOD_NAMES": {
        "retrieve": "get",
        "list": "list",
        "create": "create",
        "update": "update",
        "partial_update": "partial_update",
        "destroy": "delete",
    },
    "SWAGGER_UI_SETTINGS": {
        "deepLinking": True,
        "persistAuthorization": True,
        "displayOperationId": True,
        "docExpansion": "list",
        "filter": True,
        "showExtensions": True,
        "showCommonExtensions": True,
    },
    "REDOC_UI_SETTINGS": {
        "nativeScrollbars": True,
        "theme": {"colors": {"primary": {"main": "#1976d2"}}},
        "expandResponses": "200,201",
        "jsonSampleExpandLevel": 2,
    },
    "AUTHENTICATION_WHITELIST": [
        "rest_framework_simplejwt.authentication.JWTAuthentication",
    ],
    "SERVE_AUTHENTICATION": [
        "rest_framework_simplejwt.authentication.JWTAuthentication",
    ],
    "POSTPROCESSING_HOOKS": ["drf_spectacular.hooks.postprocess_schema_enums"],
    "ENUM_NAME_OVERRIDES": {
        "ValidationErrorEnum": "drf_spectacular.utils.validation_error_enum_class",
        # Своё имя: общее `KindEnum` при втором поле `kind` переименовалось бы в хэш.
        "SiteEventKindEnum": "apps.banners.serializers.SITE_EVENT_KIND_CHOICES",
        # Поле `problem` отказа `cart_items_unavailable`: без своего имени — общее `ProblemEnum`.
        "CartItemProblemEnum": "apps.cart.item_problems.CART_ITEM_PROBLEM_CHOICES",
    },
    "TAGS": [
        {"name": "Authentication", "description": "Аутентификация и JWT токены"},
        {"name": "Users", "description": "Управление пользователями и профилями"},
        {
            "name": "Products",
            "description": "Каталог товаров и управление ассортиментом",
        },
        {"name": "Cart", "description": "Корзина покупок"},
        {"name": "Orders", "description": "Управление заказами и их статусами"},
        {"name": "Bonuses", "description": "Бонусная программа для тренеров"},
        {"name": "Search", "description": "Поиск и фильтрация товаров"},
        {"name": "System", "description": "Системные эндпоинты для мониторинга"},
        {"name": "Webhooks", "description": "Уведомления от внешних сервисов"},
    ],
    "SERVERS": [
        {"url": "http://127.0.0.1:8001", "description": "Development server"},
        {"url": "https://optisport.ru", "description": "Production server"},
    ],
    # OpenAPI 3.1 Extensions для будущих webhooks (ЮКасса)
    "EXTENSIONS_INFO": {
        "x-logo": {
            "url": "https://optisport.ru/static/logo.png",
            "altText": "OPTISPORT API",
        }
    },
}

# Настройки для разрешения конфликтов синхронизации (Story 3.2.2)
CONFLICT_NOTIFICATION_EMAIL = config("CONFLICT_NOTIFICATION_EMAIL", default="admin@optisport.ru")

# ============================================================================
# Email Configuration (Story 29.3)
# ============================================================================

# Email backend: console для development, smtp для production
# В development это переопределяется в development.py на console backend
EMAIL_BACKEND = config("EMAIL_BACKEND", default="django.core.mail.backends.smtp.EmailBackend")

# SMTP сервер настройки
EMAIL_HOST = config("EMAIL_HOST", default="smtp.yandex.ru")
EMAIL_PORT = config("EMAIL_PORT", default=587, cast=int)
EMAIL_USE_TLS = config("EMAIL_USE_TLS", default=True, cast=bool)
EMAIL_USE_SSL = config("EMAIL_USE_SSL", default=False, cast=bool)

# Credentials для SMTP (из .env файла)
EMAIL_HOST_USER = config("EMAIL_HOST_USER", default="")
EMAIL_HOST_PASSWORD = config("EMAIL_HOST_PASSWORD", default="")

# Адрес отправителя по умолчанию
DEFAULT_FROM_EMAIL = config("DEFAULT_FROM_EMAIL", default="noreply@optisport.ru")
SERVER_EMAIL = config("SERVER_EMAIL", default=DEFAULT_FROM_EMAIL)

# Рассылка новостей и статей блога подписчикам (Newsletter) через тот же SMTP.
# Яндекс 360 по SMTP пропускает 300 получателей в сутки на ящик и при превышении
# блокирует отправку на 24 часа; на ту же квоту noreply@ живут письма о заказах.
# Потолок — число доставок `sent` за последние 24 часа по всем рассылкам.
NEWSLETTER_SEND_INTERVAL_SECONDS = config("NEWSLETTER_SEND_INTERVAL_SECONDS", default=2, cast=float)
NEWSLETTER_DAILY_CAP = config("NEWSLETTER_DAILY_CAP", default=150, cast=int)
# Срок автодосылки в днях от запуска рассылки сотрудником: не ушедшие за него
# письма отменяются (`expired`), повторный запуск возвращает их с новым сроком.
NEWSLETTER_RESEND_DAYS = config("NEWSLETTER_RESEND_DAYS", default=3, cast=int)

# Парсинг списка администраторов из ADMIN_EMAILS
# Формат: "Admin Name <admin@example.com>,Another Admin <admin2@example.com>"
# или просто: "admin@example.com,admin2@example.com"
_admin_emails_raw = config("ADMIN_EMAILS", default="", cast=Csv())
ADMINS = [("Admin", email.strip()) for email in _admin_emails_raw if email.strip()]

# Менеджеры получают уведомления о битых ссылках (404)
MANAGERS = ADMINS

# ============================================================================
# Logging Configuration (Story 13.2 - NFR8)
# ============================================================================

LOGS_DIR = BASE_DIR / "logs"

# Создаём директорию логов безопасно
try:
    LOGS_DIR.mkdir(exist_ok=True)
    _base_file_logging_available = LOGS_DIR.exists() and os.access(str(LOGS_DIR), os.W_OK)
except (OSError, PermissionError):
    _base_file_logging_available = False

# Базовые handlers (всегда доступны)
_base_handlers = {
    "console": {
        "level": "INFO",
        "class": "logging.StreamHandler",
        "formatter": "simple",
    },
}

# Добавляем файловые handlers только если директория доступна
if _base_file_logging_available:
    _base_handlers["import_file"] = {
        "level": "INFO",
        "class": "logging.handlers.RotatingFileHandler",
        "filename": str(LOGS_DIR / "import_products.log"),
        "maxBytes": 10 * 1024 * 1024,  # type: ignore[dict-item]
        "backupCount": 5,  # type: ignore[dict-item]
        "formatter": "verbose",
        "encoding": "utf-8",
    }
    _base_handlers["error_file"] = {
        "level": "ERROR",
        "class": "logging.handlers.RotatingFileHandler",
        "filename": str(LOGS_DIR / "errors.log"),
        "maxBytes": 10 * 1024 * 1024,  # type: ignore[dict-item]
        "backupCount": 5,  # type: ignore[dict-item]
        "formatter": "verbose",
        "encoding": "utf-8",
    }

# Определяем loggers в зависимости от доступности файлового логирования
_import_handlers = ["import_file", "console"] if _base_file_logging_available else ["console"]
_products_handlers = ["console", "error_file"] if _base_file_logging_available else ["console"]

LOGGING = {
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {
        "verbose": {
            "format": "[{asctime}] {levelname} {name} [{module}:{lineno}] {message}",
            "style": "{",
            "datefmt": "%Y-%m-%d %H:%M:%S",
        },
        "simple": {
            "format": "[{asctime}] {levelname} {message}",
            "style": "{",
            "datefmt": "%H:%M:%S",
        },
    },
    "handlers": _base_handlers,
    "loggers": {
        "django": {
            "handlers": ["console"],
            "level": "INFO",
            "propagate": True,
        },
        "import_products": {
            "handlers": _import_handlers,
            "level": "INFO",
            "propagate": False,
        },
        "apps.products": {
            "handlers": _products_handlers,
            "level": "INFO",
            "propagate": False,
        },
        # Обмен с 1С: итоги `[INFO MODE]`, `[BUS ORDERS]`, `[Task …]` пишутся INFO.
        # propagate=False — без дубля через root (Celery с `-l info` вешает на root свой хендлер).
        "apps.integrations": {
            "handlers": ["console"],
            "level": "INFO",
            "propagate": False,
        },
    },
    "root": {
        "handlers": ["console"],
        "level": "WARNING",
    },
}

# Banner limits (Story 32.4)
MARKETING_BANNER_LIMIT = 5
HERO_BANNER_LIMIT = 10

# ============================================================================
# Site URL Configuration (Story 29.4)
# ============================================================================

# URL сайта для использования в email templates и ссылках
SITE_URL = config("SITE_URL", default="http://localhost:3000")

# ============================================================================
# Frontend revalidation (ISR cache invalidation)
# ============================================================================
FRONTEND_INTERNAL_URL = config("FRONTEND_INTERNAL_URL", default="")
REVALIDATE_SECRET = config("REVALIDATE_SECRET", default="")

# ============================================================================
# Настройки безопасности (переопределяются в продакшене)
# ============================================================================

SECURE_BROWSER_XSS_FILTER = True
SECURE_CONTENT_TYPE_NOSNIFF = True
X_FRAME_OPTIONS = "DENY"
# HSTS: единственный источник — nginx (стори 41.5).
# Django выставлял `max-age=31536000; includeSubDomains; preload` на /api/ и
# /admin/, nginx — свой заголовок на всём остальном: два источника с разными
# значениями на одном домене. Оставлен nginx, потому что он покрывает и
# статику, и HTML, которых Django не отдаёт. `includeSubDomains` и `preload`
# сняты сознательно: это запись в браузере на год, которую снятием заголовка
# не отозвать, а веб-поддоменов кроме www у домена нет.
# `manage.py check --deploy` будет отдавать W004 — это ожидаемо.
SECURE_HSTS_SECONDS = 0
SECURE_HSTS_INCLUDE_SUBDOMAINS = False
SECURE_HSTS_PRELOAD = False
