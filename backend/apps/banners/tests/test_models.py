"""
Тесты модели Banner — Story 32.1: Database and Admin Updates

Покрытие:
- AC1: type поле (HERO/MARKETING), null=False, default=HERO
- AC2: Admin-валидация (image обязательна для Marketing)
- AC3: Cache invalidation
- 9-2: Temporal unit tests — start_date/end_date с мокированным временем
"""

from datetime import timedelta
from unittest.mock import patch

import pytest
from django.core.exceptions import NON_FIELD_ERRORS, ValidationError
from django.db import IntegrityError
from django.db.models import Q
from django.utils import timezone

from apps.banners.factories import AdvertisementBannerFactory, BannerFactory, generate_test_image
from apps.banners.models import Banner, is_safe_internal_cta_link


@pytest.mark.unit
class TestIsSafeInternalCtaLink:
    """Pure unit tests for is_safe_internal_cta_link — no DB required."""

    def test_blocks_backslash_in_path(self):
        """Обратный слеш в пути должен быть заблокирован."""
        assert is_safe_internal_cta_link("/catalog\\..\\admin") is False

    def test_blocks_unc_path(self):
        """UNC-путь (\\\\server\\share) должен быть заблокирован."""
        assert is_safe_internal_cta_link("\\\\server\\share") is False

    def test_allows_normal_internal_path(self):
        """Обычный внутренний путь должен быть разрешён."""
        assert is_safe_internal_cta_link("/catalog?sale=summer") is True

    def test_blocks_protocol_relative(self):
        """Protocol-relative URL должен быть заблокирован."""
        assert is_safe_internal_cta_link("//evil.com") is False

    def test_blocks_javascript_scheme(self):
        """javascript: протокол должен быть заблокирован."""
        assert is_safe_internal_cta_link("javascript:alert(1)") is False


@pytest.mark.integration
@pytest.mark.django_db
class TestBannerTypeField:
    """AC1: Banner model has a 'type' field with choices HERO and MARKETING."""

    def test_type_field_exists(self):
        """type поле существует на модели."""
        banner = BannerFactory()
        assert hasattr(banner, "type")

    def test_type_choices_hero(self):
        """BannerType.HERO === 'hero'."""
        assert Banner.BannerType.HERO.value == "hero"

    def test_type_choices_marketing(self):
        """BannerType.MARKETING === 'marketing'."""
        assert Banner.BannerType.MARKETING.value == "marketing"

    def test_type_choices_labels(self):
        """Choices содержат корректные label."""
        choices_dict = dict(Banner.BannerType.choices)
        assert "hero" in choices_dict
        assert "marketing" in choices_dict

    def test_default_type_is_hero(self):
        """Новый баннер создаётся с type=HERO по умолчанию."""
        banner = BannerFactory()
        assert banner.type == Banner.BannerType.HERO

    def test_create_marketing_banner(self):
        """Можно создать баннер с type=MARKETING."""
        banner = BannerFactory(type=Banner.BannerType.MARKETING)
        assert banner.type == Banner.BannerType.MARKETING

    def test_type_field_not_nullable(self):
        """AC1: type поле non-nullable (null=False) на уровне БД."""
        field = Banner._meta.get_field("type")
        assert field.null is False

    def test_type_field_not_blank(self):
        """type поле не может быть пустым."""
        field = Banner._meta.get_field("type")
        assert field.blank is False

    def test_image_field_optional(self):
        """image поле имеет blank=True (AC: optional for Hero)."""
        field = Banner._meta.get_field("image")
        assert field.blank is True

    def test_cta_text_field_optional(self):
        """cta_text поле имеет blank=True."""
        field = Banner._meta.get_field("cta_text")
        assert field.blank is True

    def test_type_field_max_length(self):
        """type поле max_length=20."""
        field = Banner._meta.get_field("type")
        assert field.max_length == 20

    def test_type_persists_after_save(self):
        """type сохраняется и загружается из БД корректно."""
        banner = BannerFactory(type=Banner.BannerType.MARKETING)
        banner_from_db = Banner.objects.get(pk=banner.pk)
        assert banner_from_db.type == Banner.BannerType.MARKETING

    def test_existing_banners_have_hero_type(self):
        """Дефолтное значение type=HERO для новых записей."""
        banner = BannerFactory()
        banner.refresh_from_db()
        assert banner.type == Banner.BannerType.HERO


@pytest.mark.integration
@pytest.mark.django_db
class TestBannerSaveCallsFullClean:
    """5-4: save() вызывает full_clean() для валидации на уровне модели."""

    def test_save_marketing_without_image_raises_error(self):
        """save() Marketing баннера без image должен вызвать ValidationError."""
        banner = Banner(
            title="Test Marketing",
            subtitle="Test",
            cta_link="/test",
            type=Banner.BannerType.MARKETING,
        )
        with pytest.raises(ValidationError) as exc_info:
            banner.save()
        assert "image" in exc_info.value.message_dict

    def test_save_hero_without_image_succeeds(self):
        """save() Hero баннера без image проходит (image optional для Hero)."""
        banner = Banner(
            title="Test Hero",
            subtitle="Test",
            cta_link="/test",
            type=Banner.BannerType.HERO,
        )
        banner.save()
        assert banner.pk is not None

    @pytest.mark.parametrize(
        "unsafe_cta_link",
        [
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "vbscript:MsgBox(1)",
            "https://evil.com/phishing",
            "//evil.com/phishing",
            "catalog/no-leading-slash",
            "   ",
            "/catalog\\..\\admin",
            "\\\\server\\share",
        ],
    )
    def test_save_with_unsafe_cta_link_raises_error(self, unsafe_cta_link):
        """save() должен блокировать небезопасные и внешние cta_link."""
        banner = Banner(
            title="Unsafe CTA",
            subtitle="Test",
            cta_link=unsafe_cta_link,
            type=Banner.BannerType.HERO,
        )

        with pytest.raises(ValidationError) as exc_info:
            banner.save()

        assert "cta_link" in exc_info.value.message_dict

    def test_save_trims_safe_internal_cta_link(self):
        """safe cta_link с пробелами нормализуется через trim перед сохранением."""
        banner = Banner(
            title="Trim CTA",
            subtitle="Test",
            cta_link="   /catalog?sale=summer   ",
            type=Banner.BannerType.HERO,
        )

        banner.save()
        banner.refresh_from_db()

        assert banner.cta_link == "/catalog?sale=summer"

    def test_save_marketing_with_image_succeeds(self):
        """save() Marketing баннера с image проходит."""
        banner = Banner(
            title="Test Marketing OK",
            subtitle="Test",
            cta_link="/test",
            type=Banner.BannerType.MARKETING,
            image=generate_test_image(),
        )
        banner.save()
        assert banner.pk is not None


@pytest.mark.integration
@pytest.mark.django_db
class TestIsScheduledActive:
    """9-2: is_scheduled_active учитывает start_date/end_date с мокированным временем."""

    def test_active_no_dates(self):
        """Активный баннер без дат — is_scheduled_active=True."""
        banner = BannerFactory(is_active=True, start_date=None, end_date=None)
        assert banner.is_scheduled_active is True

    def test_inactive_banner(self):
        """Неактивный баннер — is_scheduled_active=False."""
        banner = BannerFactory(is_active=False, start_date=None, end_date=None)
        assert banner.is_scheduled_active is False

    def test_before_start_date(self):
        """Баннер до start_date — is_scheduled_active=False."""
        now = timezone.now()
        future = now + timedelta(hours=1)
        banner = BannerFactory(is_active=True, start_date=future, end_date=None)
        with patch("apps.banners.models.timezone.now", return_value=now):
            assert banner.is_scheduled_active is False

    def test_after_start_date(self):
        """Баннер после start_date — is_scheduled_active=True."""
        now = timezone.now()
        past = now - timedelta(hours=1)
        banner = BannerFactory(is_active=True, start_date=past, end_date=None)
        with patch("apps.banners.models.timezone.now", return_value=now):
            assert banner.is_scheduled_active is True

    def test_after_end_date(self):
        """Баннер после end_date — is_scheduled_active=False."""
        now = timezone.now()
        past_end = now - timedelta(hours=1)
        banner = BannerFactory(is_active=True, start_date=None, end_date=past_end)
        with patch("apps.banners.models.timezone.now", return_value=now):
            assert banner.is_scheduled_active is False

    def test_before_end_date(self):
        """Баннер до end_date — is_scheduled_active=True."""
        now = timezone.now()
        future_end = now + timedelta(hours=1)
        banner = BannerFactory(is_active=True, start_date=None, end_date=future_end)
        with patch("apps.banners.models.timezone.now", return_value=now):
            assert banner.is_scheduled_active is True

    def test_within_date_range(self):
        """Баннер в пределах start_date..end_date — is_scheduled_active=True."""
        now = timezone.now()
        banner = BannerFactory(
            is_active=True,
            start_date=now - timedelta(hours=1),
            end_date=now + timedelta(hours=1),
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            assert banner.is_scheduled_active is True

    def test_outside_date_range(self):
        """Баннер вне диапазона (now после end_date) — is_scheduled_active=False."""
        now = timezone.now()
        banner = BannerFactory(
            is_active=True,
            start_date=now - timedelta(days=10),
            end_date=now - timedelta(days=1),
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            assert banner.is_scheduled_active is False


@pytest.mark.integration
@pytest.mark.django_db
class TestGetForUserTemporalFiltering:
    """9-2: get_for_user корректно фильтрует по start_date/end_date."""

    def test_excludes_future_banners(self):
        """Баннер с start_date в будущем — не в queryset."""
        now = timezone.now()
        BannerFactory(
            is_active=True,
            show_to_guests=True,
            start_date=now + timedelta(hours=1),
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            qs = Banner.get_for_user(None)
            assert qs.count() == 0

    def test_excludes_expired_banners(self):
        """Баннер с end_date в прошлом — не в queryset."""
        now = timezone.now()
        BannerFactory(
            is_active=True,
            show_to_guests=True,
            end_date=now - timedelta(hours=1),
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            qs = Banner.get_for_user(None)
            assert qs.count() == 0

    def test_includes_active_within_range(self):
        """Баннер в пределах дат — в queryset."""
        now = timezone.now()
        BannerFactory(
            is_active=True,
            show_to_guests=True,
            start_date=now - timedelta(hours=1),
            end_date=now + timedelta(hours=1),
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            qs = Banner.get_for_user(None)
            assert qs.count() == 1

    def test_includes_banners_without_dates(self):
        """Баннер без дат — всегда в queryset (если активен)."""
        BannerFactory(
            is_active=True,
            show_to_guests=True,
            start_date=None,
            end_date=None,
        )
        qs = Banner.get_for_user(None)
        assert qs.count() == 1

    def test_transition_at_end_date_boundary(self):
        """Баннер с end_date ровно сейчас — ещё в queryset (end_date__gte=now)."""
        now = timezone.now()
        BannerFactory(
            is_active=True,
            show_to_guests=True,
            end_date=now,
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            qs = Banner.get_for_user(None)
            assert qs.count() == 1

    def test_transition_at_start_date_boundary(self):
        """Баннер с start_date ровно сейчас — в queryset (start_date__lte=now)."""
        now = timezone.now()
        BannerFactory(
            is_active=True,
            show_to_guests=True,
            start_date=now,
        )
        with patch("apps.banners.models.timezone.now", return_value=now):
            qs = Banner.get_for_user(None)
            assert qs.count() == 1


@pytest.mark.django_db
class TestBannerAdvertisementFields:
    """Маркировка рекламы: обязательность и формат реквизитов при is_advertisement=True."""

    def test_regular_banner_has_advertisement_disabled_by_default(self):
        """Обычный баннер создаётся без маркировки и с пустыми реквизитами."""
        banner = BannerFactory()
        assert banner.is_advertisement is False
        assert banner.advertiser_name == ""
        assert banner.advertiser_inn == ""
        assert banner.erid == ""

    def test_regular_banner_ignores_empty_requisites(self):
        """Пустые реквизиты не мешают сохранить нерекламный баннер."""
        banner = BannerFactory(is_advertisement=False, advertiser_name="", advertiser_inn="")
        banner.full_clean()  # не должно бросать

    def test_advertisement_banner_with_valid_requisites(self):
        """Рекламный баннер с корректными реквизитами сохраняется."""
        banner = AdvertisementBannerFactory()
        assert banner.is_advertisement is True
        assert banner.advertiser_inn == "7718933790"
        assert banner.advertiser_name

    def test_missing_advertiser_name_raises(self):
        """Пустое наименование рекламодателя блокирует сохранение."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(advertiser_name="")
        assert "advertiser_name" in exc.value.message_dict

    def test_missing_advertiser_inn_raises(self):
        """Пустой ИНН блокирует сохранение."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(advertiser_inn="")
        assert "advertiser_inn" in exc.value.message_dict

    @pytest.mark.parametrize("bad_inn", ["12345", "771893379", "77189337901", "abcdefghij"])
    def test_invalid_inn_format_raises(self, bad_inn):
        """ИНН неверной длины или с нецифровыми символами отклоняется."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(advertiser_inn=bad_inn)
        assert "advertiser_inn" in exc.value.message_dict

    @pytest.mark.parametrize("good_inn", ["7718933790", "771893379012"])
    def test_valid_inn_lengths_accepted(self, good_inn):
        """ИНН из 10 (юрлицо) и 12 (ИП/физлицо) цифр принимается."""
        banner = AdvertisementBannerFactory(advertiser_inn=good_inn)
        assert banner.advertiser_inn == good_inn

    def test_requisites_are_stripped(self):
        """Пробелы по краям реквизитов обрезаются при сохранении."""
        banner = AdvertisementBannerFactory(
            advertiser_name="  ООО Тест  ",
            advertiser_inn="  7718933790  ",
            erid="  2Vfnxabc  ",
        )
        assert banner.advertiser_name == "ООО Тест"
        assert banner.advertiser_inn == "7718933790"
        assert banner.erid == "2Vfnxabc"

    def test_erid_is_optional_for_advertisement(self):
        """Пустой ERID допустим — токен присваивается ОРД не всегда сразу."""
        banner = AdvertisementBannerFactory(erid="")
        assert banner.erid == ""
        assert banner.is_advertisement is True


@pytest.mark.django_db
class TestBannerAdvertisementTypeGuard:
    """Маркировка допустима только у маркетинговых баннеров."""

    def test_hero_banner_rejects_advertisement_flag(self):
        """Флаг на hero-баннере блокируется: метка там не рисуется, реклама была бы без маркировки."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(type=Banner.BannerType.HERO)
        assert "is_advertisement" in exc.value.message_dict

    def test_marketing_banner_accepts_advertisement_flag(self):
        """Маркетинговый баннер с маркировкой сохраняется штатно."""
        banner = AdvertisementBannerFactory(type=Banner.BannerType.MARKETING)
        assert banner.is_advertisement is True

    def test_hero_banner_without_flag_unaffected(self):
        """Обычный hero-баннер новой проверкой не затронут."""
        banner = BannerFactory(type=Banner.BannerType.HERO)
        assert banner.is_advertisement is False

    def test_inn_rejects_non_ascii_digits(self):
        """Арабо-индийские цифры не ИНН: класс задан как [0-9], а не через Unicode-aware шорткат."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(advertiser_inn="١٢٣٤٥٦٧٨٩٠")
        assert "advertiser_inn" in exc.value.message_dict

    def test_inn_longer_than_max_length_rejected(self):
        """ИНН длиннее 12 символов отклоняется (проверка max_length поля)."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(advertiser_inn="7718933790123")
        assert "advertiser_inn" in exc.value.message_dict

    def test_excluded_field_errors_routed_to_non_field(self):
        """Ошибка по полю вне формы уходит в NON_FIELD_ERRORS, а не роняет ModelForm."""
        banner = BannerFactory.build(
            type=Banner.BannerType.MARKETING,
            is_advertisement=True,
            advertiser_name="",
            advertiser_inn="",
        )
        with pytest.raises(ValidationError) as exc:
            banner.full_clean(exclude={"advertiser_name", "advertiser_inn", "image"})
        assert NON_FIELD_ERRORS in exc.value.message_dict
        assert "advertiser_name" not in exc.value.message_dict


@pytest.mark.django_db
class TestBannerEridInCtaLink:
    """Токен из поля «Токен ERID» сам подставляется в ссылку рекламного баннера."""

    @pytest.mark.parametrize(
        "link, expected",
        [
            ("/catalog", "/catalog?erid=NEW"),
            ("/catalog?brand=boybo", "/catalog?brand=boybo&erid=NEW"),
            ("/catalog?brand=boybo&erid=OLD", "/catalog?brand=boybo&erid=NEW"),
            ("/catalog?erid=OLD&brand=cosmoride&category=roliki", "/catalog?erid=NEW&brand=cosmoride&category=roliki"),
            ("/catalog?erid=OLD&brand=boybo&erid=OLDER", "/catalog?erid=NEW&brand=boybo"),
            ("/catalog?brand=boybo/?erid=OLD", "/catalog?brand=boybo&erid=NEW"),
            ("/catalog?brand=boybo&category=roliki/?erid=", "/catalog?brand=boybo&category=roliki&erid=NEW"),
            ("/catalog?search=%D0%BC%D1%8F%D1%87#top", "/catalog?search=%D0%BC%D1%8F%D1%87&erid=NEW#top"),
        ],
    )
    def test_erid_is_put_into_link(self, link, expected):
        banner = AdvertisementBannerFactory(cta_link=link, erid="NEW")
        banner.refresh_from_db()
        assert banner.cta_link == expected

    def test_changing_erid_updates_link(self):
        """Менеджер меняет только поле токена — ссылка обновляется следом."""
        banner = AdvertisementBannerFactory(cta_link="/catalog?brand=boybo", erid="OLD")
        banner.erid = "NEW"
        banner.save()
        banner.refresh_from_db()
        assert banner.cta_link == "/catalog?brand=boybo&erid=NEW"

    def test_clearing_erid_removes_it_from_link(self):
        banner = AdvertisementBannerFactory(cta_link="/catalog?brand=boybo", erid="OLD")
        banner.erid = ""
        banner.full_clean()  # как форма админки: clean() вызывается дважды
        banner.save()
        banner.refresh_from_db()
        assert banner.cta_link == "/catalog?brand=boybo"

    def test_empty_erid_keeps_handwritten_link_param(self):
        """Токен, вписанный только в ссылку, пустым полем не стирается."""
        banner = AdvertisementBannerFactory(cta_link="/catalog?erid=MANUAL", erid="")
        banner.save()
        assert banner.cta_link == "/catalog?erid=MANUAL"

    def test_regular_banner_link_untouched(self):
        banner = BannerFactory(cta_link="/catalog?erid=MANUAL", erid="OTHER")
        assert banner.cta_link == "/catalog?erid=MANUAL"

    def test_too_long_link_with_erid_raises(self):
        """Переполнение cta_link — ошибка формы, а не ошибка базы."""
        with pytest.raises(ValidationError) as exc:
            AdvertisementBannerFactory(cta_link="/" + "a" * 195, erid="NEWTOKEN")
        assert "cta_link" in exc.value.message_dict
