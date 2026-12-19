"""
Проблемы позиций корзины, из-за которых заказ нельзя оформить.

Общий модуль: им пользуется оформление заказа (проверка в `OrderCreateSerializer`
и отказ при гонке за остаток в `OrderCreateService`) и корзина — поле `order_problem`
позиции в `CartItemSerializer`, по нему страница корзины подсвечивает позиции.
Из `apps.orders` ничего не импортирует, чтобы не было цикла импортов.

Сравнение идёт с `stock_quantity`, а не с `available_quantity`: в
`reserved_quantity` входит и собственная корзина покупателя.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass
from typing import Any, Literal

ProblemKind = Literal["unavailable", "insufficient_stock", "below_min_quantity"]

PROBLEM_UNAVAILABLE: ProblemKind = "unavailable"
PROBLEM_INSUFFICIENT_STOCK: ProblemKind = "insufficient_stock"
PROBLEM_BELOW_MIN_QUANTITY: ProblemKind = "below_min_quantity"

# На эти choices ссылается SPECTACULAR_SETTINGS["ENUM_NAME_OVERRIDES"] (CartItemProblemEnum).
CART_ITEM_PROBLEM_CHOICES = (
    (PROBLEM_UNAVAILABLE, "Товар или вариант больше недоступен"),
    (PROBLEM_INSUFFICIENT_STOCK, "Недостаточно товара на складе"),
    (PROBLEM_BELOW_MIN_QUANTITY, "Количество меньше минимального"),
)


@dataclass(frozen=True)
class CartItemProblem:
    """
    Проблемная позиция корзины: поля совпадают с телом ответа `cart_items_unavailable`.

    `available` — только у `insufficient_stock`; `min_quantity` — у
    `below_min_quantity` и у `insufficient_stock`, когда минимум заказа больше
    остатка (позицию не заказать при любом количестве). Пустые цвет и размер — `""`.
    `sku` — артикул товара (`Product.article`), не служебный код варианта; пустой — `""`.
    """

    variant_id: int
    product_name: str
    sku: str
    color_name: str
    size_value: str
    problem: ProblemKind
    requested: int
    available: int | None = None
    min_quantity: int | None = None


class CartItemsUnavailable(Exception):
    """Заказ нельзя оформить: в корзине есть проблемные позиции (порядок — по `CartItem.pk`)."""

    def __init__(self, items: list[CartItemProblem]):
        super().__init__(f"Проблемных позиций корзины: {len(items)}")
        self.items = items


def _effective_min_quantity(product: Any) -> int | None:
    """Минимум заказа товара, если он больше единицы; иначе `None`."""
    min_quantity = getattr(product, "min_order_quantity", None) or 1
    return min_quantity if min_quantity > 1 else None


def _build(item: Any, problem: ProblemKind, available: int | None, min_quantity: int | None) -> CartItemProblem:
    variant = item.variant
    return CartItemProblem(
        variant_id=variant.pk,
        product_name=variant.product.name,
        sku=variant.product.article,
        color_name=variant.color_name or "",
        size_value=variant.size_value or "",
        problem=problem,
        requested=item.quantity,
        available=available,
        min_quantity=min_quantity,
    )


def stock_problem(item: Any, stock_quantity: int) -> CartItemProblem:
    """
    Нехватка остатка — всегда `insufficient_stock`, даже если остаток уже не меньше
    запрошенного (отказ при гонке: остаток перечитан после неудачного списания).

    `min_quantity` — когда минимум заказа больше этого остатка.
    """
    min_quantity = _effective_min_quantity(item.variant.product)
    if min_quantity is not None and min_quantity <= stock_quantity:
        min_quantity = None
    return _build(item, PROBLEM_INSUFFICIENT_STOCK, stock_quantity, min_quantity)


def detect_item_problem(item: Any) -> CartItemProblem | None:
    """
    Одна проблема позиции по приоритету или `None`, если позицию можно заказать.

    (1) товар или вариант неактивен; (2) минимум заказа больше остатка;
    (3) запрошено больше остатка; (4) запрошено меньше минимума.
    """
    variant = item.variant
    product = variant.product
    if not product.is_active or not variant.is_active:
        return _build(item, PROBLEM_UNAVAILABLE, None, None)

    stock_quantity = variant.stock_quantity
    min_quantity = _effective_min_quantity(product)
    if (min_quantity is not None and min_quantity > stock_quantity) or item.quantity > stock_quantity:
        return stock_problem(item, stock_quantity)

    if min_quantity is not None and item.quantity < min_quantity:
        return _build(item, PROBLEM_BELOW_MIN_QUANTITY, None, min_quantity)

    return None


def detect_cart_problems(items: Iterable[Any]) -> list[CartItemProblem]:
    """Проблемы всех позиций в порядке перебора `items` (без проблем — пустой список)."""
    return [problem for problem in map(detect_item_problem, items) if problem is not None]
