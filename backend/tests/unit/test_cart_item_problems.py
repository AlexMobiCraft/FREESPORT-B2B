"""
Проблемы позиций корзины (`apps.cart.item_problems`): приоритет проверок и поля.

Логика чистая — позиции подменяются простыми объектами с теми же атрибутами,
что у `CartItem` → `ProductVariant` → `Product`, без базы данных.
"""

from types import SimpleNamespace

import pytest

from apps.cart.item_problems import (
    CART_ITEM_PROBLEM_CHOICES,
    CartItemProblem,
    CartItemsUnavailable,
    detect_cart_problems,
    detect_item_problem,
    stock_problem,
)


def make_item(
    *,
    quantity=1,
    stock=10,
    min_order_quantity=1,
    product_active=True,
    variant_active=True,
    variant_id=7,
    name="Защита голени BoyBo",
    article="BBS340",
    color_name="Синий",
    size_value="38",
):
    product = SimpleNamespace(
        name=name, article=article, is_active=product_active, min_order_quantity=min_order_quantity
    )
    variant = SimpleNamespace(
        pk=variant_id,
        product=product,
        # Служебный код варианта: в проблемную позицию попадать не должен
        sku="SKU-7b0d97fe-2",
        color_name=color_name,
        size_value=size_value,
        is_active=variant_active,
        stock_quantity=stock,
    )
    return SimpleNamespace(variant=variant, quantity=quantity)


@pytest.mark.unit
class TestDetectItemProblem:
    def test_no_problem(self):
        assert detect_item_problem(make_item(quantity=3, stock=10)) is None

    def test_exact_stock_is_fine(self):
        assert detect_item_problem(make_item(quantity=10, stock=10)) is None

    def test_insufficient_stock_carries_variant_fields(self):
        problem = detect_item_problem(make_item(quantity=2, stock=0))

        assert problem == CartItemProblem(
            variant_id=7,
            product_name="Защита голени BoyBo",
            sku="BBS340",
            color_name="Синий",
            size_value="38",
            problem="insufficient_stock",
            requested=2,
            available=0,
            min_quantity=None,
        )

    @pytest.mark.parametrize("product_active, variant_active", [(False, True), (True, False), (False, False)])
    def test_inactive_is_unavailable(self, product_active, variant_active):
        problem = detect_item_problem(make_item(product_active=product_active, variant_active=variant_active))

        assert problem is not None
        assert problem.problem == "unavailable"
        assert problem.available is None
        assert problem.min_quantity is None

    def test_inactive_and_short_gives_single_unavailable(self):
        problem = detect_item_problem(make_item(quantity=5, stock=1, variant_active=False))

        assert problem is not None
        assert problem.problem == "unavailable"
        assert problem.available is None

    def test_below_min_quantity(self):
        problem = detect_item_problem(make_item(quantity=2, stock=10, min_order_quantity=5))

        assert problem is not None
        assert problem.problem == "below_min_quantity"
        assert problem.min_quantity == 5
        assert problem.available is None
        assert problem.requested == 2

    def test_min_greater_than_stock_is_insufficient_stock(self):
        problem = detect_item_problem(make_item(quantity=2, stock=3, min_order_quantity=5))

        assert problem is not None
        assert problem.problem == "insufficient_stock"
        assert problem.available == 3
        assert problem.min_quantity == 5

    def test_min_greater_than_zero_stock(self):
        problem = detect_item_problem(make_item(quantity=2, stock=0, min_order_quantity=5))

        assert problem is not None
        assert problem.problem == "insufficient_stock"
        assert problem.available == 0
        assert problem.min_quantity == 5

    def test_short_with_min_within_stock_has_no_min_quantity(self):
        problem = detect_item_problem(make_item(quantity=8, stock=6, min_order_quantity=5))

        assert problem is not None
        assert problem.problem == "insufficient_stock"
        assert problem.available == 6
        assert problem.min_quantity is None

    def test_empty_traits_are_empty_strings(self):
        problem = detect_item_problem(make_item(quantity=2, stock=1, color_name=None, size_value=""))

        assert problem is not None
        assert problem.color_name == ""
        assert problem.size_value == ""


@pytest.mark.unit
class TestStockProblem:
    def test_always_insufficient_stock_even_if_stock_now_enough(self):
        problem = stock_problem(make_item(quantity=3, stock=0), 5)

        assert problem.problem == "insufficient_stock"
        assert problem.available == 5
        assert problem.requested == 3
        assert problem.min_quantity is None

    def test_min_quantity_from_reread_stock(self):
        item = make_item(quantity=6, stock=10, min_order_quantity=5)

        assert stock_problem(item, 4).min_quantity == 5
        assert stock_problem(item, 5).min_quantity is None


@pytest.mark.unit
class TestDetectCartProblems:
    def test_lists_all_problems_in_given_order(self):
        items = [
            make_item(quantity=2, stock=0, variant_id=1, article="A"),
            make_item(quantity=1, stock=10, variant_id=2, article="B"),
            make_item(quantity=3, stock=1, variant_id=3, article="C"),
        ]

        problems = detect_cart_problems(items)

        assert [(p.variant_id, p.available, p.requested) for p in problems] == [(1, 0, 2), (3, 1, 3)]

    def test_empty_when_all_fine(self):
        assert detect_cart_problems([make_item(), make_item(variant_id=2)]) == []

    def test_exception_keeps_items(self):
        problems = detect_cart_problems([make_item(quantity=2, stock=0)])

        exc = CartItemsUnavailable(problems)

        assert exc.items == problems

    def test_choices_cover_all_kinds(self):
        assert [value for value, _label in CART_ITEM_PROBLEM_CHOICES] == [
            "unavailable",
            "insufficient_stock",
            "below_min_quantity",
        ]
