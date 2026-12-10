"""
Серверный контракт AC1 страницы товара (`spec-product-page-ssr-jwt-auth.md`).

VIP-клиент с действующим JWT и без сессии Django открывает страницу товара: SSR запрашивает
`GET /api/v1/products/{slug}/` с `Authorization: Bearer …`, а браузер с тем же токеном добавляет
показанный SKU в корзину (`POST /api/v1/cart/items/`). Цена SKU на странице — `current_price`
варианта из ответа о товаре; в корзине она должна совпасть с сохранённым `price_snapshot`.

Здесь настоящая JWT-аутентификация (не `force_authenticate`) и ни одной сессии Django: обе
стороны считают цену по одному Bearer. Ответ о товаре и снимок корзины не строятся из общего
мока — их считает backend, каждую своим кодом (сериализатор и `CartItemViewSet.perform_create`).
Браузерную сторону — что нажатие кнопки отправляет показанный SKU с тем же Bearer — проверяет
`frontend/src/components/product/__tests__/ProductPageClient.authFlow.test.tsx`.
"""

from decimal import Decimal

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from rest_framework_simplejwt.tokens import RefreshToken

from apps.cart.models import CartItem
from apps.products.models import Brand, Category, Product, ProductVariant
from tests.conftest import get_unique_suffix

pytestmark = [pytest.mark.integration, pytest.mark.django_db]

User = get_user_model()

RETAIL_PRICE = Decimal("1200.00")

# Цены SKU различаются: снимок не того SKU, что показан, дал бы другую сумму. У второго SKU
# акция ниже цены VIP — клиент платит меньшую из них, и это тоже часть контракта
SKU_PRICES = {
    "M": {"vip_price": Decimal("700.00"), "promo_price": None},
    "L": {"vip_price": Decimal("650.00"), "promo_price": Decimal("600.00")},
}
EXPECTED_VIP_PRICE = {"M": Decimal("700.00"), "L": Decimal("600.00")}


@pytest.fixture
def product(db):
    suffix = get_unique_suffix()
    category = Category.objects.create(name=f"Кат-{suffix}", slug=f"cat-{suffix}")
    brand = Brand.objects.create(name=f"Бренд-{suffix}", slug=f"brand-{suffix}")
    product = Product.objects.create(
        name=f"Товар-{suffix}",
        slug=f"product-{suffix}",
        category=category,
        brand=brand,
        onec_id=f"1c-{suffix}",
        is_active=True,
    )
    for size, prices in SKU_PRICES.items():
        ProductVariant.objects.create(
            product=product,
            sku=f"SKU-{size}-{suffix}",
            onec_id=f"var-{size}-{suffix}",
            size_value=size,
            retail_price=RETAIL_PRICE,
            stock_quantity=10,
            is_active=True,
            **prices,
        )
    return product


@pytest.fixture
def vip_user(db):
    return User.objects.create_user(
        email=f"vip-{get_unique_suffix()}@bearer-cart.test",
        password="TestPass123!",
        role="vip",
        is_verified=True,
    )


def _bearer_client(user) -> APIClient:
    """Клиент только с Bearer: без логина, то есть без сессии Django, как у браузера в AC1."""
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {RefreshToken.for_user(user).access_token}")
    return client


class TestBearerProductPriceEqualsCartSnapshot:
    """Цена SKU в ответе о товаре по Bearer = `price_snapshot` того же SKU в корзине по Bearer."""

    @pytest.mark.parametrize("size", list(SKU_PRICES))
    def test_shown_sku_price_is_saved_as_snapshot(self, product, vip_user, size):
        client = _bearer_client(vip_user)

        detail = client.get(f"/api/v1/products/{product.slug}/")
        assert detail.status_code == 200, detail.data
        shown = next(v for v in detail.data["variants"] if v["size_value"] == size)
        shown_price = Decimal(shown["current_price"])
        # Ответ о товаре действительно посчитан для VIP, а не анонимно
        assert shown_price == EXPECTED_VIP_PRICE[size]

        added = client.post("/api/v1/cart/items/", {"variant_id": shown["id"], "quantity": 1})
        assert added.status_code == 201, added.data
        # Сессии Django не появилось ни после товара, ни после корзины: снимок посчитан по Bearer
        assert "sessionid" not in client.cookies
        assert "sessionid" not in added.cookies

        item = CartItem.objects.get(cart__user=vip_user, variant_id=shown["id"])
        assert (
            item.price_snapshot == shown_price
        ), f"SKU {shown['sku']}: на странице {shown_price}, в корзине сохранено {item.price_snapshot}"

    def test_anonymous_detail_shows_retail(self, product):
        """Контрольный случай: без Bearer тот же товар отдаётся по рознице (и по акции, где она ниже)."""
        detail = APIClient().get(f"/api/v1/products/{product.slug}/")

        assert detail.status_code == 200
        prices = {v["size_value"]: Decimal(v["current_price"]) for v in detail.data["variants"]}
        assert prices == {"M": RETAIL_PRICE, "L": Decimal("600.00")}
