"""Разбор снимка `OrderItem.variant_info` на размер и цвет (spec-variant-attributes-in-order-and-cart)."""

from types import SimpleNamespace

import pytest

from apps.orders.models import OrderItem


@pytest.mark.unit
class TestSplitVariantInfo:
    @pytest.mark.parametrize(
        ("variant_info", "expected"),
        [
            pytest.param("Размер: L, Цвет: Черный", ("L", "Черный"), id="size-and-color"),
            # Запятая внутри размера не режет значение: разделитель — только «, Цвет: ».
            pytest.param("Размер: 2х7,5кг", ("2х7,5кг", ""), id="size-only-with-comma"),
            pytest.param("Размер: 2х7,5кг, Цвет: Синий", ("2х7,5кг", "Синий"), id="comma-size-and-color"),
            pytest.param("Цвет: Синий", ("", "Синий"), id="color-only"),
            pytest.param("", ("", ""), id="empty"),
            pytest.param(None, ("", ""), id="none"),
            pytest.param("Рост 140", ("", ""), id="unrecognized"),
            pytest.param("Цвет Синий, Размер: L", ("", ""), id="unrecognized-order"),
        ],
    )
    def test_matrix(self, variant_info, expected):
        assert OrderItem.split_variant_info(variant_info) == expected

    def test_properties_read_snapshot_and_keep_it_unchanged(self):
        item = OrderItem(variant_info="Рост 140")

        assert (item.variant_size, item.variant_color) == ("", "")
        assert item.variant_info == "Рост 140"

        item.variant_info = "Размер: 32"
        assert (item.variant_size, item.variant_color) == ("32", "")

    @pytest.mark.parametrize(
        ("size_value", "color_name"),
        [("L", "Черный"), ("2х7,5кг", ""), ("", "Синий"), ("", "")],
    )
    def test_round_trip_with_build_snapshot(self, size_value, color_name):
        """Разбор обратен формату `build_snapshot`: формат и разбор живут рядом и не расходятся."""
        variant = SimpleNamespace(size_value=size_value, color_name=color_name, sku="SKU", vat_rate=None)
        info = OrderItem.build_snapshot(None, variant)["variant_info"]

        assert OrderItem.split_variant_info(info) == (size_value, color_name)
