import threading
from decimal import Decimal

import pytest
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import connection, connections
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from rest_framework import status
from rest_framework.test import APIClient

from apps.cart.models import Cart, CartItem
from apps.cart.views import CartItemViewSet
from apps.products.models import Product, ProductVariant
from tests.conftest import ProductFactory, UserFactory, sample_image

pytestmark = pytest.mark.django_db


@pytest.fixture
def product(sample_image):
    """Fixture to create a product for cart tests."""
    return ProductFactory.create(stock_quantity=10, main_image=sample_image)


@pytest.fixture
def authenticated_client(db, api_client):
    user = UserFactory.create()
    from rest_framework_simplejwt.tokens import RefreshToken

    refresh = RefreshToken.for_user(user)
    api_client.credentials(HTTP_AUTHORIZATION=f"Bearer {refresh.access_token}")
    api_client.user = user
    return api_client


# AC 1: Get Cart
def test_get_cart_for_authenticated_user(authenticated_client):
    """Test getting the cart for an authenticated user."""
    url = reverse("cart:cart-list")
    response = authenticated_client.get(url)
    assert response.status_code == status.HTTP_200_OK
    assert response.data["total_items"] == 0


def test_get_cart_for_guest(api_client):
    """Test getting the cart for a guest user."""
    url = reverse("cart:cart-list")
    response = api_client.get(url)
    assert response.status_code == status.HTTP_200_OK
    assert response.data["total_items"] == 0


# AC 2: Add Item
def test_add_item_to_cart(authenticated_client, product):
    """Test adding an item to the cart."""
    url = reverse("cart:cart-items-list")
    variant = product.variants.first()
    data = {"variant_id": variant.id, "quantity": 2}
    response = authenticated_client.post(url, data, format="json")
    assert response.status_code == status.HTTP_201_CREATED
    assert CartItem.objects.count() == 1
    cart = Cart.objects.get(user=authenticated_client.user)
    assert cart.total_items == 2


def test_add_same_item_merges_quantity(authenticated_client, product):
    """Test that adding the same item merges the quantity."""
    url = reverse("cart:cart-items-list")
    variant = product.variants.first()
    # Add first time
    authenticated_client.post(url, {"variant_id": variant.id, "quantity": 1}, format="json")
    # Add second time
    response = authenticated_client.post(url, {"variant_id": variant.id, "quantity": 2}, format="json")
    assert response.status_code == status.HTTP_201_CREATED  # Merging returns 201
    assert CartItem.objects.count() == 1
    cart = Cart.objects.get(user=authenticated_client.user)
    assert cart.items.first().quantity == 3


# AC 3: Update Item
def test_update_item_quantity(authenticated_client, product):
    """Test updating the quantity of a cart item."""
    # Add item first
    add_url = reverse("cart:cart-items-list")
    variant = product.variants.first()
    authenticated_client.post(add_url, {"variant_id": variant.id, "quantity": 1}, format="json")
    cart_item = CartItem.objects.first()

    update_url = reverse("cart:cart-items-detail", kwargs={"pk": cart_item.pk})
    response = authenticated_client.patch(update_url, {"quantity": 5}, format="json")
    assert response.status_code == status.HTTP_200_OK
    cart_item.refresh_from_db()
    assert cart_item.quantity == 5


# AC 4: Delete Item
def test_delete_item_from_cart(authenticated_client, product):
    """Test deleting an item from the cart."""
    add_url = reverse("cart:cart-items-list")
    variant = product.variants.first()
    authenticated_client.post(add_url, {"variant_id": variant.id, "quantity": 1}, format="json")
    cart_item = CartItem.objects.first()

    delete_url = reverse("cart:cart-items-detail", kwargs={"pk": cart_item.pk})
    response = authenticated_client.delete(delete_url)
    assert response.status_code == status.HTTP_204_NO_CONTENT
    assert CartItem.objects.count() == 0


# AC 5: Guest Cart
def test_guest_cart_persistence(api_client, product):
    """Test that a guest cart persists across requests."""
    url = reverse("cart:cart-items-list")
    variant = product.variants.first()
    response = api_client.post(url, {"variant_id": variant.id, "quantity": 1}, format="json")
    assert response.status_code == status.HTTP_201_CREATED
    session_key = api_client.session.session_key
    assert Cart.objects.filter(session_key=session_key).exists()

    # Make another request to ensure the cart is retrieved
    cart_url = reverse("cart:cart-list")
    response = api_client.get(cart_url)
    assert response.status_code == status.HTTP_200_OK
    assert response.data["total_items"] == 1


ORDER_DATA = {
    "delivery_address": "г. Москва, ул. Тестовая, д. 1",
    "delivery_method": "courier",
    "payment_method": "card",
}


@pytest.mark.integration
class TestCartItemOrderProblems:
    """
    Проблема каждой позиции в корзине (`order_problem`) — по правилам оформления
    (spec-cart-problem-items-highlight): подсветка без попытки оформления, порядок
    позиций и исправление действиями до заказа без `cart_items_unavailable`.
    """

    @pytest.fixture(autouse=True)
    def _setup(self, db):
        from apps.products.models import Brand, Category

        self.client = APIClient()
        self.user = UserFactory.create(role="retail")
        self.client.force_authenticate(user=self.user)
        self.cart = Cart.objects.create(user=self.user)
        self.brand = Brand.objects.create(name="BoyBo", slug="boybo-cart")
        self.category = Category.objects.create(name="Защита", slug="zashchita-cart")
        self.guard = Product.objects.create(
            name="Защита голени BoyBo, BBS340",
            slug="bbs340-cart",
            brand=self.brand,
            category=self.category,
            is_active=True,
        )

    def _product(self, name, slug, *, min_order_quantity=1):
        return Product.objects.create(
            name=name,
            slug=slug,
            brand=self.brand,
            category=self.category,
            is_active=True,
            min_order_quantity=min_order_quantity,
        )

    def _add(self, sku, *, quantity, stock, size="", product=None):
        """Позиция корзины; остаток ставится после добавления — `CartItem.save` его проверяет."""
        variant = ProductVariant.objects.create(
            product=product or self.guard,
            sku=sku,
            onec_id=f"1C-{sku}",
            retail_price=Decimal("100.00"),
            stock_quantity=max(stock, quantity),
            size_value=size,
            is_active=True,
        )
        item = CartItem.objects.create(
            cart=self.cart, variant=variant, quantity=quantity, price_snapshot=Decimal("100.00")
        )
        ProductVariant.objects.filter(pk=variant.pk).update(stock_quantity=stock)
        return item

    def _get_items(self):
        response = self.client.get(reverse("cart:cart-list"))
        assert response.status_code == status.HTTP_200_OK
        return response.json()["items"]

    def test_only_out_of_stock_size_is_marked(self):
        first = self._add("BBS340-36", quantity=2, stock=5, size="36")
        out = self._add("BBS340-38", quantity=2, stock=0, size="38")
        last = self._add("BBS340-40", quantity=2, stock=5, size="40")

        items = self._get_items()

        assert [item["id"] for item in items] == [first.pk, out.pk, last.pk]
        assert [item["order_problem"] for item in items] == [
            None,
            {"problem": "insufficient_stock", "available": 0, "min_quantity": None},
            None,
        ]

    def test_below_min_quantity_on_get(self):
        Product.objects.filter(pk=self.guard.pk).update(min_order_quantity=5)
        self._add("BBS340-38", quantity=2, stock=10, size="38")

        [item] = self._get_items()

        assert item["order_problem"] == {"problem": "below_min_quantity", "available": None, "min_quantity": 5}

    def test_items_keep_added_order_after_patch(self):
        first = self._add("BBS340-36", quantity=1, stock=10, size="36")
        second = self._add("BBS340-38", quantity=1, stock=10, size="38")
        third = self._add("BBS340-40", quantity=1, stock=10, size="40")

        response = self.client.patch(
            reverse("cart:cart-items-detail", kwargs={"pk": first.pk}), {"quantity": 3}, format="json"
        )
        assert response.status_code == status.HTTP_200_OK

        assert [item["id"] for item in self._get_items()] == [first.pk, second.pk, third.pk]

    def test_patch_response_carries_problem(self):
        item = self._add("BBS340-38", quantity=10, stock=3, size="38")
        url = reverse("cart:cart-items-detail", kwargs={"pk": item.pk})

        # Больше остатка — отказ, позиция и её проблема прежние
        rejected = self.client.patch(url, {"quantity": 9}, format="json")
        assert rejected.status_code == status.HTTP_400_BAD_REQUEST
        [current] = self._get_items()
        assert current["quantity"] == 10
        assert current["order_problem"] == {"problem": "insufficient_stock", "available": 3, "min_quantity": None}

        fixed = self.client.patch(url, {"quantity": 3}, format="json")
        assert fixed.status_code == status.HTTP_200_OK
        assert fixed.json()["order_problem"] is None

    def test_fixed_by_patch_and_delete_then_order_is_created(self):
        self._add("BBS340-36", quantity=2, stock=5, size="36")
        short = self._add("BBS340-38", quantity=10, stock=3, size="38")
        out = self._add("BBS340-40", quantity=2, stock=0, size="40")

        problems = [item["order_problem"] for item in self._get_items()]
        assert [problem["problem"] if problem else None for problem in problems] == [
            None,
            "insufficient_stock",
            "insufficient_stock",
        ]

        patched = self.client.patch(
            reverse("cart:cart-items-detail", kwargs={"pk": short.pk}), {"quantity": 3}, format="json"
        )
        assert patched.status_code == status.HTTP_200_OK
        deleted = self.client.delete(reverse("cart:cart-items-detail", kwargs={"pk": out.pk}))
        assert deleted.status_code == status.HTTP_204_NO_CONTENT

        assert all(item["order_problem"] is None for item in self._get_items())

        response = self.client.post(reverse("orders:order-list"), ORDER_DATA)

        assert response.status_code == status.HTTP_201_CREATED, response.content

    def test_increase_to_min_and_remove_unavailable_then_order_is_created(self):
        """«Увеличить до M» у `below_min_quantity` и удаление `unavailable` — затем заказ оформляется."""
        gloves = self._product("Перчатки BoyBo", "gloves-cart", min_order_quantity=5)
        cap = self._product("Капа BoyBo", "cap-cart")
        self._add("BBS340-36", quantity=2, stock=5, size="36")
        below = self._add("GLV-10", quantity=2, stock=10, size="10", product=gloves)
        gone = self._add("CAP-1", quantity=1, stock=5, product=cap)
        ProductVariant.objects.filter(pk=gone.variant_id).update(is_active=False)

        assert [item["order_problem"] for item in self._get_items()] == [
            None,
            {"problem": "below_min_quantity", "available": None, "min_quantity": 5},
            {"problem": "unavailable", "available": None, "min_quantity": None},
        ]

        increased = self.client.patch(
            reverse("cart:cart-items-detail", kwargs={"pk": below.pk}), {"quantity": 5}, format="json"
        )
        assert increased.status_code == status.HTTP_200_OK
        assert increased.json()["order_problem"] is None
        deleted = self.client.delete(reverse("cart:cart-items-detail", kwargs={"pk": gone.pk}))
        assert deleted.status_code == status.HTTP_204_NO_CONTENT

        assert all(item["order_problem"] is None for item in self._get_items())

        response = self.client.post(reverse("orders:order-list"), ORDER_DATA)

        assert response.status_code == status.HTTP_201_CREATED, response.content

    def test_get_cart_queries_do_not_grow_with_items(self):
        """Регрессия N+1: проблемы позиций считаются по одному prefetch, а не запросом на позицию."""

        def count_queries():
            with CaptureQueriesContext(connection) as context:
                self._get_items()
            return len(context.captured_queries)

        for index in range(2):
            self._add(f"Q-{index}", quantity=1, stock=5)
        two_items = count_queries()

        for index in range(2, 6):
            self._add(f"Q-{index}", quantity=1, stock=0)
        six_items = count_queries()

        assert len(self._get_items()) == 6
        assert six_items == two_items


def _stock_message(available):
    return f"Недостаточно товара на складе. Доступно: {available}"


@pytest.fixture(params=["authenticated", "guest"])
def shopper(request, db):
    """Клиент API покупателя: авторизованный и гость (корзина по сессии)."""
    client = APIClient()
    if request.param == "authenticated":
        client.force_authenticate(user=UserFactory.create(role="retail"))
    return client


@pytest.fixture
def stocked_variant(db):
    """Активный вариант с остатком 4."""
    variant = ProductFactory.create(stock_quantity=4).variants.get()
    ProductVariant.objects.filter(pk=variant.pk).update(reserved_quantity=0)
    variant.refresh_from_db()
    return variant


def _add_to_cart(client, variant, quantity):
    return client.post(reverse("cart:cart-items-list"), {"variant_id": variant.pk, "quantity": quantity}, format="json")


def _cart_state(variant):
    """Количества позиций варианта и его резерв."""
    quantities = list(CartItem.objects.filter(variant=variant).values_list("quantity", flat=True))
    variant.refresh_from_db()
    return quantities, variant.reserved_quantity


@pytest.mark.integration
class TestCartAddAboveStock:
    """
    Остаток сверяется с суммой «в корзине + добавляемое», отказ — 400, а не 500
    (spec-cart-add-stock-shortage). Авторизованный и гость.
    """

    @pytest.mark.parametrize(
        "in_cart, added",
        [(4, 1), (3, 2)],
        ids=["весь остаток в корзине", "сумма больше остатка"],
    )
    def test_sum_above_stock_is_rejected_and_changes_nothing(self, shopper, stocked_variant, in_cart, added):
        assert _add_to_cart(shopper, stocked_variant, in_cart).status_code == status.HTTP_201_CREATED
        before = _cart_state(stocked_variant)

        response = _add_to_cart(shopper, stocked_variant, added)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json() == {"quantity": [_stock_message(4)]}
        assert before == ([in_cart], in_cart)
        assert _cart_state(stocked_variant) == before

    def test_sum_equal_to_stock_is_accepted(self, shopper, stocked_variant):
        assert _add_to_cart(shopper, stocked_variant, 3).status_code == status.HTTP_201_CREATED

        response = _add_to_cart(shopper, stocked_variant, 1)

        assert response.status_code == status.HTTP_201_CREATED
        assert response.json()["quantity"] == 4
        assert _cart_state(stocked_variant) == ([4], 4)

    def test_zero_stock_is_rejected_with_zero_available(self, shopper, stocked_variant):
        ProductVariant.objects.filter(pk=stocked_variant.pk).update(stock_quantity=0)

        response = _add_to_cart(shopper, stocked_variant, 1)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json() == {"quantity": [_stock_message(0)]}
        assert _cart_state(stocked_variant) == ([], 0)

    def test_model_rejection_on_race_is_400(self, shopper, stocked_variant, monkeypatch):
        """Остаток забрали между проверкой и `full_clean`: ошибка модели — тоже 400."""
        # Как на проде: с тестовым ATOMIC_REQUESTS отказ первого запроса гостя откатил бы и
        # созданную в нём сессию, и SessionMiddleware ответил бы SessionInterrupted
        monkeypatch.setitem(connection.settings_dict, "ATOMIC_REQUESTS", False)

        def reject(item):
            raise DjangoValidationError(_stock_message(0))

        monkeypatch.setattr(CartItem, "clean", reject)

        response = _add_to_cart(shopper, stocked_variant, 1)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json() == {"quantity": [_stock_message(0)]}
        assert _cart_state(stocked_variant) == ([], 0)

    def test_failure_after_item_write_rolls_back_without_atomic_requests(self, stocked_variant, monkeypatch):
        """
        На проде `ATOMIC_REQUESTS` выключен (в тестах включён): атомарность добавления
        держит только `transaction.atomic()` в `perform_create`.
        """
        user = UserFactory.create(role="retail")
        # Корзина — до запроса, иначе подменённый `save` вызовет get_or_create
        Cart.objects.create(user=user)
        client = APIClient()
        client.force_authenticate(user=user)
        monkeypatch.setitem(connection.settings_dict, "ATOMIC_REQUESTS", False)
        written = []

        def fail(cart, *args, **kwargs):
            written.append(CartItem.objects.filter(cart=cart).count())
            raise RuntimeError("сбой после записи позиции")

        monkeypatch.setattr(Cart, "save", fail)

        with pytest.raises(RuntimeError):
            _add_to_cart(client, stocked_variant, 2)

        # Позиция была записана до сбоя и откатилась вместе с резервом
        assert written == [1]
        assert _cart_state(stocked_variant) == ([], 0)


@pytest.mark.integration
class TestCartPatchRejections:
    """PATCH позиции: выключенный товар или вариант и гонка с моделью — 400 (spec-cart-add-stock-shortage)."""

    def _item(self, shopper, variant):
        response = _add_to_cart(shopper, variant, 2)
        assert response.status_code == status.HTTP_201_CREATED
        return reverse("cart:cart-items-detail", kwargs={"pk": response.json()["id"]})

    @pytest.mark.parametrize("disabled", ["product", "variant"])
    @pytest.mark.parametrize("quantity", [3, 1], ids=["плюс", "минус"])
    def test_patch_inactive_item_is_rejected(self, shopper, stocked_variant, disabled, quantity):
        url = self._item(shopper, stocked_variant)
        if disabled == "product":
            Product.objects.filter(pk=stocked_variant.product_id).update(is_active=False)
        else:
            ProductVariant.objects.filter(pk=stocked_variant.pk).update(is_active=False)

        response = shopper.patch(url, {"quantity": quantity}, format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json() == {"non_field_errors": ["Товар больше недоступен"]}
        assert _cart_state(stocked_variant) == ([2], 2)

    def test_patch_model_rejection_on_race_is_400(self, shopper, stocked_variant, monkeypatch):
        url = self._item(shopper, stocked_variant)

        def reject(item):
            raise DjangoValidationError(_stock_message(0))

        monkeypatch.setattr(CartItem, "clean", reject)

        response = shopper.patch(url, {"quantity": 3}, format="json")

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json() == {"non_field_errors": [_stock_message(0)]}
        assert _cart_state(stocked_variant) == ([2], 2)

    def test_patch_failure_after_item_write_rolls_back_without_atomic_requests(
        self, shopper, stocked_variant, monkeypatch
    ):
        """На проде атомарность изменения количества держит только `transaction.atomic()` в `perform_update`."""
        url = self._item(shopper, stocked_variant)
        monkeypatch.setitem(connection.settings_dict, "ATOMIC_REQUESTS", False)
        written = []

        def fail(cart, *args, **kwargs):
            written.extend(CartItem.objects.filter(cart=cart).values_list("quantity", flat=True))
            raise RuntimeError("сбой после записи позиции")

        monkeypatch.setattr(Cart, "save", fail)

        with pytest.raises(RuntimeError):
            shopper.patch(url, {"quantity": 3}, format="json")

        # Новое количество было записано до сбоя и откатилось вместе с резервом
        assert written == [3]
        assert _cart_state(stocked_variant) == ([2], 2)


@pytest.mark.integration
class TestCartPatchChangedBeforeLock:
    """
    Позиция и вариант меняются после проверки сериализатора, но до блокировки корзины:
    `perform_update` перечитывает их (spec-cart-add-stock-shortage).
    """

    def _patch_after_change(self, shopper, variant, monkeypatch, change):
        """PATCH на 3 штуки позиции из 2; `change(item_pk)` — «чужой запрос» перед блокировкой."""
        response = _add_to_cart(shopper, variant, 2)
        assert response.status_code == status.HTTP_201_CREATED
        pk = response.json()["id"]
        # Как на проде: с тестовым ATOMIC_REQUESTS отказ откатил бы и само «чужое» изменение
        monkeypatch.setitem(connection.settings_dict, "ATOMIC_REQUESTS", False)
        original = CartItemViewSet.perform_update

        def perform_update(view, serializer):
            change(pk)
            original(view, serializer)

        monkeypatch.setattr(CartItemViewSet, "perform_update", perform_update)
        return shopper.patch(reverse("cart:cart-items-detail", kwargs={"pk": pk}), {"quantity": 3}, format="json")

    def test_stock_lowered_is_400_and_quantity_unchanged(self, shopper, stocked_variant, monkeypatch):
        def lower_stock(pk):
            ProductVariant.objects.filter(pk=stocked_variant.pk).update(stock_quantity=2)

        response = self._patch_after_change(shopper, stocked_variant, monkeypatch, lower_stock)

        assert response.status_code == status.HTTP_400_BAD_REQUEST
        assert response.json() == {"non_field_errors": [_stock_message(2)]}
        assert _cart_state(stocked_variant) == ([2], 2)

    def test_deleted_item_is_404_and_not_recreated(self, shopper, stocked_variant, monkeypatch):
        def delete(pk):
            CartItem.objects.get(pk=pk).delete()

        response = self._patch_after_change(shopper, stocked_variant, monkeypatch, delete)

        assert response.status_code == status.HTTP_404_NOT_FOUND
        assert _cart_state(stocked_variant) == ([], 0)

    def test_reserve_matches_quantity_when_item_changed_in_between(self, shopper, stocked_variant, monkeypatch):
        def change_quantity(pk):
            item = CartItem.objects.get(pk=pk)
            item.quantity = 4
            item.save()

        response = self._patch_after_change(shopper, stocked_variant, monkeypatch, change_quantity)

        assert response.status_code == status.HTTP_200_OK
        assert response.json()["quantity"] == 3
        assert _cart_state(stocked_variant) == ([3], 3)


@pytest.mark.integration
@pytest.mark.django_db(transaction=True)
def test_concurrent_first_adds_are_serialized_by_cart_lock(monkeypatch):
    """
    Два одновременных первых добавления варианта: блокировка корзины выстраивает их —
    один 201 и один 400. Без неё оба читают пустую корзину и оба создают позицию.
    """
    variant = ProductFactory.create(stock_quantity=1).variants.get()
    ProductVariant.objects.filter(pk=variant.pk).update(reserved_quantity=0)
    user = UserFactory.create(role="retail")
    Cart.objects.create(user=user)
    monkeypatch.setitem(connection.settings_dict, "ATOMIC_REQUESTS", False)

    # Барьер — после чтения позиции: без блокировки оба потока встречаются на нём, с блокировкой
    # второй ждёт корзину, и первый уходит с барьера по таймауту
    barrier = threading.Barrier(2, timeout=3)
    original_clean = CartItem.clean

    def clean_at_barrier(item):
        try:
            barrier.wait()
        except threading.BrokenBarrierError:
            pass
        original_clean(item)

    monkeypatch.setattr(CartItem, "clean", clean_at_barrier)
    results = []
    errors = []

    def add():
        client = APIClient()
        client.force_authenticate(user=user)
        try:
            results.append(_add_to_cart(client, variant, 1).status_code)
        except Exception as exc:
            errors.append(repr(exc))
        finally:
            # Соединение потока закрывается явно, чтобы не мешать очистке БД
            connections.close_all()

    threads = [threading.Thread(target=add) for _ in range(2)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)

    assert errors == []
    assert sorted(results) == [status.HTTP_201_CREATED, status.HTTP_400_BAD_REQUEST]
    assert _cart_state(variant) == ([1], 1)
