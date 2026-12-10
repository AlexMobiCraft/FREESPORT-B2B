"""
Направления экипировки (GH-461, часть A): модель, сид, фильтр каталога и API.
"""

from __future__ import annotations

import importlib
from decimal import Decimal

import pytest
from django.apps import apps as django_apps
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APIClient

from apps.products.factories import CategoryFactory, ProductDirectionFactory, ProductFactory, ProductVariantFactory
from apps.products.models import Category, Product, ProductDirection, direction_slug

seed_migration = importlib.import_module("apps.products.migrations.0064_seed_product_directions")

ISSUE_NAMES = [
    "Экипировка для бокса",
    "Экипировка для кикбоксинга",
    "Экипировка для каратэ",
    "Экипировка для дзюдо",
    "Экипировка для самбо",
    "Экипировка для ММА",
    "Экипировка для тхэквондо",
    "Экипировка для борьбы",
    "Экипировка для рукопашного боя",
]


def _product(*, in_stock: bool = True, is_active: bool = True, category: Category | None = None) -> Product:
    product = ProductFactory(is_active=is_active, category=category or CategoryFactory(), create_variant=False)
    ProductVariantFactory(
        product=product,
        stock_quantity=5 if in_stock else 0,
        retail_price=Decimal("1000"),
    )
    return product


class TestDirectionSlug:
    def test_function_gives_migration_literals(self):
        """Slug-литералы миграции равны результату функции, порядок и названия — как в issue."""
        names = [name for _, name, _ in seed_migration.DIRECTIONS]
        assert names == ISSUE_NAMES
        for slug, name, _ in seed_migration.DIRECTIONS:
            assert direction_slug(name) == slug
        assert [order for _, _, order in seed_migration.DIRECTIONS] == list(range(10, 100, 10))


@pytest.mark.django_db
class TestDirectionModel:
    def test_slug_set_once_and_kept_on_rename(self):
        direction = ProductDirection.objects.create(name="Экипировка для джиу-джитсу")
        assert direction.slug == "ekipirovka-dlja-dzhiu-dzhitsu"

        direction.name = "Экипировка для бразильского джиу-джитсу"
        direction.save()
        direction.refresh_from_db()
        assert direction.slug == "ekipirovka-dlja-dzhiu-dzhitsu"

    def test_long_name_slug_fits_with_suffix(self):
        """200 символов «щ» дают 600 символов транслитерации: база обрезается под суффикс."""
        name = "щ" * 200
        first = ProductDirection.objects.create(name=name)
        second = ProductDirection.objects.create(name="Щ" * 200)

        assert len(first.slug) <= 255 and not first.slug.endswith("-")
        assert second.slug == f"{first.slug}-1"
        assert len(second.slug) <= 255

    def test_colliding_slug_gets_suffix(self):
        ProductDirection.objects.filter(slug__startswith="ekipirovka-dlja-mma").delete()
        first = ProductDirection.objects.create(name="Экипировка для ММА")
        second = ProductDirection.objects.create(name="Экипировка для MMA")
        assert first.slug == "ekipirovka-dlja-mma"
        assert second.slug == "ekipirovka-dlja-mma-1"


@pytest.mark.django_db
class TestSeedMigration:
    def test_seed_creates_nine_by_constant_and_is_idempotent(self):
        # Записи data-миграции после первого transactional_db-теста стёрты — проверяем по константе
        ProductDirection.objects.all().delete()

        seed_migration.seed_directions(django_apps, None)
        seeded = list(ProductDirection.objects.order_by("sort_order").values_list("name", "slug", "is_active"))
        assert [name for name, _, _ in seeded] == ISSUE_NAMES
        assert [slug for _, slug, _ in seeded] == [slug for slug, _, _ in seed_migration.DIRECTIONS]
        assert all(is_active for _, _, is_active in seeded)
        assert not ProductDirection.objects.filter(products__isnull=False).exists()

        # Переименованное владельцем направление при повторном накате не задваивается
        ProductDirection.objects.filter(slug="ekipirovka-dlja-boksa").update(name="Всё для бокса")
        seed_migration.seed_directions(django_apps, None)
        assert ProductDirection.objects.count() == 9
        assert ProductDirection.objects.get(slug="ekipirovka-dlja-boksa").name == "Всё для бокса"

    def test_reverse_keeps_directions_with_marks(self):
        ProductDirection.objects.all().delete()
        seed_migration.seed_directions(django_apps, None)
        boxing = ProductDirection.objects.get(slug="ekipirovka-dlja-boksa")
        _product().directions.add(boxing)

        seed_migration.remove_directions(django_apps, None)

        assert list(ProductDirection.objects.values_list("slug", flat=True)) == ["ekipirovka-dlja-boksa"]


@pytest.mark.django_db
class TestCatalogDirectionFilter:
    @pytest.fixture
    def client(self):
        return APIClient()

    @pytest.fixture
    def url(self):
        return reverse("products:product-list")

    def _ids(self, response):
        assert response.status_code == status.HTTP_200_OK
        return [item["id"] for item in response.data["results"]]

    def test_product_in_three_directions_once_on_each_page(self, client, url):
        boxing, mma, wrestling = (ProductDirectionFactory() for _ in range(3))
        product = _product()
        product.directions.set([boxing, mma, wrestling])
        other = _product()

        for direction in (boxing, mma, wrestling):
            ids = self._ids(client.get(url, {"direction": direction.slug}))
            assert ids == [product.pk]
        assert other.pk in self._ids(client.get(url))

    def test_aggregates_not_distorted(self, client, url):
        """Подзапрос, а не JOIN: остаток — сумма по вариантам, без умножения на отметки."""
        boxing, mma = ProductDirectionFactory(), ProductDirectionFactory()
        product = _product()
        ProductVariantFactory(product=product, stock_quantity=7, retail_price=Decimal("500"))
        product.directions.set([boxing, mma])

        response = client.get(url, {"direction": boxing.slug, "ordering": "-total_stock"})
        assert self._ids(response) == [product.pk]
        assert response.data["count"] == 1

    def test_inactive_product_hidden_and_returns_with_marks(self, client, url):
        boxing = ProductDirectionFactory()
        product = _product(is_active=False)
        product.directions.add(boxing)

        assert self._ids(client.get(url, {"direction": boxing.slug})) == []

        product.is_active = True
        product.save(update_fields=["is_active"])
        assert self._ids(client.get(url, {"direction": boxing.slug})) == [product.pk]
        assert list(product.directions.all()) == [boxing]

    def test_hidden_direction_gives_empty_result(self, client, url):
        hidden = ProductDirectionFactory(is_active=False)
        _product().directions.add(hidden)

        assert self._ids(client.get(url, {"direction": hidden.slug})) == []

    def test_unknown_slug_gives_empty_result_not_404(self, client, url):
        _product()
        response = client.get(url, {"direction": "net-takogo"})
        assert self._ids(response) == []

    def test_empty_direction_param_ignored(self, client, url):
        product = _product()
        assert product.pk in self._ids(client.get(url, {"direction": ""}))

    def test_slug_compared_exactly(self, client, url):
        boxing = ProductDirectionFactory()
        _product().directions.add(boxing)
        assert self._ids(client.get(url, {"direction": boxing.slug.upper()})) == []


@pytest.mark.django_db
class TestDirectionsEndpoint:
    @pytest.fixture
    def client(self):
        return APIClient()

    @pytest.fixture
    def url(self):
        return reverse("products:direction-list")

    def test_lists_visible_directions_with_has_stock(self, client, url):
        in_stock = ProductDirectionFactory(sort_order=1)
        _product(in_stock=True).directions.add(in_stock)
        no_stock = ProductDirectionFactory(sort_order=2)
        _product(in_stock=False).directions.add(no_stock)
        # Товар в наличии, но выключен — не делает направление видимым
        _product(in_stock=True, is_active=False).directions.add(no_stock)

        response = client.get(url)

        assert response.status_code == status.HTTP_200_OK
        assert response.data == [
            {"id": in_stock.pk, "name": in_stock.name, "slug": in_stock.slug, "has_stock": True},
            {"id": no_stock.pk, "name": no_stock.name, "slug": no_stock.slug, "has_stock": False},
        ]

    def test_empty_and_hidden_not_listed(self, client, url):
        ProductDirectionFactory()  # пустое
        only_inactive = ProductDirectionFactory()
        _product(is_active=False).directions.add(only_inactive)
        hidden = ProductDirectionFactory(is_active=False)
        _product().directions.add(hidden)

        response = client.get(url)

        assert response.status_code == status.HTTP_200_OK
        assert response.data == []

    def test_product_in_several_directions_counted_in_each(self, client, url):
        boxing, mma = ProductDirectionFactory(sort_order=1), ProductDirectionFactory(sort_order=2)
        _product().directions.set([boxing, mma])

        slugs = [item["slug"] for item in client.get(url).data]
        assert slugs == [boxing.slug, mma.slug]


@pytest.mark.django_db
class TestVisibleDirections:
    @pytest.fixture
    def client(self):
        return APIClient()

    def test_narrowed_by_filters_ignoring_direction_and_category(self, client):
        url = reverse("products:product-visible-directions")
        category = CategoryFactory()
        boxing, mma = ProductDirectionFactory(), ProductDirectionFactory()
        _product(in_stock=True, category=category).directions.add(boxing)
        _product(in_stock=False).directions.add(mma)
        hidden = ProductDirectionFactory(is_active=False)
        _product().directions.add(hidden)

        response = client.get(url, {"in_stock": "true", "direction": mma.slug, "category_id": 999999})
        assert response.status_code == status.HTTP_200_OK
        assert response.data == {"direction_ids": [boxing.pk]}

        response = client.get(url)
        assert set(response.data["direction_ids"]) == {boxing.pk, mma.pk}

    def test_visible_categories_ignores_direction(self, client):
        url = reverse("products:product-visible-categories")
        boxing = ProductDirectionFactory()
        marked = _product()
        marked.directions.add(boxing)
        unmarked = _product()

        response = client.get(url, {"direction": boxing.slug})

        assert response.status_code == status.HTTP_200_OK
        assert {marked.category_id, unmarked.category_id} <= set(response.data["category_ids"])
