"""
Ключ идемпотентности `POST /orders/` (spec-order-idempotency-key).

Повтор оформления с тем же заголовком `Idempotency-Key` возвращает уже созданный
мастер-заказ (201) без побочных эффектов: ни нового заказа и субзаказов, ни сдвига
счётчика номеров, ни списания остатков, ни писем.
"""

import threading
import time
import uuid
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, connections, transaction
from django.test import TransactionTestCase, override_settings
from rest_framework import serializers
from rest_framework.test import APIClient

from apps.cart.models import Cart, CartItem
from apps.orders.models import CustomerOrderSequence, Order
from apps.orders.serializers import IDEMPOTENCY_KEY_CONSTRAINT, is_idempotency_key_conflict
from apps.orders.services.order_create import OrderCreateService
from apps.orders.services.order_numbering import OrderNumberingService
from apps.orders.views import INVALID_IDEMPOTENCY_KEY_CODE, OrderViewSet
from apps.products.models import Brand, Category, Product, ProductVariant

User = get_user_model()

URL = "/api/v1/orders/"
ORDER_DATA = {
    "delivery_address": "г. Москва, ул. Первая, д. 1",
    "delivery_method": "pickup",
    "payment_method": "card",
}


def _make_buyer(stock: int = 10, quantity: int = 1, email: str | None = None):
    """Покупатель с корзиной из одной позиции; возвращает (user, variant, cart)."""
    suffix = uuid.uuid4().hex[:10]
    user = User.objects.create_user(
        email=email or f"idem-{suffix}@example.com",
        password="testpass123",
        role="retail",
    )
    brand = Brand.objects.create(name=f"Idem Brand {suffix}", slug=f"idem-brand-{suffix}")
    category = Category.objects.create(name=f"Idem Cat {suffix}", slug=f"idem-cat-{suffix}")
    product = Product.objects.create(
        name=f"Idem Product {suffix}",
        slug=f"idem-product-{suffix}",
        brand=brand,
        category=category,
        is_active=True,
    )
    variant = ProductVariant.objects.create(
        product=product,
        sku=f"IDEM-{suffix}",
        onec_id=f"1C-IDEM-{suffix}",
        retail_price=Decimal("100.00"),
        stock_quantity=stock,
        is_active=True,
        vat_rate=Decimal("5.00"),
    )
    cart = Cart.objects.create(user=user)
    CartItem.objects.create(cart=cart, variant=variant, quantity=quantity, price_snapshot=variant.retail_price)
    return user, variant, cart


def _client(user) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _post(client: APIClient, key=None, data=None):
    headers = {} if key is None else {"HTTP_IDEMPOTENCY_KEY": str(key)}
    return client.post(URL, data or ORDER_DATA, format="json", **headers)


def _fill_cart(cart: Cart, variant: ProductVariant, quantity: int = 1) -> None:
    CartItem.objects.create(cart=cart, variant=variant, quantity=quantity, price_snapshot=variant.retail_price)


def _sequence_snapshot(user) -> list[tuple[str, int, int]]:
    user.refresh_from_db()
    return list(
        CustomerOrderSequence.objects.filter(customer_code=user.customer_code).values_list(
            "customer_code", "year", "last_sequence"
        )
    )


@pytest.fixture
def mail_tasks():
    """Подменённые задачи писем о заказе: (клиенту, получателям)."""
    with patch("apps.orders.tasks.send_order_confirmation_to_customer") as customer, patch(
        "apps.orders.tasks.send_order_notification_email"
    ) as recipients:
        yield customer, recipients


@pytest.mark.integration
@pytest.mark.django_db
class TestIdempotencyKeyApi:
    def test_first_submit_stores_key_on_master_only(self):
        user, _variant, _cart = _make_buyer()
        key = uuid.uuid4()

        response = _post(_client(user), key)

        assert response.status_code == 201, response.data
        master = Order.objects.get(pk=response.data["id"])
        assert master.is_master
        assert master.idempotency_key == key
        subs = Order.objects.filter(parent_order=master)
        assert subs.count() == 1
        assert not subs.filter(idempotency_key__isnull=False).exists()

    def test_repeat_after_lost_response_returns_same_order_without_side_effects(
        self, mail_tasks, django_capture_on_commit_callbacks
    ):
        customer, recipients = mail_tasks
        user, variant, cart = _make_buyer(stock=10, quantity=2)
        client = _client(user)
        key = uuid.uuid4()

        with django_capture_on_commit_callbacks(execute=True):
            first = _post(client, key)
        assert first.status_code == 201, first.data
        stock_after_first = ProductVariant.objects.get(pk=variant.pk).stock_quantity
        sequence_after_first = _sequence_snapshot(user)
        orders_after_first = Order.objects.filter(user=user).count()

        # Ответ первой попытки потерян; корзина на сервере уже пуста
        assert not cart.items.exists()
        with django_capture_on_commit_callbacks(execute=True) as callbacks:
            repeat = _post(client, key)

        assert repeat.status_code == 201, repeat.data
        assert repeat.data["id"] == first.data["id"]
        assert repeat.data["order_number"] == first.data["order_number"]
        # Тело того же вида, что у первого ответа
        assert set(repeat.data) == set(first.data)
        assert repeat.data["items"] == first.data["items"]
        assert Order.objects.filter(user=user).count() == orders_after_first
        assert Order.objects.filter(user=user, is_master=True).count() == 1
        assert ProductVariant.objects.get(pk=variant.pk).stock_quantity == stock_after_first
        assert _sequence_snapshot(user) == sequence_after_first
        assert callbacks == []
        customer.delay.assert_called_once_with(first.data["id"])
        recipients.delay.assert_called_once_with(first.data["id"])

    def test_repeat_returns_current_state_whatever_status(self):
        user, _variant, _cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        first = _post(client, key)
        Order.objects.filter(pk=first.data["id"]).update(status="cancelled")

        repeat = _post(client, key)

        assert repeat.status_code == 201
        assert repeat.data["id"] == first.data["id"]
        assert repeat.data["status"] == "cancelled"

    def test_repeat_with_other_form_data_returns_previous_order(self):
        user, variant, cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        first = _post(client, key)
        assert first.status_code == 201
        # Даже при непустой корзине повтор не оформляет её и не меняет адрес
        _fill_cart(cart, variant)

        repeat = _post(client, key, {**ORDER_DATA, "delivery_address": "г. Тула, ул. Другая, д. 2"})

        assert repeat.status_code == 201
        assert repeat.data["id"] == first.data["id"]
        assert repeat.data["delivery_address"] == ORDER_DATA["delivery_address"]
        assert Order.objects.get(pk=first.data["id"]).delivery_address == ORDER_DATA["delivery_address"]
        assert Order.objects.filter(user=user, is_master=True).count() == 1
        assert cart.items.count() == 1

    def test_foreign_key_finds_nothing(self):
        owner, _v1, _c1 = _make_buyer()
        other, _v2, _c2 = _make_buyer()
        key = uuid.uuid4()
        owners_order = _post(_client(owner), key)
        assert owners_order.status_code == 201

        response = _post(_client(other), key)

        assert response.status_code == 201, response.data
        assert response.data["id"] != owners_order.data["id"]
        assert Order.objects.get(pk=response.data["id"]).user == other
        assert Order.objects.filter(user=other, is_master=True, idempotency_key=key).count() == 1

    @pytest.mark.parametrize(
        "raw",
        [
            "abc",
            "12345",
            "not-a-uuid-at-all-0000000000000000",
            # `uuid.UUID()` принимает всё ниже: дефисы он выбрасывает, скобки и префикс снимает
            "1234-5678-1234-1234-1234-56789abcdef0",
            "123456781234-1234-1234-123456789abc",
            "12345678123412341234123456789abc",
            "{12345678-1234-1234-1234-123456789abc}",
            "urn:uuid:12345678-1234-1234-1234-123456789abc",
        ],
    )
    def test_invalid_header_rejected_without_order(self, raw):
        user, _variant, cart = _make_buyer()

        response = _client(user).post(URL, ORDER_DATA, format="json", HTTP_IDEMPOTENCY_KEY=raw)

        assert response.status_code == 400
        assert response.data["code"] == INVALID_IDEMPOTENCY_KEY_CODE
        assert response.data["detail"]
        assert not Order.objects.filter(user=user).exists()
        assert cart.items.count() == 1

    def test_canonical_header_accepted_in_any_case_and_with_spaces(self):
        user, _variant, _cart = _make_buyer()
        key = uuid.uuid4()

        response = _client(user).post(URL, ORDER_DATA, format="json", HTTP_IDEMPOTENCY_KEY=f"  {str(key).upper()} ")

        assert response.status_code == 201, response.data
        assert Order.objects.get(pk=response.data["id"]).idempotency_key == key

    @pytest.mark.parametrize("raw", ["", "   "])
    def test_empty_header_equals_absent(self, raw):
        user, _variant, _cart = _make_buyer()

        response = _client(user).post(URL, ORDER_DATA, format="json", HTTP_IDEMPOTENCY_KEY=raw)

        assert response.status_code == 201, response.data
        assert Order.objects.get(pk=response.data["id"]).idempotency_key is None

    def test_without_header_behaves_as_before(self):
        user, _variant, _cart = _make_buyer()
        client = _client(user)

        first = _post(client)
        repeat = _post(client)

        assert first.status_code == 201
        assert Order.objects.get(pk=first.data["id"]).idempotency_key is None
        assert repeat.status_code == 400
        assert repeat.data == {"non_field_errors": ["Корзина пуста"]}

    def test_409_does_not_consume_key(self):
        user, variant, _cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        ProductVariant.objects.filter(pk=variant.pk).update(retail_price=Decimal("150.00"))

        conflict = _post(client, key)
        assert conflict.status_code == 409
        assert not Order.objects.filter(user=user).exists()

        created = _post(client, key)
        assert created.status_code == 201, created.data
        assert Order.objects.get(pk=created.data["id"]).idempotency_key == key

    def test_400_does_not_consume_key(self):
        user, variant, _cart = _make_buyer(stock=10, quantity=1)
        client = _client(user)
        key = uuid.uuid4()
        ProductVariant.objects.filter(pk=variant.pk).update(stock_quantity=0)

        rejected = _post(client, key)
        assert rejected.status_code == 400
        assert rejected.data["code"] == "cart_items_unavailable"

        ProductVariant.objects.filter(pk=variant.pk).update(stock_quantity=10)
        created = _post(client, key)
        assert created.status_code == 201, created.data
        assert Order.objects.get(pk=created.data["id"]).idempotency_key == key

    def test_second_view_lookup_after_validation_error(self):
        """Первый поиск во вью промахнулся (заказ закоммичен позже), `validate` — «Корзина пуста»."""
        user, _variant, _cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        first = _post(client, key)
        assert first.status_code == 201

        real_find = OrderViewSet._find_by_idempotency_key
        calls = []

        def miss_first(self, idempotency_key):
            calls.append(idempotency_key)
            return None if len(calls) == 1 else real_find(self, idempotency_key)

        with patch.object(OrderViewSet, "_find_by_idempotency_key", autospec=True, side_effect=miss_first):
            repeat = _post(client, key)

        assert len(calls) == 2
        assert repeat.status_code == 201, repeat.data
        assert repeat.data["id"] == first.data["id"]

    def test_second_view_lookup_after_cart_items_unavailable(self):
        """
        Первый поиск во вью промахнулся, а в корзине к валидации повтора уже лежит
        недоступная позиция: `validate` бросает `CartItemsUnavailable`, повтор всё равно
        получает прежний заказ, а не 400 `cart_items_unavailable`.
        """
        user, variant, cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        first = _post(client, key)
        assert first.status_code == 201
        _fill_cart(cart, variant)
        ProductVariant.objects.filter(pk=variant.pk).update(stock_quantity=0)

        real_find = OrderViewSet._find_by_idempotency_key
        calls = []

        def miss_first(self, idempotency_key):
            calls.append(idempotency_key)
            return None if len(calls) == 1 else real_find(self, idempotency_key)

        with patch.object(OrderViewSet, "_find_by_idempotency_key", autospec=True, side_effect=miss_first):
            repeat = _post(client, key)

        assert len(calls) == 2
        assert repeat.status_code == 201, repeat.data
        assert repeat.data["id"] == first.data["id"]
        assert Order.objects.filter(user=user, is_master=True).count() == 1
        assert cart.items.count() == 1

    def test_cart_items_unavailable_without_order_by_key_stays_400(self):
        """Второй поиск промахнулся — отказ `cart_items_unavailable` прежний, ключ не израсходован."""
        user, variant, _cart = _make_buyer()
        ProductVariant.objects.filter(pk=variant.pk).update(stock_quantity=0)
        key = uuid.uuid4()

        with patch.object(OrderViewSet, "_find_by_idempotency_key", autospec=True, return_value=None) as find:
            response = _post(_client(user), key)

        assert find.call_count == 2
        assert response.status_code == 400
        assert response.data["code"] == "cart_items_unavailable"
        assert not Order.objects.filter(user=user).exists()

    def test_integrity_error_on_key_returns_existing_order(self):
        """Гонка мимо обоих поисков: ограничение уникальности ключа, заказ отдаётся как повтор."""
        user, variant, cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        first = _post(client, key)
        assert first.status_code == 201
        _fill_cart(cart, variant)
        stock_before = ProductVariant.objects.get(pk=variant.pk).stock_quantity

        with patch.object(OrderViewSet, "_find_by_idempotency_key", return_value=None), patch.object(
            OrderCreateService, "_existing_master", return_value=None
        ):
            repeat = _post(client, key)

        assert repeat.status_code == 201, repeat.data
        assert repeat.data["id"] == first.data["id"]
        assert Order.objects.filter(user=user, is_master=True).count() == 1
        # Транзакция сервиса откатилась: корзина и остаток прежние
        assert cart.items.count() == 1
        assert ProductVariant.objects.get(pk=variant.pk).stock_quantity == stock_before

    def test_other_integrity_error_is_raised(self):
        user, variant, cart = _make_buyer()
        client = _client(user)
        first = _post(client, uuid.uuid4())
        assert first.status_code == 201
        _fill_cart(cart, variant)
        taken_number = Order.objects.get(pk=first.data["id"]).order_number
        duplicate_number = SimpleNamespace(
            order_number=taken_number,
            customer_code_snapshot="",
            order_year=None,
            customer_year_sequence=None,
        )

        with patch.object(OrderNumberingService, "next_master_number", return_value=duplicate_number), patch.object(
            OrderNumberingService,
            "build_suborder_number",
            side_effect=AssertionError("субзаказ не должен строиться"),
        ):
            with pytest.raises(IntegrityError) as exc_info:
                _post(client, uuid.uuid4())

        assert not is_idempotency_key_conflict(exc_info.value)

    def test_foreign_integrity_error_with_existing_key_is_raised(self):
        """
        Заказ с этим ключом есть, а PostgreSQL сообщает о нарушении другого ограничения:
        ошибка пробрасывается, найденный по ключу заказ её не подменяет. Без проверки
        `diag.constraint_name` поиск по ключу нашёл бы заказ и тест упал бы.
        """
        user, variant, cart = _make_buyer()
        client = _client(user)
        key = uuid.uuid4()
        first = _post(client, key)
        assert first.status_code == 201
        _fill_cart(cart, variant)

        def violate_other_constraint(_service):
            # Настоящее нарушение уникальности в PostgreSQL: у покупателя уже есть корзина
            with transaction.atomic():
                Cart.objects.create(user=user)

        with patch.object(OrderViewSet, "_find_by_idempotency_key", return_value=None), patch.object(
            OrderCreateService, "create", autospec=True, side_effect=violate_other_constraint
        ):
            with pytest.raises(IntegrityError) as exc_info:
                _post(client, key)

        constraint = exc_info.value.__cause__.diag.constraint_name
        assert constraint and constraint != IDEMPOTENCY_KEY_CONSTRAINT
        assert not is_idempotency_key_conflict(exc_info.value)
        # Заказ с ключом на месте — значит, проброс решило именно имя ограничения
        assert Order.objects.filter(user=user, is_master=True, idempotency_key=key).count() == 1

    @override_settings(CORS_ALLOWED_ORIGINS=["http://localhost:3000"])
    def test_cors_preflight_allows_idempotency_key_header(self):
        """Вход через :3000 — другой origin: preflight должен разрешать заголовок ключа."""
        response = APIClient().options(
            URL,
            HTTP_ORIGIN="http://localhost:3000",
            HTTP_ACCESS_CONTROL_REQUEST_METHOD="POST",
            HTTP_ACCESS_CONTROL_REQUEST_HEADERS="authorization,content-type,idempotency-key",
        )

        assert response.status_code == 200
        assert response.headers.get("Access-Control-Allow-Origin") == "http://localhost:3000"
        allowed = {
            header.strip().lower()
            for header in response.headers.get("Access-Control-Allow-Headers", "").split(",")
            if header.strip()
        }
        assert {"authorization", "content-type", "idempotency-key"} <= allowed, allowed


@pytest.mark.integration
@pytest.mark.django_db
class TestOrderCreateServiceIdempotency:
    def test_second_create_with_same_key_on_empty_cart_returns_order(
        self, mail_tasks, django_capture_on_commit_callbacks
    ):
        """Без поиска по ключу в сервисе второй вызов падает на «Корзина пуста»."""
        customer, recipients = mail_tasks
        user, variant, cart = _make_buyer()
        key = uuid.uuid4()

        def service():
            return OrderCreateService(cart, user, dict(ORDER_DATA), Decimal("0"), idempotency_key=key)

        with django_capture_on_commit_callbacks(execute=True):
            master = service().create()
        assert isinstance(master, Order)
        assert master.idempotency_key == key
        assert not cart.items.exists()
        stock_after_first = ProductVariant.objects.get(pk=variant.pk).stock_quantity

        with django_capture_on_commit_callbacks(execute=True) as callbacks:
            again = service().create()

        assert isinstance(again, Order)
        assert again.pk == master.pk
        assert Order.objects.filter(user=user, is_master=True).count() == 1
        assert ProductVariant.objects.get(pk=variant.pk).stock_quantity == stock_after_first
        assert callbacks == []
        customer.delay.assert_called_once_with(master.pk)
        recipients.delay.assert_called_once_with(master.pk)

    def test_without_key_empty_cart_still_rejected(self):
        user, _variant, cart = _make_buyer()
        OrderCreateService(cart, user, dict(ORDER_DATA), Decimal("0")).create()

        with pytest.raises(serializers.ValidationError):
            OrderCreateService(cart, user, dict(ORDER_DATA), Decimal("0")).create()

    def test_key_of_other_user_not_found(self):
        owner, _v1, owner_cart = _make_buyer()
        other, _v2, other_cart = _make_buyer()
        key = uuid.uuid4()
        owners = OrderCreateService(owner_cart, owner, dict(ORDER_DATA), Decimal("0"), idempotency_key=key).create()

        others = OrderCreateService(other_cart, other, dict(ORDER_DATA), Decimal("0"), idempotency_key=key).create()

        assert isinstance(others, Order)
        assert others.pk != owners.pk
        assert others.user == other


def test_constraint_name_matches_model():
    names = {constraint.name for constraint in Order._meta.constraints}
    assert IDEMPOTENCY_KEY_CONSTRAINT in names


@pytest.mark.integration
class ConcurrentIdempotentCheckoutTests(TransactionTestCase):
    """Одновременные оформления одной корзины: реальные транзакции и блокировки в потоках."""

    def setUp(self):
        self.user, self.variant, self.cart = _make_buyer(stock=50)

    def _run_concurrently(self, keys, while_running=None):
        """
        Оформление с каждым ключом в своём потоке, старт по барьеру.

        `while_running` вызывается в основном потоке после запуска потоков и до их ожидания.
        """
        results = []
        errors = []
        lock = threading.Lock()
        barrier = threading.Barrier(len(keys), timeout=10)

        def checkout(key):
            client = _client(self.user)
            barrier.wait()
            try:
                response = _post(client, key)
                with lock:
                    results.append((response.status_code, response.data))
            except Exception as exc:  # noqa: BLE001 — ошибка потока = сбой инфраструктуры теста
                with lock:
                    errors.append(repr(exc))
            finally:
                for conn in connections.all():
                    conn.close()

        threads = [threading.Thread(target=checkout, args=(key,)) for key in keys]
        for thread in threads:
            thread.start()
        if while_running is not None:
            while_running()
        for thread in threads:
            thread.join(timeout=30)

        self.assertEqual(errors, [], f"Исключения в потоках: {errors}")
        self.assertEqual(len(results), len(keys), f"Не все потоки завершились: {results}")
        return results

    def test_same_key_concurrently_both_get_same_order(self):
        key = uuid.uuid4()

        results = self._run_concurrently([key, key])

        statuses = [status_code for status_code, _data in results]
        self.assertEqual(statuses, [201, 201], f"Ответы: {results}")
        ids = {data["id"] for _status, data in results}
        self.assertEqual(len(ids), 1, f"Разные заказы: {results}")
        self.assertEqual(Order.objects.filter(user=self.user, is_master=True).count(), 1)
        self.assertEqual(Order.objects.get(pk=ids.pop()).idempotency_key, key)

    def test_same_key_waiting_on_cart_lock_finds_order_by_service_lookup(self):
        """
        Порядок «блокировка корзины → поиск по ключу» в сервисе.

        Первый запрос держит блокировку корзины (стоит на номере заказа, то есть уже
        после `select_for_update`), пока второй с тем же ключом не встанет в ожидание
        этой блокировки в PostgreSQL. Значит, оба поиска во вью и `validate` второй
        прошёл до коммита первого: найти заказ он может только поиском в сервисе после
        блокировки. Поиск до блокировки или без неё — второй получает 400 «Корзина пуста».
        """
        key = uuid.uuid4()
        real_next_master_number = OrderNumberingService.next_master_number
        first_holds_lock = threading.Event()
        second_waits_on_lock = threading.Event()
        holder = []
        holder_guard = threading.Lock()

        def next_master_number(user):
            with holder_guard:
                is_first = not holder
                holder.append(threading.get_ident())
            if is_first:
                first_holds_lock.set()
                second_waits_on_lock.wait(timeout=20)
            return real_next_master_number(user)

        observed = {"lock_wait": False}

        def wait_for_second_on_cart_lock():
            try:
                if not first_holds_lock.wait(timeout=20):
                    return
                deadline = time.monotonic() + 20
                while time.monotonic() < deadline:
                    # Вне транзакции: каждый запрос видит свежий снимок pg_stat_activity
                    with connection.cursor() as cursor:
                        cursor.execute(
                            "SELECT count(*) FROM pg_stat_activity "
                            "WHERE datname = current_database() AND pid <> pg_backend_pid() "
                            "AND wait_event_type = 'Lock' AND query ILIKE '%%FOR UPDATE%%'"
                        )
                        if cursor.fetchone()[0] > 0:
                            observed["lock_wait"] = True
                            return
                    time.sleep(0.05)
            finally:
                second_waits_on_lock.set()

        with patch.object(OrderNumberingService, "next_master_number", side_effect=next_master_number):
            results = self._run_concurrently([key, key], while_running=wait_for_second_on_cart_lock)

        self.assertTrue(observed["lock_wait"], "Второй запрос не встал в ожидание блокировки корзины")
        self.assertEqual(len(holder), 1, "Номер заказа запрошен дважды: второй запрос оформлял заново")
        statuses = [status_code for status_code, _data in results]
        self.assertEqual(statuses, [201, 201], f"Ответы: {results}")
        ids = {data["id"] for _status, data in results}
        self.assertEqual(len(ids), 1, f"Разные заказы: {results}")
        self.assertEqual(Order.objects.filter(user=self.user, is_master=True).count(), 1)

    def test_different_keys_concurrently_one_order_one_rejection(self):
        results = self._run_concurrently([uuid.uuid4(), uuid.uuid4()])

        statuses = sorted(status_code for status_code, _data in results)
        self.assertEqual(statuses, [201, 400], f"Ответы: {results}")
        self.assertEqual(Order.objects.filter(user=self.user, is_master=True).count(), 1)
