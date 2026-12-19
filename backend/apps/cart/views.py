"""
Views для корзины покупок
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import transaction
from django.db.models import Prefetch, prefetch_related_objects
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import mixins, permissions, serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import NotFound
from rest_framework.response import Response

if TYPE_CHECKING:
    pass  # Пока не используем TYPE_CHECKING импорты

from .models import Cart, CartItem
from .serializers import CartItemCreateSerializer, CartItemSerializer, CartItemUpdateSerializer, CartSerializer


class CartViewSet(mixins.ListModelMixin, viewsets.GenericViewSet):
    """
    ViewSet для управления корзиной пользователя
    Использует GenericViewSet + ListModelMixin
    так как корзина имеет специфичную логику
    """

    # Поддерживаем гостевые корзины
    permission_classes = [permissions.AllowAny]
    serializer_class = CartSerializer
    queryset = Cart.objects.all()  # Базовый queryset для Pylance

    def get_queryset(self):
        """Получить корзину текущего пользователя или гостя"""
        if self.request.user.is_authenticated:
            return Cart.objects.filter(user=self.request.user)
        else:
            # Для гостевых пользователей
            session_key = self.request.session.session_key
            if session_key:
                return Cart.objects.filter(session_key=session_key)
            return Cart.objects.none()

    def get_or_create_cart(self):
        """Получить или создать корзину для пользователя/гостя"""
        if self.request.user.is_authenticated:
            cart, created = Cart.objects.get_or_create(user=self.request.user)
        else:
            # Для гостевых пользователей
            if not self.request.session.session_key:
                self.request.session.create()
            session_key = self.request.session.session_key
            cart, created = Cart.objects.get_or_create(session_key=session_key)
        return cart

    @extend_schema(
        summary="Получить корзину",
        description="Получение содержимого корзины пользователя с ценами",
        tags=["Cart"],
    )
    def list(self, request, *args, **kwargs):
        """Получить содержимое корзины"""
        cart = self.get_or_create_cart()
        # Позиции — в порядке добавления (по pk): правки количества его не меняют.
        # Сериализатор позиций и `total_amount` читают один и тот же prefetch.
        prefetch_related_objects(
            [cart],
            Prefetch("items", queryset=CartItem.objects.select_related("variant__product").order_by("pk")),
        )
        serializer = self.get_serializer(cart)
        return Response(serializer.data)

    @extend_schema(
        summary="Очистить корзину",
        description="Удаление всех товаров из корзины",
        tags=["Cart"],
    )
    @action(detail=False, methods=["delete"])
    def clear(self, request):
        """Очистить корзину"""
        cart = self.get_or_create_cart()
        cart.clear()
        return Response(status=status.HTTP_204_NO_CONTENT)


class CartItemViewSet(viewsets.ModelViewSet):
    """
    ViewSet для управления элементами корзины
    """

    permission_classes = [permissions.AllowAny]
    queryset = CartItem.objects.all()  # Базовый queryset для Pylance
    serializer_class = CartItemSerializer

    if TYPE_CHECKING:
        cart_item: CartItem  # Для типизации динамически создаваемого атрибута

    def get_queryset(self):
        """Получить элементы корзины текущего пользователя"""
        if self.request.user.is_authenticated:
            try:
                cart = Cart.objects.get(user=self.request.user)
                return CartItem.objects.filter(cart=cart).select_related("variant__product")
            except Cart.DoesNotExist:
                return CartItem.objects.none()
        else:
            session_key = self.request.session.session_key
            if session_key:
                try:
                    cart = Cart.objects.get(session_key=session_key)
                    return CartItem.objects.filter(cart=cart).select_related("variant__product")
                except Cart.DoesNotExist:
                    return CartItem.objects.none()
            return CartItem.objects.none()

    def get_serializer_class(self):
        """Выбор serializer в зависимости от действия"""
        if self.action == "create":
            return CartItemCreateSerializer
        elif self.action in ["update", "partial_update"]:
            return CartItemUpdateSerializer
        return CartItemSerializer

    def get_or_create_cart(self):
        """Получить или создать корзину для пользователя/гостя"""
        if self.request.user.is_authenticated:
            cart, created = Cart.objects.get_or_create(user=self.request.user)
        else:
            if not self.request.session.session_key:
                self.request.session.create()
            session_key = self.request.session.session_key
            cart, created = Cart.objects.get_or_create(session_key=session_key)
        return cart

    def perform_create(self, serializer):
        """
        Добавить вариант товара в корзину с логикой объединения.

        Остаток сверяется с суммой «в корзине + добавляемое»: сериализатор видит только
        добавляемое. Отказ — 400 `{"quantity": [...]}`, корзина и резерв не меняются.
        """
        from apps.products.models import ProductVariant

        cart = self.get_or_create_cart()
        variant_id = serializer.validated_data["variant_id"]
        quantity = serializer.validated_data["quantity"]

        # Получаем цену для текущего пользователя
        user = self.request.user if self.request.user.is_authenticated else None

        try:
            with transaction.atomic():
                # Корзина блокируется первой, как в OrderCreateService, — иначе взаимная
                # блокировка с оформлением. Эта же блокировка выстраивает два одновременных
                # первых POST одного варианта: без неё оба создают позицию, и второй падает
                # IntegrityError по unique_together (500).
                cart = Cart.objects.select_for_update().get(pk=cart.pk)
                variant = ProductVariant.objects.select_related("product").get(pk=variant_id)
                cart_item = CartItem.objects.filter(cart=cart, variant=variant).first()
                in_cart = cart_item.quantity if cart_item else 0

                if in_cart + quantity > variant.stock_quantity:
                    msg = f"Недостаточно товара на складе. Доступно: {variant.stock_quantity}"
                    raise serializers.ValidationError({"quantity": [msg]})

                if cart_item:
                    # Если есть, увеличиваем количество
                    cart_item.quantity += quantity
                    cart_item.save()
                    self.cart_item = cart_item
                else:
                    # Если нет, создаем новый элемент с снимком цены
                    self.cart_item = CartItem.objects.create(
                        cart=cart,
                        variant=variant,
                        quantity=quantity,
                        price_snapshot=variant.get_price_for_user(user),
                    )
        except DjangoValidationError as exc:
            # Остаток или активность изменились между проверкой и CartItem.full_clean()
            raise serializers.ValidationError({"quantity": exc.messages}) from exc

    def perform_update(self, serializer):
        """Изменить количество позиции; отказ модели при гонке — 400, а не 500"""
        try:
            with transaction.atomic():
                # Тот же порядок блокировок, что и в добавлении: сначала корзина
                Cart.objects.select_for_update().get(pk=serializer.instance.cart_id)
                # Позиция и вариант прочитаны до блокировки: пока PATCH ждал, их могли
                # изменить, а позицию — удалить оформлением (save() вставил бы её заново)
                item = CartItem.objects.select_related("variant__product").filter(pk=serializer.instance.pk).first()
                if item is None:
                    raise NotFound()
                serializer.instance = item
                serializer.save()
        except DjangoValidationError as exc:
            raise serializers.ValidationError({"non_field_errors": exc.messages}) from exc

    @extend_schema(
        summary="Список товаров в корзине",
        description="Получение списка всех товаров в корзине пользователя",
        responses={200: CartItemSerializer(many=True)},
        tags=["Cart Items"],
    )
    def list(self, request, *args, **kwargs):
        """Получить список товаров в корзине"""
        return super().list(request, *args, **kwargs)

    @extend_schema(
        summary="Детали товара в корзине",
        description="Получение детальной информации о товаре в корзине",
        responses={
            200: CartItemSerializer,
            404: OpenApiResponse(description="Товар в корзине не найден"),
        },
        tags=["Cart Items"],
    )
    def retrieve(self, request, *args, **kwargs):
        """Получить детали товара в корзине"""
        return super().retrieve(request, *args, **kwargs)

    @extend_schema(
        summary="Добавить вариант товара в корзину",
        description=(
            "Добавление варианта товара (variant_id) в корзину с автоматическим "
            "объединением одинаковых вариантов. Цена фиксируется в момент добавления."
        ),
        responses={
            201: CartItemSerializer,
            400: OpenApiResponse(
                description=(
                    "Ошибки валидации: вариант не найден или неактивен; вместе с уже лежащим "
                    'в корзине запрошено больше остатка — {"quantity": ["Недостаточно товара на складе. Доступно: N"]}'
                )
            ),
        },
        tags=["Cart Items"],
    )
    def create(self, request, *args, **kwargs):
        """Добавить товар в корзину"""
        serializer = self.get_serializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        self.perform_create(serializer)

        # Возвращаем сериализованный cart_item
        response_serializer = CartItemSerializer(self.cart_item, context={"request": request})
        return Response(response_serializer.data, status=status.HTTP_201_CREATED)

    @extend_schema(
        summary="Обновить количество товара",
        description="Полное изменение товара в корзине",
        request=CartItemUpdateSerializer,
        responses={
            200: CartItemSerializer,
            400: OpenApiResponse(description="Ошибки валидации"),
            404: OpenApiResponse(description="Товар в корзине не найден"),
        },
        tags=["Cart Items"],
    )
    def update(self, request, *args, **kwargs):
        """Обновить количество товара в корзине"""
        return super().update(request, *args, **kwargs)

    @extend_schema(
        summary="Частичное обновление товара",
        description="Частичное изменение количества товара в корзине",
        request=CartItemUpdateSerializer,
        responses={
            200: CartItemSerializer,
            400: OpenApiResponse(description="Ошибки валидации"),
            404: OpenApiResponse(description="Товар в корзине не найден"),
        },
        tags=["Cart Items"],
    )
    def partial_update(self, request, *args, **kwargs):
        """Частичное обновление товара в корзине"""
        instance = self.get_object()
        serializer = self.get_serializer(instance, data=request.data, partial=True)
        serializer.is_valid(raise_exception=True)
        self.perform_update(serializer)

        # Возвращаем полный CartItem (не только quantity)
        # Frontend ожидает полный объект с id, product, variant и т.д.
        response_serializer = CartItemSerializer(serializer.instance, context={"request": request})
        return Response(response_serializer.data)

    @extend_schema(
        summary="Удалить товар из корзины",
        description="Удаление товара из корзины",
        tags=["Cart Items"],
    )
    def destroy(self, request, *args, **kwargs):
        """Удалить товар из корзины"""
        return super().destroy(request, *args, **kwargs)
