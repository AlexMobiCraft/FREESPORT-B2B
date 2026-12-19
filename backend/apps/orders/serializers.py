"""
Сериализаторы для заказов OPTISPORT
Поддерживает создание заказов из корзины с транзакционной логикой
"""

from decimal import Decimal
from typing import Any, cast

from django.core.exceptions import ObjectDoesNotExist
from django.db import IntegrityError
from django.db.models.manager import BaseManager
from rest_framework import serializers

from apps.cart.item_problems import CART_ITEM_PROBLEM_CHOICES, CartItemsUnavailable, detect_cart_problems
from apps.cart.models import Cart
from apps.products.models import Product, ProductVariant
from apps.products.pricing_policy import ASSIGNED_PRICE_ROLES, HIDDEN_ROLE_PRICE_FIELDS

from .models import Order, OrderItem

IDEMPOTENCY_KEY_CONSTRAINT = "uniq_order_user_idempotency_key"


def is_idempotency_key_conflict(exc: IntegrityError) -> bool:
    """Нарушено ли ограничение уникальности ключа идемпотентности (PostgreSQL `diag`)."""
    diag = getattr(exc.__cause__, "diag", None)
    return getattr(diag, "constraint_name", None) == IDEMPOTENCY_KEY_CONSTRAINT


class OrderItemSerializer(serializers.ModelSerializer):
    """Сериализатор для элементов заказа"""

    # Размер и цвет — из снимка variant_info (OrderItem.split_variant_info), не из живого варианта.
    variant_size = serializers.CharField(read_only=True)
    variant_color = serializers.CharField(read_only=True)

    class Meta:
        """Мета-класс для OrderItemSerializer"""

        model = OrderItem
        fields = [
            "id",
            "product",
            "variant",
            "product_name",
            "product_sku",
            "variant_info",
            "variant_size",
            "variant_color",
            "quantity",
            "unit_price",
            "total_price",
        ]
        read_only_fields = [
            "id",
            "product_name",
            "product_sku",
            "variant_info",
            "total_price",
        ]
        depth = 1

    def to_representation(self, instance: OrderItem) -> dict[str, Any]:
        """`depth = 1` отдаёт вариант целиком: сырые цены ролей с ценой из 1С API не раскрывает."""
        data = cast(dict[str, Any], super().to_representation(instance))
        variant = data.get("variant")
        if isinstance(variant, dict):
            for field in HIDDEN_ROLE_PRICE_FIELDS:
                variant.pop(field, None)
        return data


class OrderDetailSerializer(serializers.ModelSerializer):
    """Детальный сериализатор заказа.

    Для мастер-заказов items/subtotal/total_items/calculated_total агрегируются
    из субзаказов (sub_orders). Для субзаказов — собственные items.
    """

    items = serializers.SerializerMethodField()
    customer_display_name = serializers.CharField(read_only=True)
    subtotal = serializers.SerializerMethodField()
    total_items = serializers.SerializerMethodField()
    calculated_total = serializers.SerializerMethodField()
    can_be_cancelled = serializers.BooleanField(read_only=True)

    def _collect_sub_items(self, obj: Order) -> list:
        """Собрать OrderItem из всех субзаказов (список, использующий prefetch cache)."""
        return [item for sub in obj.sub_orders.all() for item in sub.items.all()]

    def get_items(self, obj: Order) -> list[Any]:
        if obj.is_master:
            sub_items = self._collect_sub_items(obj)
            if sub_items:
                return cast(list[Any], OrderItemSerializer(sub_items, many=True).data)
            # Legacy master (до VAT-split): позиции лежат на самом мастере
        qs = obj.items.select_related("product", "variant")
        return cast(list[Any], OrderItemSerializer(qs, many=True).data)

    def get_subtotal(self, obj: Order) -> Decimal:
        if obj.is_master:
            sub_items = self._collect_sub_items(obj)
            if sub_items:
                return Decimal(sum(item.total_price for item in sub_items))
        return obj.subtotal

    def get_total_items(self, obj: Order) -> int:
        if obj.is_master:
            sub_items = self._collect_sub_items(obj)
            if sub_items:
                return sum(item.quantity for item in sub_items)
        return obj.total_items

    def get_calculated_total(self, obj: Order) -> Decimal:
        if obj.is_master:
            sub_items = self._collect_sub_items(obj)
            if sub_items:
                items_total = Decimal(sum(item.total_price for item in sub_items))
                delivery_cost = Decimal(obj.delivery_cost or Decimal("0"))
                discount_amount = Decimal(obj.discount_amount or Decimal("0"))
                return items_total + delivery_cost - discount_amount
        return obj.calculated_total

    class Meta:
        """Мета-класс для OrderDetailSerializer"""

        model = Order
        fields = [
            "id",
            "order_number",
            "user",
            "customer_display_name",
            "customer_name",
            "customer_email",
            "customer_phone",
            "status",
            "total_amount",
            "discount_amount",
            "delivery_cost",
            "delivery_address",
            "delivery_method",
            "delivery_date",
            "tracking_number",
            "payment_method",
            "payment_status",
            "payment_id",
            "notes",
            "sent_to_1c",
            "sent_to_1c_at",
            "status_1c",
            "is_master",
            "vat_group",
            "created_at",
            "updated_at",
            "items",
            "subtotal",
            "total_items",
            "calculated_total",
            "can_be_cancelled",
        ]
        read_only_fields = [
            "id",
            "order_number",
            "user",
            "customer_display_name",
            "created_at",
            "updated_at",
            "can_be_cancelled",
            "sent_to_1c",
            "sent_to_1c_at",
            "status_1c",
            "is_master",
            "vat_group",
        ]


class OrderCreateSerializer(serializers.ModelSerializer):
    """Сериализатор создания заказа из корзины"""

    # discount_amount принимается от клиента, но сервер всегда устанавливает его в 0
    # (promo-система не реализована). Поле присутствует в схеме, чтобы:
    # a) OpenAPI/frontend знали о его существовании
    # b) отрицательные значения явно отклонялись с 400 (min_value=0)
    discount_amount = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=Decimal("0"),
        required=False,
        default=Decimal("0"),
    )

    # promo_code — заглушка под будущую promo-систему (Story 34-2 [Review][Patch]).
    # Поле принимается от клиента, но на текущем этапе игнорируется сервером;
    # discount_amount остаётся 0 до реализации PromoCode.validate(cart, user).
    promo_code = serializers.CharField(
        required=False,
        allow_null=True,
        allow_blank=True,
        max_length=100,
    )

    class Meta:
        """Мета-класс для OrderCreateSerializer"""

        model = Order
        fields = [
            "delivery_address",
            "delivery_method",
            "delivery_date",
            "payment_method",
            "notes",
            "customer_name",
            "customer_email",
            "customer_phone",
            "discount_amount",
            "promo_code",
        ]

    def validate(self, attrs):
        """Валидация данных заказа"""
        request = self.context.get("request")
        if not request:
            raise serializers.ValidationError("Контекст запроса обязателен")

        request_user = getattr(request, "user", None)
        if not request_user or not request_user.is_authenticated:
            raise serializers.ValidationError("Для оформления заказа требуется авторизация")

        user = request_user

        # Получаем корзину
        cart = self._get_user_cart(user)
        if not cart or not cart.items.exists():
            raise serializers.ValidationError("Корзина пуста")

        # Все проблемные позиции разом, в порядке `CartItem.pk`. Исключение, а не
        # `ValidationError`: тело ответа строит вью, числа остаются числами.
        problems = detect_cart_problems(cart.items.select_related("variant__product").order_by("pk"))
        if problems:
            raise CartItemsUnavailable(problems)

        # Валидация способов доставки и оплаты
        payment_method = attrs.get("payment_method")

        # Проверка совместимости для B2B/B2C
        if user and hasattr(user, "role"):
            # Роли с ценой из 1С (VIP, «Спец цена», «Дилер») — оптовые условия:
            # `startswith("wholesale")` их не ловит
            if (user.role.startswith("wholesale") or user.role in ASSIGNED_PRICE_ROLES) and payment_method not in [
                "bank_transfer",
                "payment_on_delivery",
            ]:
                raise serializers.ValidationError(
                    ("Для оптовых покупателей доступны только банковский перевод и " "оплата при получении")
                )

        attrs["_cart"] = cart
        return attrs

    def _get_user_cart(self, user):
        """Получение корзины пользователя"""
        if user:
            return getattr(user, "cart", None)
        return None

    def create(self, validated_data):
        """
        Создание заказа из корзины — делегирует OrderCreateService.

        Результат сервиса отдаётся как есть: `Order` или `PricesChanged`
        (цены позиций изменились, заказа нет) — второй случай разбирает вью.

        Ключ идемпотентности приходит из `context["idempotency_key"]` (заголовок,
        разобранный вью), не из тела запроса. Гонка с тем же ключом мимо обоих
        поисков упирается в ограничение уникальности: тогда отдаётся заказ по ключу.
        """
        from apps.orders.services.order_create import OrderCreateService, find_master_by_idempotency_key

        cart = validated_data.pop("_cart")
        request = self.context.get("request")
        user = None
        if request and request.user and request.user.is_authenticated:
            user = request.user

        delivery_cost = Decimal(str(self.calculate_delivery_cost(validated_data["delivery_method"])))

        idempotency_key = self.context.get("idempotency_key")
        service = OrderCreateService(
            cart=cart,
            user=user,
            validated_data=validated_data,
            delivery_cost=delivery_cost,
            idempotency_key=idempotency_key,
        )
        # Ловим вне `@transaction.atomic` сервиса: его транзакция (или точка сохранения,
        # если запрос уже обёрнут в транзакцию, как в тестах с ATOMIC_REQUESTS)
        # уже откатилась, и соединение пригодно для поиска.
        try:
            return service.create()
        except IntegrityError as exc:
            if idempotency_key is None or not is_idempotency_key_conflict(exc):
                raise
            existing = find_master_by_idempotency_key(user, idempotency_key)
            if existing is None:
                raise
            return existing

    def calculate_delivery_cost(self, delivery_method):
        """Расчет стоимости доставки"""
        delivery_costs = {
            "pickup": 0,
            "courier": 500,
            "post": 300,
            "transport_company": 1000,
            "transport_schedule": 1000,
            # Способ и стоимость согласует персональный специалист после оформления
            "by_agreement": 0,
        }
        return delivery_costs.get(delivery_method, 0)

    def to_representation(self, instance):
        """Возвращаем детальный вид созданного заказа"""
        return OrderDetailSerializer(instance, context=self.context).data


class OrderPriceChangeSerializer(serializers.Serializer):
    """Позиция корзины, цена которой изменилась к моменту оформления."""

    variant_id = serializers.IntegerField()
    product_name = serializers.CharField()
    quantity = serializers.IntegerField()
    old_price = serializers.DecimalField(max_digits=12, decimal_places=2, help_text="Цена из снимка корзины")
    new_price = serializers.DecimalField(max_digits=12, decimal_places=2, help_text="Цена на момент оформления")


class OrderPricesChangedSerializer(serializers.Serializer):
    """Тело ответа 409 `prices_changed`: заказ не создан, снимки корзины обновлены."""

    code = serializers.CharField()
    detail = serializers.CharField()
    items = OrderPriceChangeSerializer(many=True, help_text="Только позиции с изменившейся ценой")
    items_total = serializers.DecimalField(
        max_digits=12, decimal_places=2, help_text="Сумма всех позиций корзины по новым ценам"
    )


class OrderCartItemProblemSerializer(serializers.Serializer):
    """Позиция корзины, которую нельзя заказать: вариант однозначно указан размером, цветом и артикулом."""

    variant_id = serializers.IntegerField()
    product_name = serializers.CharField()
    sku = serializers.CharField()
    color_name = serializers.CharField(help_text="Цвет варианта; пустая строка, если цвета нет")
    size_value = serializers.CharField(help_text="Размер варианта; пустая строка, если размера нет")
    problem = serializers.ChoiceField(
        choices=CART_ITEM_PROBLEM_CHOICES,
        help_text=(
            "`unavailable` — товар или вариант неактивен; `insufficient_stock` — запрошено больше "
            "остатка или минимум заказа больше остатка; `below_min_quantity` — запрошено меньше минимума"
        ),
    )
    requested = serializers.IntegerField(help_text="Количество в корзине")
    available = serializers.IntegerField(
        allow_null=True, help_text="Остаток на складе; только у `insufficient_stock`, иначе null"
    )
    min_quantity = serializers.IntegerField(
        allow_null=True,
        help_text=(
            "Минимум заказа: у `below_min_quantity` и у `insufficient_stock`, когда минимум больше "
            "остатка (позицию не заказать при любом количестве); иначе null"
        ),
    )


class OrderCartItemsUnavailableSerializer(serializers.Serializer):
    """Тело ответа 400 `cart_items_unavailable`: заказ не создан, корзина не изменена."""

    code = serializers.CharField(help_text="Всегда `cart_items_unavailable`")
    detail = serializers.CharField()
    items = OrderCartItemProblemSerializer(many=True, help_text="Все проблемные позиции в порядке позиций корзины")


class OrderErrorCodeSerializer(serializers.Serializer):
    """Отказ оформления с машинным кодом и текстом (например, `price_unavailable`)."""

    code = serializers.CharField()
    detail = serializers.CharField()


class OrderListSerializer(serializers.ModelSerializer):
    """Сериализатор для списка заказов.

    Для мастер-заказов `total_items` агрегируется из субзаказов: direct items
    мастера всегда пусты (все позиции живут в sub_orders), поэтому использовать
    Order.total_items напрямую нельзя — это даст 0 и сломает клиентский контракт.
    """

    customer_display_name = serializers.CharField(read_only=True)
    total_items = serializers.SerializerMethodField()

    def get_total_items(self, obj: Order) -> int:
        if obj.is_master:
            sub_items = [item for sub in obj.sub_orders.all() for item in sub.items.all()]
            if sub_items:
                return sum(item.quantity for item in sub_items)
            # Legacy master (до VAT-split): позиции лежат на самом мастере
        return obj.total_items

    class Meta:
        """Мета-класс для OrderListSerializer"""

        model = Order
        fields = [
            "id",
            "user",
            "order_number",
            "customer_display_name",
            "status",
            "total_amount",
            "delivery_method",
            "payment_method",
            "payment_status",
            "is_master",
            "vat_group",
            "sent_to_1c",
            "created_at",
            "total_items",
        ]
        read_only_fields = [
            "id",
            "user",
            "order_number",
            "customer_display_name",
            "status",
            "total_amount",
            "delivery_method",
            "payment_method",
            "payment_status",
            "is_master",
            "vat_group",
            "sent_to_1c",
            "created_at",
            "total_items",
        ]
