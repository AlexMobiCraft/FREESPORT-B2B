"""
API Views для заказов OPTISPORT
Поддерживает создание заказов из корзины и просмотр деталей
"""

import re
import uuid
from typing import cast

from django.db import transaction
from django.db.models import prefetch_related_objects
from django_filters.rest_framework import DjangoFilterBackend
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiExample,
    OpenApiParameter,
    OpenApiResponse,
    PolymorphicProxySerializer,
    extend_schema,
)
from rest_framework import permissions, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import ValidationError
from rest_framework.request import Request
from rest_framework.response import Response

from apps.cart.item_problems import CartItemsUnavailable
from apps.common.api_schema import FieldValidationErrorResponseSerializer

from .models import Order
from .serializers import (
    OrderCartItemsUnavailableSerializer,
    OrderCreateSerializer,
    OrderDetailSerializer,
    OrderErrorCodeSerializer,
    OrderListSerializer,
    OrderPricesChangedSerializer,
)
from .services.order_create import PricesChanged

PRICES_CHANGED_DETAIL = "Цены изменились. Проверьте сумму заказа"
CART_ITEMS_UNAVAILABLE_CODE = "cart_items_unavailable"
CART_ITEMS_UNAVAILABLE_DETAIL = (
    "Некоторые позиции корзины нельзя заказать. Исправьте их в корзине и повторите оформление."
)
IDEMPOTENCY_KEY_HEADER = "Idempotency-Key"
INVALID_IDEMPOTENCY_KEY_CODE = "invalid_idempotency_key"
INVALID_IDEMPOTENCY_KEY_DETAIL = "Заголовок Idempotency-Key должен содержать UUID"
# Канонический текстовый вид UUID (RFC 9562): 32 шестнадцатеричные цифры группами 8-4-4-4-12
CANONICAL_UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


class InvalidIdempotencyKey(Exception):
    """Заголовок `Idempotency-Key` есть, но это не UUID."""


def parse_idempotency_key(request: Request) -> uuid.UUID | None:
    """
    Ключ идемпотентности из заголовка `Idempotency-Key`.

    Заголовка нет или он пустой — `None` (оформление как без ключа);
    не UUID в каноническом виде `8-4-4-4-12` — `InvalidIdempotencyKey`.
    `uuid.UUID()` сам по себе не годится: он выбрасывает дефисы в любых позициях,
    фигурные скобки и префикс `urn:uuid:`, и структурно неверное значение стало бы ключом.
    """
    raw = request.headers.get(IDEMPOTENCY_KEY_HEADER)
    if raw is None or not raw.strip():
        return None
    value = raw.strip()
    if not CANONICAL_UUID_RE.fullmatch(value):
        raise InvalidIdempotencyKey(raw)
    return uuid.UUID(value)


class OrderViewSet(viewsets.ModelViewSet):
    """ViewSet для управления заказами.

    Клиенту доступны только мастер-заказы (`is_master=True`). Субзаказы
    (`is_master=False`, `parent_order=<master>`) — внутренняя структура для
    экспорта в 1С (разбивка по ставкам НДС согласно Story 34-2/34-3) и
    скрыты во всех клиентских endpoint (list/retrieve/cancel → 404 при
    попытке обратиться к id субзаказа).
    """

    filter_backends = [DjangoFilterBackend]
    filterset_fields = ["status"]

    def get_permissions(self):
        """
        Настройка прав доступа: только авторизованные пользователи.
        Гостевой checkout не поддерживается: customer_code нужен для нумерации
        заказа и присваивается пользователю автоматически при первом заказе.
        """
        return [permissions.IsAuthenticated()]

    def get_serializer_class(self):
        """Выбор сериализатора в зависимости от действия"""
        if self.action == "create":
            return OrderCreateSerializer
        elif self.action == "list":
            return OrderListSerializer
        return OrderDetailSerializer

    def get_queryset(self):
        """Получить мастер-заказы пользователя (субзаказы клиенту не видны)."""
        user = self.request.user
        if user.is_authenticated:
            return (
                Order.objects.filter(user=user, is_master=True)
                .select_related("user")
                .prefetch_related(
                    "items__product",
                    "items__variant",
                    "sub_orders__items__product",
                    "sub_orders__items__variant",
                )
                .order_by("-created_at")
            )
        return Order.objects.none()

    @extend_schema(
        summary="Список заказов",
        description=(
            "Возвращает только мастер-заказы пользователя (`is_master=True`). "
            "Субзаказы — внутренняя разбивка по ставкам НДС для экспорта в 1С "
            "и клиенту не видны."
        ),
        responses={
            200: OrderListSerializer(many=True),
            401: OpenApiResponse(description="Пользователь не авторизован"),
        },
        tags=["Orders"],
    )
    def list(self, request, *args, **kwargs):
        """Получить список заказов пользователя"""
        return super().list(request, *args, **kwargs)

    @extend_schema(
        summary="Детали заказа",
        description=(
            "Получение детальной информации о мастер-заказе. Поле `items` "
            "агрегирует позиции всех связанных субзаказов, `subtotal`, "
            "`total_items`, `calculated_total` считаются суммарно. Попытка "
            "открыть id субзаказа (`is_master=False`) возвращает 404."
        ),
        responses={
            200: OrderDetailSerializer,
            401: OpenApiResponse(description="Пользователь не авторизован"),
            404: OpenApiResponse(description="Заказ не найден"),
        },
        tags=["Orders"],
    )
    def retrieve(self, request, *args, **kwargs):
        """Получить детали заказа"""
        return super().retrieve(request, *args, **kwargs)

    @extend_schema(
        summary="Создание заказа",
        description=(
            "Создание нового заказа из корзины пользователя. Цена каждой позиции "
            "пересчитывается в момент оформления. Если цена хоть одной позиции "
            "разошлась со снимком корзины, заказ не создаётся: снимки обновляются, "
            "ответ 409 `prices_changed` перечисляет изменившиеся позиции и новую "
            "сумму позиций; повторная отправка оформляет заказ по новым ценам. "
            "Если позиции корзины нельзя заказать (товар неактивен, не хватает остатка, "
            "количество меньше минимума), заказ не создаётся: ответ 400 "
            "`cart_items_unavailable` перечисляет все такие позиции с цветом, размером "
            "и артикулом; корзина не меняется. "
            "Необязательный заголовок `Idempotency-Key` (UUID) делает оформление идемпотентным: "
            "если у пользователя уже есть заказ с этим ключом, ответ 201 возвращает его "
            "в текущем состоянии, нового заказа нет, данные формы повтора не применяются. "
            "Отказы 400 и 409 ключ не расходуют."
        ),
        parameters=[
            OpenApiParameter(
                name=IDEMPOTENCY_KEY_HEADER,
                type=OpenApiTypes.UUID,
                location=OpenApiParameter.HEADER,
                required=False,
                description=(
                    "Ключ идемпотентности оформления (UUID). Повтор с тем же ключом возвращает "
                    "уже созданный заказ. Пустое значение равно отсутствию заголовка; "
                    "не UUID в каноническом виде `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` — "
                    "400 `invalid_idempotency_key`."
                ),
            )
        ],
        request=OrderCreateSerializer,
        responses={
            201: OrderDetailSerializer,
            400: OpenApiResponse(
                response=PolymorphicProxySerializer(
                    component_name="OrderCreateErrorResponse",
                    serializers=[
                        FieldValidationErrorResponseSerializer,
                        OrderErrorCodeSerializer,
                        OrderCartItemsUnavailableSerializer,
                    ],
                    resource_type_field_name=None,
                    many=False,
                ),
                description=(
                    "Ошибки валидации, пустая корзина, товар без цены, позиции корзины, "
                    "которые нельзя заказать (`cart_items_unavailable`), или заголовок "
                    "`Idempotency-Key` не UUID (`invalid_idempotency_key`)"
                ),
                examples=[
                    OpenApiExample(
                        "Пустая корзина",
                        value={"non_field_errors": ["Корзина пуста"]},
                        media_type="application/json",
                    ),
                    OpenApiExample(
                        "Товар без цены",
                        value={"code": "price_unavailable", "detail": "Мяч футбольный сейчас недоступен для заказа"},
                        media_type="application/json",
                    ),
                    OpenApiExample(
                        "Ключ идемпотентности не UUID",
                        value={"code": INVALID_IDEMPOTENCY_KEY_CODE, "detail": INVALID_IDEMPOTENCY_KEY_DETAIL},
                        media_type="application/json",
                    ),
                    OpenApiExample(
                        "Позиции корзины нельзя заказать",
                        value={
                            "code": CART_ITEMS_UNAVAILABLE_CODE,
                            "detail": CART_ITEMS_UNAVAILABLE_DETAIL,
                            "items": [
                                {
                                    "variant_id": 42,
                                    "product_name": "Защита голени BoyBo",
                                    "sku": "BBS340",
                                    "color_name": "Синий",
                                    "size_value": "38",
                                    "problem": "insufficient_stock",
                                    "requested": 2,
                                    "available": 0,
                                    "min_quantity": None,
                                }
                            ],
                        },
                        media_type="application/json",
                    ),
                ],
            ),
            401: OpenApiResponse(description="Пользователь не авторизован"),
            409: OpenApiResponse(
                response=OrderPricesChangedSerializer,
                description="Цены позиций изменились: заказ не создан, корзина обновлена",
                examples=[
                    OpenApiExample(
                        "Цены изменились",
                        value={
                            "code": "prices_changed",
                            "detail": PRICES_CHANGED_DETAIL,
                            "items": [
                                {
                                    "variant_id": 42,
                                    "product_name": "Мяч футбольный",
                                    "quantity": 2,
                                    "old_price": "800.00",
                                    "new_price": "1000.00",
                                }
                            ],
                            "items_total": "2500.00",
                        },
                        media_type="application/json",
                    )
                ],
            ),
        },
        tags=["Orders"],
    )
    def create(self, request, *args, **kwargs):
        """Создать новый заказ из корзины; повтор с тем же `Idempotency-Key` получает прежний заказ."""
        try:
            idempotency_key = parse_idempotency_key(request)
        except InvalidIdempotencyKey:
            return Response(
                {"code": INVALID_IDEMPOTENCY_KEY_CODE, "detail": INVALID_IDEMPOTENCY_KEY_DETAIL},
                status=status.HTTP_400_BAD_REQUEST,
            )

        # Повтор после потери ответа: корзина уже пуста, и `validate` ответил бы «Корзина пуста»
        if idempotency_key is not None:
            existing = self._find_by_idempotency_key(idempotency_key)
            if existing is not None:
                return self._order_created_response(existing)

        serializer = self.get_serializer(
            data=request.data,
            context={"request": request, "idempotency_key": idempotency_key},
        )
        try:
            try:
                serializer.is_valid(raise_exception=True)
            except (ValidationError, CartItemsUnavailable):
                # Одновременный повтор мог пройти поиск выше до коммита первого запроса
                # и упасть в `validate` — на «Корзина пуста» или, если в корзине к этому
                # времени уже лежит недоступная позиция, на `cart_items_unavailable`.
                # Ищем ещё раз, уже после отказа; промах — прежний отказ (400 ниже)
                if idempotency_key is not None:
                    existing = self._find_by_idempotency_key(idempotency_key)
                    if existing is not None:
                        return self._order_created_response(existing)
                raise
            order = serializer.save()
        except CartItemsUnavailable as exc:
            # Позиции корзины нельзя заказать (проверка корзины или гонка за остаток):
            # заказа нет, корзина не изменена. Тело строит сериализатор — числа числами.
            body = OrderCartItemsUnavailableSerializer(
                {
                    "code": CART_ITEMS_UNAVAILABLE_CODE,
                    "detail": CART_ITEMS_UNAVAILABLE_DETAIL,
                    "items": exc.items,
                }
            ).data
            return Response(body, status=status.HTTP_400_BAD_REQUEST)

        # Цены изменились: заказа нет, снимки корзины уже обновлены сервисом.
        # Ответ без исключения — обновление снимков фиксируется коммитом.
        if isinstance(order, PricesChanged):
            body = OrderPricesChangedSerializer(
                {
                    "code": "prices_changed",
                    "detail": PRICES_CHANGED_DETAIL,
                    "items": order.items,
                    "items_total": order.items_total,
                }
            ).data
            return Response(body, status=status.HTTP_409_CONFLICT)

        return self._order_created_response(order)

    def _find_by_idempotency_key(self, idempotency_key: uuid.UUID) -> Order | None:
        """Мастер-заказ текущего пользователя с этим ключом: чужой ключ ничего не находит."""
        return cast("Order | None", self.get_queryset().filter(idempotency_key=idempotency_key).first())

    def _order_created_response(self, order: Order) -> Response:
        """Ответ 201 с заказом — одинаковый для нового заказа и для повтора по ключу."""
        # Наполняем prefetch cache на уже полученном объекте без лишнего root SELECT
        # по Order.pk. У мастера, созданного с разбивкой, direct items всегда пусты,
        # поэтому достаточно префетчить sub_orders/items path (уже загруженное
        # через `get_queryset` повторно не запрашивается).
        prefetch_related_objects(
            [order],
            "sub_orders__items__product",
            "sub_orders__items__variant",
        )
        detail_serializer = OrderDetailSerializer(order, context={"request": self.request})
        return Response(detail_serializer.data, status=status.HTTP_201_CREATED)

    @extend_schema(
        summary="Отмена заказа",
        description=(
            "Отмена мастер-заказа пользователем (только для статусов "
            "pending, confirmed). Отмена каскадно проставляет статус "
            "`cancelled` у всех субзаказов. Попытка отменить субзаказ "
            "напрямую возвращает 404."
        ),
        responses={
            200: OrderDetailSerializer,
            400: OpenApiResponse(
                description="Заказ не может быть отменен",
                examples=[
                    OpenApiExample(
                        "Неверный статус",
                        value={"error": "Заказ не может быть отменен в текущем статусе"},
                        media_type="application/json",
                    )
                ],
            ),
            401: OpenApiResponse(description="Пользователь не авторизован"),
            404: OpenApiResponse(description="Заказ не найден"),
        },
        tags=["Orders"],
    )
    @action(detail=True, methods=["post"])
    def cancel(self, request, pk=None):
        """Отменить мастер-заказ (субзаказы отменяются каскадно).

        Субзаказы возвращают 404 за счёт фильтра is_master=True в get_queryset.
        """
        order = self.get_object()

        self.check_object_permissions(request, order)

        if pk is not None and str(pk) != str(order.pk):
            return Response(
                {"error": "Идентификатор заказа не совпадает с найденным объектом"},
                status=status.HTTP_400_BAD_REQUEST,
            )

        if not order.is_master:
            return Response(
                {"error": "Субзаказ не может быть отменён напрямую"},
                status=status.HTTP_404_NOT_FOUND,
            )

        with transaction.atomic():
            # Порядок блокировок тот же, что у подтверждения выгрузки в 1С и импорта
            # статусов: сначала субзаказы, затем мастер. Обратный порядок давал
            # взаимную блокировку с частичной выгрузкой.
            list(
                Order.objects.select_for_update()
                .filter(parent_order_id=order.pk)
                .order_by("pk")
                .values_list("pk", flat=True)
            )
            # Статус проверяется под блокировкой: экземпляр get_object мог быть
            # прочитан до коммита выгрузки, которая перевела заказ «В обработку».
            master = Order.objects.select_for_update().get(pk=order.pk)
            if master.status not in ["pending", "confirmed"]:
                order_identifier = f" {pk}" if pk is not None else ""
                return Response(
                    {"error": (f"Заказ{order_identifier} не может быть отменен " f"в текущем статусе")},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            master.status = "cancelled"
            # update_fields: не перезаписывать sent_to_1c и другие поля, которые
            # параллельно меняет обмен с 1С.
            master.save(update_fields=["status", "updated_at"])
            master.sub_orders.update(status="cancelled")

        serializer = self.get_serializer(self.get_queryset().get(pk=master.pk))
        return Response(serializer.data)
