"""
Артикул везде тот же, что на странице товара (spec-article-from-product).

Покупатель и менеджер видят `Product.article`. Служебный код `ProductVariant.sku`
остаётся только в админке. Пустой артикул не подменяется кодом.
"""

from __future__ import annotations

import importlib
import logging
from decimal import Decimal
from typing import Any

import pytest
from django.apps import apps as django_apps
from django.contrib import admin
from django.contrib.admin.helpers import AdminReadonlyField
from django.test import RequestFactory
from django.urls import reverse
from rest_framework.test import APIClient

from apps.cart.admin import CartItemAdmin
from apps.cart.models import Cart, CartItem
from apps.orders.admin import OrderItemInline
from apps.orders.models import Order, OrderItem
from apps.products.admin import ProductAdmin, ProductVariantAdmin
from apps.products.factories import ProductFactory, ProductVariantFactory
from apps.products.models import ProductVariant
from apps.users.models import Favorite, User
from tests.conftest import get_unique_suffix

pytestmark = [pytest.mark.integration, pytest.mark.django_db]

migration = importlib.import_module("apps.orders.migrations.0021_order_item_sku_from_product_article")


def make_variant(article: str, **overrides: Any) -> ProductVariant:
    """Вариант, чей служебный код заведомо отличается от артикула товара."""
    product = ProductFactory(name=f"Защита {get_unique_suffix()}", article=article, create_variant=False)
    params: dict[str, Any] = {
        "product": product,
        "sku": f"SKU-SERVICE-{get_unique_suffix()}",
        "retail_price": Decimal("100.00"),
        "stock_quantity": 10,
        "reserved_quantity": 0,
        "size_value": "S",
        "color_name": "Красный",
    }
    params.update(overrides)
    return ProductVariantFactory(**params)


def make_user(**extra: Any) -> User:
    return User.objects.create_user(
        email=f"article_{get_unique_suffix()}@example.com", password="StrongPassword123!", **extra
    )


def make_order_item(variant: ProductVariant, **overrides: Any) -> OrderItem:
    order = Order.objects.create(
        user=make_user(),
        total_amount=Decimal("100.00"),
        delivery_address="г. Москва, ул. Тестовая, д. 1",
        delivery_method="courier",
        payment_method="card",
    )
    params: dict[str, Any] = {
        "order": order,
        "product": variant.product,
        "variant": variant,
        "quantity": 1,
        "unit_price": Decimal("100.00"),
    }
    params.update(overrides)
    return OrderItem.objects.create(**params)


class TestBuyerSees:
    """Корзина, заказ и избранное отдают артикул товара."""

    @pytest.mark.parametrize("article", ["BBS340", ""])
    def test_cart_and_new_order(self, article):
        variant = make_variant(article)
        user = make_user(role="retail", customer_code="04699")
        cart = Cart.objects.create(user=user)
        CartItem.objects.create(cart=cart, variant=variant, quantity=1, price_snapshot=Decimal("100.00"))
        client = APIClient()
        client.force_authenticate(user=user)

        [cart_item] = client.get(reverse("cart:cart-list")).json()["items"]
        response = client.post(
            reverse("orders:order-list"),
            {
                "delivery_address": "г. Москва, ул. Тестовая, д. 1",
                "delivery_method": "courier",
                "payment_method": "card",
            },
        )

        assert cart_item["variant"]["sku"] == article
        assert response.status_code == 201, response.content
        assert [item["product_sku"] for item in response.json()["items"]] == [article]
        assert list(OrderItem.objects.filter(variant=variant).values_list("product_sku", flat=True)) == [article]

    @pytest.mark.parametrize(
        ("article", "variant_active"),
        [("BBS340", True), ("BBS340", False), ("", True)],
        ids=["артикул задан", "без активных вариантов", "артикул пуст"],
    )
    def test_favorites(self, article, variant_active):
        variant = make_variant(article, is_active=variant_active)
        user = make_user()
        Favorite.objects.create(user=user, product=variant.product)
        client = APIClient()
        client.force_authenticate(user=user)

        body = client.get(reverse("users:favorite-list")).json()
        [favorite] = body["results"] if isinstance(body, dict) else body

        assert favorite["product_sku"] == article
        assert favorite["is_available"] is variant_active


class TestOrderAdminWithEmptyArticle:
    def test_inline_saves_without_required_field_error(self):
        item = make_order_item(make_variant(""))
        request = RequestFactory().post("/")
        request.user = User.objects.create_superuser(email=f"admin_{get_unique_suffix()}@example.com", password="x")
        formset_class = OrderItemInline(Order, admin.site).get_formset(request, item.order)
        prefix = formset_class.get_default_prefix()
        data = {
            f"{prefix}-TOTAL_FORMS": "1",
            f"{prefix}-INITIAL_FORMS": "1",
            f"{prefix}-MIN_NUM_FORMS": "0",
            f"{prefix}-MAX_NUM_FORMS": "1000",
            f"{prefix}-0-id": str(item.pk),
            f"{prefix}-0-order": str(item.order_id),
            f"{prefix}-0-product_name": item.product_name,
            f"{prefix}-0-product_sku": "",
            f"{prefix}-0-quantity": "3",
            f"{prefix}-0-unit_price": "100.00",
        }

        formset = formset_class(data, instance=item.order, prefix=prefix)

        assert item.product_sku == ""
        assert formset.is_valid(), formset.errors
        formset.save()
        item.refresh_from_db()
        assert (item.product_sku, item.quantity) == ("", 3)


class TestDataMigration:
    """`orders/0021`: служебный код в оформленных заказах заменяется артикулом товара."""

    def test_replaces_codes_logs_and_is_idempotent(self, caplog, monkeypatch):
        monkeypatch.setattr(migration, "BATCH_SIZE", 1)  # проход по нескольким пакетам
        filled = make_variant("BBS340")
        empty = make_variant("")
        filled_item = make_order_item(filled, product_sku=filled.sku)
        empty_item = make_order_item(empty, product_sku=empty.sku)
        without_variant = make_order_item(filled, product_sku="SKU-DELETED")
        OrderItem.objects.filter(pk=without_variant.pk).update(variant=None)

        with caplog.at_level(logging.WARNING, logger=migration.logger.name):
            migration.set_product_article(django_apps, None)

        for item, expected in ((filled_item, "BBS340"), (empty_item, ""), (without_variant, "BBS340")):
            item.refresh_from_db()
            assert item.product_sku == expected
        assert f"order_items pk={filled_item.pk}: '{filled.sku}' → 'BBS340'" in caplog.messages
        assert f"order_items pk={empty_item.pk}: '{empty.sku}' → ''" in caplog.messages
        assert f"order_items pk={without_variant.pk}: 'SKU-DELETED' → 'BBS340'" in caplog.messages
        # WARNING: INFO root-логгер прода отбрасывает
        assert {record.levelno for record in caplog.records} == {logging.WARNING}

        caplog.clear()
        with caplog.at_level(logging.WARNING, logger=migration.logger.name):
            migration.set_product_article(django_apps, None)

        assert caplog.messages == ["order_items: артикул товара записан в 0 позиций"]


class TestAdmin:
    """Товары, варианты и корзины в админке показывают артикул и ищут по нему."""

    @pytest.fixture
    def admin_client(self, client):
        client.force_login(
            User.objects.create_superuser(email=f"admin_{get_unique_suffix()}@example.com", password="x")
        )
        return client

    @staticmethod
    def found(client, url_name: str, query: str) -> list[int]:
        response = client.get(reverse(url_name), {"q": query})
        assert response.status_code == 200
        return [obj.pk for obj in response.context["cl"].result_list]

    @staticmethod
    def readonly_values(response) -> dict[str, str]:
        """Поля формы изменения «только чтение»: имя → показанное значение."""
        return {
            field.field["name"]: str(field.contents())
            for fieldset in response.context["adminform"]
            for line in fieldset
            for field in line
            if isinstance(field, AdminReadonlyField)
        }

    def test_products(self, admin_client):
        variant = make_variant("BBS340")
        make_variant("OTHER-1")

        changelist = admin_client.get(reverse("admin:products_product_changelist"), {"q": "BBS340"})
        change = admin_client.get(reverse("admin:products_product_change", args=[variant.product_id]))

        assert self.found(admin_client, "admin:products_product_changelist", "BBS340") == [variant.product_id]
        assert '<td class="field-article_display">BBS340</td>' in changelist.content.decode()
        assert self.readonly_values(change)["article_display"] == "BBS340"
        form = change.context["adminform"].form
        assert "article" not in form.fields  # только чтение: артикул задаёт импорт 1С

    def test_variants(self, admin_client):
        variant = make_variant("BBS340")
        make_variant("OTHER-1")
        url = "admin:products_productvariant_changelist"

        changelist = admin_client.get(reverse(url), {"q": "BBS340"}).content.decode()
        change = admin_client.get(reverse("admin:products_productvariant_change", args=[variant.pk]))

        assert self.found(admin_client, url, "BBS340") == [variant.pk]
        assert self.found(admin_client, url, variant.sku) == [variant.pk]
        change_url = reverse("admin:products_productvariant_change", args=[variant.pk])
        assert f'<th class="field-article_display"><a href="{change_url}' in changelist
        assert "field-sku" not in changelist
        assert self.readonly_values(change)["article_display"] == "BBS340"
        assert "Служебный код варианта" in change.content.decode()
        assert "article" not in change.context["adminform"].form.fields

    @pytest.mark.parametrize(
        ("url_name", "admin_class", "pk_attr"),
        [
            ("admin:products_productvariant_changelist", ProductVariantAdmin, "pk"),
            ("admin:products_product_changelist", ProductAdmin, "product_id"),
        ],
        ids=["варианты", "товары"],
    )
    def test_sorted_by_article(self, admin_client, url_name, admin_class, pk_attr):
        second = make_variant("B-2")
        first = make_variant("A-1")
        ascending = [getattr(first, pk_attr), getattr(second, pk_attr)]
        # Индекс 0 в changelist — action_checkbox, поэтому номер колонки = позиция в list_display с 1
        column = admin_class.list_display.index("article_display") + 1

        # Оба направления: порядок по умолчанию может совпасть только с одним из них
        for order, expected in ((str(column), ascending), (f"-{column}", ascending[::-1])):
            response = admin_client.get(reverse(url_name), {"o": order})

            assert [obj.pk for obj in response.context["cl"].result_list] == expected, order

    def test_variant_add_form_without_product(self, admin_client):
        response = admin_client.get(reverse("admin:products_productvariant_add"))

        assert response.status_code == 200

    def test_empty_article_is_dash(self, admin_client):
        make_variant("")

        for url_name in ("admin:products_product_changelist", "admin:products_productvariant_changelist"):
            content = admin_client.get(reverse(url_name)).content.decode()
            assert 'field-article_display">' in content
            assert "—" in content.split('field-article_display">', 1)[1].split("</t", 1)[0]

    def test_cart_items(self, admin_client):
        variant = make_variant("BBS340")
        cart = Cart.objects.create(user=make_user())
        item = CartItem.objects.create(cart=cart, variant=variant, quantity=1, price_snapshot=Decimal("100.00"))

        label = CartItemAdmin(CartItem, admin.site).variant_display(item)

        assert label == f"{variant.product.name} - BBS340 (S, Красный)"
        # Заголовок элемента корзины в админке и её истории
        assert str(item) == f"{label} x1 в корзине"
        assert self.found(admin_client, "admin:cart_cartitem_changelist", "BBS340") == [item.pk]
        assert self.found(admin_client, "admin:cart_cartitem_changelist", variant.sku) == [item.pk]
