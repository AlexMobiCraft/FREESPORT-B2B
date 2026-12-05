"""
Unit-тесты для OrderStatusImportService.

Тесты для Story 5.1: Сервис импорта статусов (OrderStatusImportService)
Покрывают AC1-AC9.
"""

import logging
from datetime import date, timedelta
from typing import cast
from unittest.mock import MagicMock, patch
from zoneinfo import ZoneInfo

import pytest
from defusedxml import ElementTree as ET
from defusedxml.common import DefusedXmlException
from django.db import OperationalError
from django.test.utils import override_settings
from django.utils import timezone

from apps.orders.constants import MAX_ERRORS, ORDER_ID_PREFIX, STATUS_MAPPING, STATUS_MAPPING_LOWER, ProcessingStatus
from apps.orders.models import Order
from apps.orders.services.order_status_import import ImportResult, OrderStatusImportService, OrderUpdateData
from tests.conftest import get_unique_suffix

pytestmark = pytest.mark.django_db


# =============================================================================
# Helper Functions
# =============================================================================


def build_test_xml(
    order_id: str = "order-123",
    order_number: str = "FS-TEST-001",
    status: str = "Отгружен",
    paid_date: str | None = None,
    shipped_date: str | None = None,
) -> str:
    """Генерирует тестовый XML в формате CommerceML 3.1."""
    requisites = f"""
        <ЗначениеРеквизита>
            <Наименование>СтатусЗаказа</Наименование>
            <Значение>{status}</Значение>
        </ЗначениеРеквизита>
    """
    if paid_date:
        requisites += f"""
        <ЗначениеРеквизита>
            <Наименование>ДатаОплаты</Наименование>
            <Значение>{paid_date}</Значение>
        </ЗначениеРеквизита>
        """
    if shipped_date:
        requisites += f"""
        <ЗначениеРеквизита>
            <Наименование>ДатаОтгрузки</Наименование>
            <Значение>{shipped_date}</Значение>
        </ЗначениеРеквизита>
        """

    return f"""<?xml version="1.0" encoding="UTF-8"?>
<КоммерческаяИнформация ВерсияСхемы="3.1" ДатаФормирования="2026-02-02T12:00:00">
    <Контейнер>
        <Документ>
            <Ид>{order_id}</Ид>
            <Номер>{order_number}</Номер>
            <Дата>2026-02-02</Дата>
            <ХозОперация>Заказ товара</ХозОперация>
            <ЗначенияРеквизитов>
                {requisites}
            </ЗначенияРеквизитов>
        </Документ>
    </Контейнер>
</КоммерческаяИнформация>
"""


def build_multi_order_xml(orders: list[dict]) -> str:
    """Генерирует XML с несколькими заказами."""
    containers = []
    for order in orders:
        order_id = order.get("order_id", "order-1")
        order_number = order.get("order_number", "FS-TEST")
        status = order.get("status", "Отгружен")

        containers.append(
            f"""
        <Контейнер>
            <Документ>
                <Ид>{order_id}</Ид>
                <Номер>{order_number}</Номер>
                <Дата>2026-02-02</Дата>
                <ХозОперация>Заказ товара</ХозОперация>
                <ЗначенияРеквизитов>
                    <ЗначениеРеквизита>
                        <Наименование>СтатусЗаказа</Наименование>
                        <Значение>{status}</Значение>
                    </ЗначениеРеквизита>
                </ЗначенияРеквизитов>
            </Документ>
        </Контейнер>
        """
        )

    return f"""<?xml version="1.0" encoding="UTF-8"?>
<КоммерческаяИнформация ВерсияСхемы="3.1" ДатаФормирования="2026-02-02T12:00:00">
    {''.join(containers)}
</КоммерческаяИнформация>
"""


def _make_mock_order(**overrides):
    """Создать mock заказа с дефолтными атрибутами (legacy order без sub_orders)."""
    mock = MagicMock()
    mock.is_master = True
    mock.sub_orders.exists.return_value = False
    mock.parent_order_id = None
    mock.status = "pending"
    mock.status_1c = ""
    mock.paid_at = None
    mock.shipped_at = None
    mock.sent_to_1c = False
    mock.sent_to_1c_at = None
    mock.payment_status = "pending"
    for k, v in overrides.items():
        setattr(mock, k, v)
    return mock


# =============================================================================
# Test Classes
# =============================================================================


@pytest.mark.unit
class TestStatusMapping:
    """Тесты маппинга статусов 1С → OPTISPORT (AC3)."""

    def test_status_mapping_all_statuses(self):
        """AC9 4.3: Проверка всех 6 статусов маппинга."""
        # ARRANGE / ACT / ASSERT
        expected_mappings = {
            "ОжидаетОбработки": "processing",
            "Подтвержден": "confirmed",
            "Отгружен": "shipped",
            "Доставлен": "delivered",
            "Отменен": "cancelled",
            "Возвращен": "refunded",
        }

        for status_1c, status_freesport in expected_mappings.items():
            assert (
                STATUS_MAPPING.get(status_1c) == status_freesport
            ), f"Mapping mismatch: {status_1c} should map to {status_freesport}"

    def test_status_mapping_values_are_valid(self):
        """Все значения маппинга — существующие статусы OPTISPORT.

        Раньше здесь проверялась точная длина словаря: тест падал при каждом
        добавлении статуса, ничего не доказывая о корректности.
        """
        from apps.orders.constants import ALL_ORDER_STATUSES

        assert set(STATUS_MAPPING.values()) <= ALL_ORDER_STATUSES
        assert len(STATUS_MAPPING_LOWER) == len(STATUS_MAPPING), "ключи маппинга различаются только регистром"


@pytest.mark.unit
class TestUT11StatusMapping:
    """Тесты реальных статусов УТ 11.

    До их добавления «Закрыт» отбрасывался как unknown ещё до записи в БД,
    поэтому заказ никогда не доходил до `delivered`.
    """

    def test_ut11_statuses_are_mapped(self):
        """Все статусы «Состояния» документа «Заказ клиента» распознаются."""
        expected_mappings = {
            "Не согласован": "pending",
            "На согласовании": "pending",
            "К выполнению": "processing",
            "Закрыт": "delivered",
        }

        for status_1c, status_freesport in expected_mappings.items():
            assert STATUS_MAPPING.get(status_1c) == status_freesport

    def test_legacy_keys_are_preserved(self):
        """Обратная совместимость: исторические ключи не потеряны."""
        for legacy_key in ("ОжидаетОбработки", "Подтвержден", "Отгружен", "Доставлен", "Отменен", "Возвращен"):
            assert legacy_key in STATUS_MAPPING

    def test_lowercase_lookup_covers_new_keys(self):
        """Регистронезависимый поиск работает и для новых ключей."""
        assert STATUS_MAPPING_LOWER["закрыт"] == "delivered"
        assert STATUS_MAPPING_LOWER["к выполнению"] == "processing"

    def test_unknown_status_is_still_skipped(self):
        """Неизвестный статус по-прежнему пропускается (поведение не изменилось)."""
        assert STATUS_MAPPING.get("Отменен клиентом") is None
        assert STATUS_MAPPING_LOWER.get("отменен клиентом") is None

    def test_closed_sub_order_becomes_delivered(self):
        """«Закрыт» переводит субзаказ в delivered и сохраняет исходный статус 1С."""
        master, subs = _make_master_with_subs(["processing"])
        sub = subs[0]
        xml_data = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{sub.pk}",
            order_number=sub.order_number,
            status="Закрыт",
        )

        result = OrderStatusImportService().process(xml_data)

        sub.refresh_from_db()
        assert result.updated == 1
        assert result.skipped_unknown_status == 0
        assert sub.status == "delivered"
        assert sub.status_1c == "Закрыт"

    def test_master_becomes_delivered_when_all_subs_closed(self):
        """Мастер переходит в delivered только после закрытия всех субзаказов."""
        master, subs = _make_master_with_subs(["processing", "processing"])

        # Закрыт только первый субзаказ — мастер остаётся активным
        first_xml = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{subs[0].pk}",
            order_number=subs[0].order_number,
            status="Закрыт",
        )
        OrderStatusImportService().process(first_xml)

        master.refresh_from_db()
        assert master.status != "delivered"

        # Закрыт второй — агрегация переводит мастер в delivered
        second_xml = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{subs[1].pk}",
            order_number=subs[1].order_number,
            status="Закрыт",
        )
        OrderStatusImportService().process(second_xml)

        master.refresh_from_db()
        assert master.status == "delivered"

    def test_reverse_transition_keeps_status_but_records_status_1c(self):
        """Возврат заказа в УТ 11 на согласование не теряется молча.

        «К выполнению» → «На согласовании» — обратный переход, который защита
        от регрессии блокирует. Статус OPTISPORT остаётся прежним, но
        фактический статус 1С фиксируется: иначе расхождение с 1С было бы
        видно только в счётчике `skipped_status_regression`.
        """
        master, subs = _make_master_with_subs(["processing"])
        sub = subs[0]
        sub.status_1c = "К выполнению"
        sub.save(update_fields=["status_1c"])

        xml_data = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{sub.pk}",
            order_number=sub.order_number,
            status="На согласовании",
        )

        result = OrderStatusImportService().process(xml_data)

        sub.refresh_from_db()
        assert result.updated == 0
        assert result.skipped_status_regression == 1
        assert sub.status == "processing"
        assert sub.status_1c == "На согласовании"

    def test_approval_statuses_map_to_pending(self):
        """«Не согласован» и «На согласовании» не двигают заказ вперёд."""
        master, subs = _make_master_with_subs(["pending"])
        sub = subs[0]
        xml_data = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{sub.pk}",
            order_number=sub.order_number,
            status="На согласовании",
        )

        OrderStatusImportService().process(xml_data)

        sub.refresh_from_db()
        assert sub.status == "pending"
        assert sub.status_1c == "На согласовании"


@pytest.mark.unit
class TestOrderUpdateData:
    """Тесты dataclass OrderUpdateData."""

    def test_order_update_data_creation(self):
        """Проверка создания OrderUpdateData."""
        # ARRANGE
        data = OrderUpdateData(
            order_id="order-123",
            order_number="FS-TEST-001",
            status_1c="Отгружен",
            paid_at=None,
            shipped_at=None,
        )

        # ASSERT
        assert data.order_id == "order-123"
        assert data.order_number == "FS-TEST-001"
        assert data.status_1c == "Отгружен"
        assert data.paid_at is None
        assert data.shipped_at is None


@pytest.mark.unit
class TestImportResult:
    """Тесты dataclass ImportResult."""

    def test_import_result_defaults(self):
        """Проверка дефолтных значений ImportResult."""
        # ARRANGE / ACT
        result = ImportResult()

        # ASSERT
        assert result.processed == 0
        assert result.updated == 0
        assert result.skipped_up_to_date == 0
        assert result.skipped_unknown_status == 0
        assert result.skipped_data_conflict == 0
        assert result.skipped_status_regression == 0
        assert result.skipped_invalid == 0
        assert result.not_found == 0
        assert result.errors == []


@pytest.mark.unit
class TestXMLParsing:
    """Тесты парсинга XML (AC1)."""

    def test_parse_valid_xml_extracts_order_data(self):
        """AC9 4.2: Парсинг валидного XML."""
        # ARRANGE
        order_number = f"FS-{get_unique_suffix()}"
        xml_data = build_test_xml(
            order_id="order-999",
            order_number=order_number,
            status="Доставлен",
        )
        service = OrderStatusImportService()

        # ACT
        order_updates, total_docs, parse_errors = service._parse_orders_xml(xml_data)

        # ASSERT
        assert len(order_updates) == 1
        assert total_docs == 1
        assert parse_errors == []
        assert order_updates[0].order_id == "order-999"
        assert order_updates[0].order_number == order_number
        assert order_updates[0].status_1c == "Доставлен"

    def test_parse_xml_with_bytes(self):
        """Парсинг XML из bytes."""
        # ARRANGE
        xml_data = build_test_xml().encode("utf-8")
        service = OrderStatusImportService()

        # ACT
        order_updates, total_docs, parse_errors = service._parse_orders_xml(xml_data)

        # ASSERT
        assert len(order_updates) == 1
        assert total_docs == 1
        assert parse_errors == []

    def test_parse_xml_with_multiple_orders(self):
        """Парсинг XML с несколькими заказами."""
        # ARRANGE
        xml_data = build_multi_order_xml(
            [
                {"order_id": "order-1", "order_number": "FS-1", "status": "Отгружен"},
                {"order_id": "order-2", "order_number": "FS-2", "status": "Доставлен"},
                {
                    "order_id": "order-3",
                    "order_number": "FS-3",
                    "status": "Подтвержден",
                },
            ]
        )
        service = OrderStatusImportService()

        # ACT
        order_updates, total_docs, parse_errors = service._parse_orders_xml(xml_data)

        # ASSERT
        assert len(order_updates) == 3
        assert total_docs == 3
        assert parse_errors == []
        statuses = [u.status_1c for u in order_updates]
        assert "Отгружен" in statuses
        assert "Доставлен" in statuses
        assert "Подтвержден" in statuses

    def test_parse_xml_invalid_raises_error(self):
        """Невалидный XML вызывает ParseError."""
        # ARRANGE
        invalid_xml = "<invalid><not-closed>"
        service = OrderStatusImportService()

        # ACT / ASSERT
        with pytest.raises(ET.ParseError):
            service._parse_orders_xml(invalid_xml)


@pytest.mark.unit
class TestDateExtraction:
    """Тесты извлечения дат из реквизитов (AC5)."""

    def test_process_extracts_payment_and_shipment_dates(self):
        """AC9 4.5: Извлечение дат оплаты и отгрузки."""
        # ARRANGE
        xml_data = build_test_xml(
            status="Отгружен",
            paid_date="2026-02-01",
            shipped_date="2026-02-02",
        )
        service = OrderStatusImportService()

        # ACT
        order_updates, total_docs, parse_errors = service._parse_orders_xml(xml_data)

        # ASSERT
        assert len(order_updates) == 1
        assert total_docs == 1
        assert parse_errors == []
        update = order_updates[0]

        # Проверяем что даты распарсены
        assert update.paid_at is not None
        assert update.shipped_at is not None

        # Проверяем значения дат
        assert update.paid_at.date() == date(2026, 2, 1)
        assert update.shipped_at.date() == date(2026, 2, 2)

    def test_parse_date_missing_returns_none(self):
        """Отсутствующая дата возвращает None."""
        # ARRANGE
        xml_data = build_test_xml(
            status="Отгружен",
            paid_date=None,
            shipped_date=None,
        )
        service = OrderStatusImportService()

        # ACT
        order_updates, _, _ = service._parse_orders_xml(xml_data)

        # ASSERT
        assert order_updates[0].paid_at is None
        assert order_updates[0].shipped_at is None

    def test_invalid_date_does_not_mark_present(self):
        # [AI-Review][High] Некорректная дата не должна помечаться как present.
        # ARRANGE
        xml_data = build_test_xml(
            status="Отгружен",
            paid_date="2026-02-30",
        )
        service = OrderStatusImportService()

        # ACT
        order_updates, _, _ = service._parse_orders_xml(xml_data)

        # ASSERT
        update = order_updates[0]
        assert update.paid_at is None
        assert update.paid_at_present is False

    def test_parse_datetime_with_time_preserves_time(self):
        # [AI-Review][Low] Парсинг datetime с временем сохраняет время.
        # ARRANGE
        xml_data = build_test_xml(
            status="Отгружен",
            paid_date="2026-02-01T14:30:00",
            shipped_date="2026-02-02T09:15:30",
        )
        service = OrderStatusImportService()

        # ACT
        order_updates, _, _ = service._parse_orders_xml(xml_data)

        # ASSERT
        update = order_updates[0]
        assert update.paid_at is not None
        assert update.shipped_at is not None

        # Проверяем время (не только дату)
        assert update.paid_at.hour == 14
        assert update.paid_at.minute == 30
        assert update.shipped_at.hour == 9
        assert update.shipped_at.minute == 15
        assert update.shipped_at.second == 30

    def test_parse_date_value_uses_source_timezone(self):
        # [AI-Review][Medium] _parse_date_value учитывает SOURCE_TIME_ZONE.
        # ARRANGE
        service = OrderStatusImportService()

        # ACT
        with override_settings(ONEC_EXCHANGE={"SOURCE_TIME_ZONE": "UTC"}):
            parsed = service._parse_date_value("2026-02-01T10:30:00")

        # ASSERT
        assert parsed is not None
        assert parsed.tzinfo is not None
        assert parsed.tzinfo == ZoneInfo("UTC")


@pytest.mark.unit
class TestOrderProcessing:
    """Тесты обработки заказов с моками (AC2, AC3, AC4, AC6, AC7, AC8)."""

    def test_process_updates_order_status_and_status_1c(self):
        """AC9 4.4: Обновление статуса + status_1c."""
        # ARRANGE
        order_number = f"FS-{get_unique_suffix()}"
        xml_data = build_test_xml(
            order_number=order_number,
            status="Отгружен",
        )

        # Мокаем Order
        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.paid_at = None
        mock_order.shipped_at = None

        service = OrderStatusImportService()

        # Мокаем bulk_fetch чтобы вернуть кэш с order
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert result.updated == 1
            assert mock_order.status == "shipped"  # Mapped from "Отгружен"
            assert mock_order.status_1c == "Отгружен"  # Original 1C status (AC4)
            mock_order.save.assert_called_once()

    def test_unknown_status_logs_warning_and_skips(self):
        """AC9 4.6: Неизвестный статус — пропуск заказа (AC6)."""
        # ARRANGE
        order_number = "FS-TEST-001"
        xml_data = build_test_xml(order_number=order_number, status="НеизвестныйСтатус")

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert result.skipped_unknown_status == 1
            assert result.skipped_up_to_date == 0
            assert result.updated == 0
            mock_order.save.assert_not_called()

    def test_idempotent_updates_sent_to_1c_when_status_unchanged(self):
        # [AI-Review][High] sent_to_1c обновляется даже без изменений статуса.
        # ARRANGE
        order_number = "FS-SENT-IDEM-001"
        xml_data = build_test_xml(
            order_number=order_number,
            status="Отгружен",
        )

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "shipped"
        mock_order.status_1c = "Отгружен"
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = False
        mock_order.sent_to_1c_at = None

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — sent_to_1c должен обновиться
            assert result.updated == 1
            assert result.skipped_up_to_date == 0
            assert mock_order.sent_to_1c is True
            assert mock_order.sent_to_1c_at is not None
            mock_order.save.assert_called_once()

    def test_missing_order_logs_error_and_continues(self):
        """AC9 4.7: Отсутствующий заказ — продолжение обработки (AC7)."""
        # ARRANGE
        xml_data = build_multi_order_xml(
            [
                {
                    "order_id": "order-1",
                    "order_number": "MISSING-1",
                    "status": "Отгружен",
                },
                {
                    "order_id": "order-2",
                    "order_number": "EXISTS-1",
                    "status": "Доставлен",
                },
            ]
        )

        mock_existing_order = _make_mock_order()
        mock_existing_order.order_number = "EXISTS-1"
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-2
        mock_existing_order.pk = 2

        service = OrderStatusImportService()

        # Кэш содержит только EXISTS-1, MISSING-1 отсутствует
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {"num:EXISTS-1": mock_existing_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert result.processed == 2
            assert result.updated == 1  # EXISTS-1 updated
            assert result.not_found == 1  # MISSING-1 not found
            mock_existing_order.save.assert_called_once()

    def test_idempotent_processing_no_duplicate_updates(self):
        """AC9 4.8: Идемпотентность — повторная обработка не дублирует (AC8)."""
        # ARRANGE
        order_number = "FS-IDEM-001"
        xml_data = build_test_xml(
            order_number=order_number,
            status="Отгружен",
        )

        # Заказ уже имеет такой же статус
        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "shipped"  # Already shipped
        mock_order.status_1c = "Отгружен"  # Same 1C status
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = True
        previous_sent_to_1c_at = timezone.now() - timedelta(days=1)
        mock_order.sent_to_1c_at = previous_sent_to_1c_at

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

        # ASSERT — sent_to_1c_at должен обновиться
        assert result.skipped_up_to_date == 1
        assert result.skipped_unknown_status == 0
        assert result.updated == 0
        assert mock_order.sent_to_1c_at != previous_sent_to_1c_at
        mock_order.save.assert_called_once()

    def test_idempotent_updates_dates_even_if_status_unchanged(self):
        """
        [AI-Review][High] Обновление дат даже если статус не изменился.
        """
        # ARRANGE
        order_number = "FS-DATES-001"
        xml_data = build_test_xml(
            order_number=order_number,
            status="Отгружен",
            paid_date="2026-02-01",
            shipped_date="2026-02-02",
        )

        # Заказ уже имеет такой же статус, но даты отсутствуют
        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "shipped"  # Already shipped
        mock_order.status_1c = "Отгружен"  # Same 1C status
        mock_order.paid_at = None  # Date not set
        mock_order.shipped_at = None  # Date not set

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

        # ASSERT — даты должны обновиться несмотря на совпадение статуса
        assert result.updated == 1
        assert result.skipped_up_to_date == 0
        assert result.skipped_unknown_status == 0
        assert mock_order.paid_at is not None
        assert mock_order.shipped_at is not None
        mock_order.save.assert_called_once()

    def test_process_sets_payment_status_paid_when_paid_at_present(self):
        # [AI-Review][Medium] paid_at из 1С выставляет payment_status='paid'.
        # ARRANGE
        order_number = "FS-PAID-001"
        xml_data = build_test_xml(
            order_number=order_number,
            status="Отгружен",
            paid_date="2026-02-01",
        )

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "shipped"
        mock_order.status_1c = "Отгружен"
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.payment_status = "pending"
        mock_order.sent_to_1c = True
        mock_order.sent_to_1c_at = timezone.now()

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

        # ASSERT
        assert result.updated == 1
        assert mock_order.payment_status == "paid"
        mock_order.save.assert_called_once()

    def test_payment_status_refunded_not_regressed_by_paid_at(self):
        # [AI-Review][Medium] refunded payment_status не регрессирует в paid.
        # ARRANGE
        order_number = "FS-REFUND-001"
        xml_data = build_test_xml(
            order_number=order_number,
            status="Отгружен",
            paid_date="2026-02-01",
        )

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "shipped"
        mock_order.status_1c = "Отгружен"
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.payment_status = "refunded"
        mock_order.sent_to_1c = True
        mock_order.sent_to_1c_at = timezone.now()

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

        # ASSERT
        assert result.updated == 1
        assert mock_order.payment_status == "refunded"
        mock_order.save.assert_called_once()

    def test_process_uses_batch_size_from_settings(self):
        # [AI-Review][Medium] process() обрабатывает заказы батчами.
        # ARRANGE
        xml_data = build_multi_order_xml(
            [
                {
                    "order_id": "order-1",
                    "order_number": "FS-BATCH-1",
                    "status": "Отгружен",
                },
                {
                    "order_id": "order-2",
                    "order_number": "FS-BATCH-2",
                    "status": "Отгружен",
                },
                {
                    "order_id": "order-3",
                    "order_number": "FS-BATCH-3",
                    "status": "Отгружен",
                },
            ]
        )
        service = OrderStatusImportService()

        with override_settings(ONEC_EXCHANGE={"ORDER_STATUS_IMPORT_BATCH_SIZE": 2}):
            with patch.object(service, "_bulk_fetch_orders", return_value={}) as bulk_fetch:
                with patch.object(
                    service,
                    "_process_order_update",
                    return_value=(ProcessingStatus.SKIPPED_UP_TO_DATE, None),
                ):
                    # ACT
                    result = service.process(xml_data)

        # ASSERT
        assert result.processed == 3
        assert result.skipped_up_to_date == 3
        assert bulk_fetch.call_count == 2
        first_batch = bulk_fetch.call_args_list[0].args[0]
        second_batch = bulk_fetch.call_args_list[1].args[0]
        assert len(first_batch) == 2
        assert len(second_batch) == 1

    def test_status_1c_truncated_to_255_chars(self):
        # [AI-Review][Low] status_1c обрезается до 255 символов для защиты от DB error.
        # ARRANGE
        order_number = f"FS-LONG-{get_unique_suffix()}"
        long_status = "А" * 300  # 300 символов кириллицы
        xml_data = build_test_xml(order_number=order_number, status=long_status)

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = False
        mock_order.sent_to_1c_at = None
        mock_order.payment_status = "pending"

        # status_1c не в STATUS_MAPPING — будет skipped_unknown_status
        # Но логика truncate срабатывает в _process_order_update перед save
        # Чтобы протестировать truncate, добавим статус в mapping временно
        with patch.dict(STATUS_MAPPING, {long_status: "confirmed"}), patch.dict(
            STATUS_MAPPING_LOWER, {long_status.lower(): "confirmed"}
        ):
            service = OrderStatusImportService()
            mock_cache = {f"num:{order_number}": mock_order}

            with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
                # ACT
                result = service.process(xml_data)

                # ASSERT
                assert result.updated == 1
                # status_1c должен быть обрезан до 255 символов
                assert len(mock_order.status_1c) == 255
                assert mock_order.status_1c == long_status[:255]
                mock_order.save.assert_called_once()


@pytest.mark.unit
class TestFindOrder:
    """Тесты поиска заказа (AC2)."""

    def test_find_order_by_order_number_priority(self):
        """Поиск сначала по order_number."""
        # ARRANGE
        from apps.orders.models import Order

        order_data = OrderUpdateData(
            order_id="order-999",
            order_number="FS-FIND-001",
            status_1c="Отгружен",
        )

        mock_order = _make_mock_order()
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-999
        mock_order.pk = 999
        mock_queryset = MagicMock()
        mock_queryset.first.return_value = mock_order

        # [AI-Review][Medium] Мокаем цепочку select_for_update().filter().first()
        mock_select_for_update = MagicMock()
        mock_select_for_update.filter.return_value = mock_queryset

        service = OrderStatusImportService()

        with patch.object(Order.objects, "select_for_update", return_value=mock_select_for_update):
            # ACT
            result, conflict_msg = service._find_order(order_data)

            # ASSERT
            assert conflict_msg is None
            assert result == mock_order
            mock_select_for_update.filter.assert_called_with(order_number="FS-FIND-001")

    def test_find_order_by_id_fallback(self):
        """Fallback поиск по order-{id} когда order_number не найден."""
        # ARRANGE
        from apps.orders.models import Order

        order_data = OrderUpdateData(
            order_id="order-42",
            order_number="",  # Empty - will use order_id
            status_1c="Отгружен",
        )

        mock_order = _make_mock_order()
        mock_order.pk = 42
        service = OrderStatusImportService()

        # Тестируем _find_order с кэшем по pk
        cache: dict[str, Order] = {"pk:42": cast(Order, mock_order)}

        # ACT
        result, conflict_msg = service._find_order(order_data, cache)

        # ASSERT
        assert conflict_msg is None
        assert result == mock_order

    def test_find_order_fallback_to_db_when_no_cache(self):
        """Fallback на БД когда кэш не передан — проверка через process."""
        # ARRANGE
        xml_data = build_test_xml(order_id="order-42", order_number="")

        mock_order = _make_mock_order()
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.order_number = "FOUND-BY-ID"
        mock_order.paid_at = None
        mock_order.shipped_at = None

        service = OrderStatusImportService()

        # Кэш содержит order по pk
        mock_cache = {"pk:42": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert result.updated == 1


@pytest.mark.unit
class TestProcessIntegration:
    """Интеграционные unit-тесты для process()."""

    def test_process_returns_correct_result_structure(self):
        """Проверка структуры ImportResult."""
        # ARRANGE
        xml_data = build_test_xml()
        service = OrderStatusImportService()

        # Пустой кэш — заказ не найден
        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert isinstance(result, ImportResult)
            assert hasattr(result, "processed")
            assert hasattr(result, "updated")
            assert hasattr(result, "skipped_up_to_date")
            assert hasattr(result, "skipped_unknown_status")
            assert hasattr(result, "skipped_data_conflict")
            assert hasattr(result, "skipped_status_regression")
            assert hasattr(result, "skipped_invalid")
            assert hasattr(result, "not_found")
            assert hasattr(result, "errors")

    def test_process_handles_xml_parse_error(self):
        """Обработка ошибки парсинга XML."""
        # ARRANGE
        invalid_xml = "<not valid xml>"
        service = OrderStatusImportService()

        # ACT
        result = service.process(invalid_xml)

        # ASSERT
        assert len(result.errors) > 0
        assert result.processed == 0

    def test_process_handles_defusedxml_exception(self):
        """[Review][Medium] DefusedXmlException фиксируется в errors."""
        # ARRANGE
        service = OrderStatusImportService()

        with patch.object(
            service,
            "_parse_orders_xml",
            side_effect=DefusedXmlException("entity expansion"),
        ):
            # ACT
            result = service.process("<xml></xml>")

        # ASSERT
        assert result.processed == 0
        assert len(result.errors) == 1
        assert "security" in result.errors[0].lower()

    def test_process_handles_operational_error_in_bulk_fetch(self):
        # [AI-Review][Medium] OperationalError в bulk fetch записывается в errors.
        # ARRANGE
        xml_data = build_test_xml(order_number="FS-DB-ERR-001", status="Отгружен")
        service = OrderStatusImportService()

        with patch.object(
            service,
            "_bulk_fetch_orders",
            side_effect=OperationalError("transient db error"),
        ):
            # ACT
            result = service.process(xml_data)

        # ASSERT
        assert result.processed == 1
        assert result.updated == 0
        assert result.not_found == 0
        assert len(result.errors) == 1
        assert "Database error during bulk fetch" in result.errors[0]


# =============================================================================
# Review Follow-up Tests
# =============================================================================


@pytest.mark.unit
class TestReviewFollowups:
    """Тесты для исправлений по результатам код-ревью."""

    def test_flexible_document_search_without_container(self):
        # [AI-Review][High] Гибкий поиск <Документ> без <Контейнер>.
        # ARRANGE — XML без <Контейнер>, <Документ> напрямую в root
        xml_data = """<?xml version="1.0" encoding="UTF-8"?>
<КоммерческаяИнформация ВерсияСхемы="3.1">
    <Документ>
        <Ид>order-100</Ид>
        <Номер>FS-FLEX-001</Номер>
        <ЗначенияРеквизитов>
            <ЗначениеРеквизита>
                <Наименование>СтатусЗаказа</Наименование>
                <Значение>Доставлен</Значение>
            </ЗначениеРеквизита>
        </ЗначенияРеквизитов>
    </Документ>
</КоммерческаяИнформация>
"""
        service = OrderStatusImportService()

        # ACT
        order_updates, total_docs, parse_errors = service._parse_orders_xml(xml_data)

        # ASSERT — документ должен быть найден
        assert len(order_updates) == 1
        assert total_docs == 1
        assert parse_errors == []
        assert order_updates[0].order_id == "order-100"
        assert order_updates[0].status_1c == "Доставлен"

    def test_requisite_name_with_spaces(self):
        """[AI-Review][High] Имена реквизитов с пробелами: 'Статус Заказа'."""
        # ARRANGE — XML с пробелами в имени реквизита
        xml_data = """<?xml version="1.0" encoding="UTF-8"?>
<КоммерческаяИнформация ВерсияСхемы="3.1">
    <Контейнер>
        <Документ>
            <Ид>order-200</Ид>
            <Номер>FS-SPACE-001</Номер>
            <ЗначенияРеквизитов>
                <ЗначениеРеквизита>
                    <Наименование>Статус Заказа</Наименование>
                    <Значение>Отгружен</Значение>
                </ЗначениеРеквизита>
                <ЗначениеРеквизита>
                    <Наименование>Дата Оплаты</Наименование>
                    <Значение>2026-02-01</Значение>
                </ЗначениеРеквизита>
            </ЗначенияРеквизитов>
        </Документ>
    </Контейнер>
</КоммерческаяИнформация>
"""
        service = OrderStatusImportService()

        # ACT
        order_updates, _, _ = service._parse_orders_xml(xml_data)

        # ASSERT — статус и дата должны быть извлечены
        assert len(order_updates) == 1
        assert order_updates[0].status_1c == "Отгружен"
        assert order_updates[0].paid_at is not None

    def test_case_insensitive_status_mapping(self):
        """[AI-Review][Medium] Регистронезависимый маппинг статусов."""
        # ARRANGE — статус в разном регистре
        order_number = "FS-CASE-001"

        for status_variant in ["ОТГРУЖЕН", "отгружен", "Отгружен", "оТгРуЖеН"]:
            xml_data = f"""<?xml version="1.0" encoding="UTF-8"?>
<КоммерческаяИнформация ВерсияСхемы="3.1">
    <Контейнер>
        <Документ>
            <Ид>order-300</Ид>
            <Номер>{order_number}</Номер>
            <ЗначенияРеквизитов>
                <ЗначениеРеквизита>
                    <Наименование>СтатусЗаказа</Наименование>
                    <Значение>{status_variant}</Значение>
                </ЗначениеРеквизита>
            </ЗначенияРеквизитов>
        </Документ>
    </Контейнер>
</КоммерческаяИнформация>
"""
            mock_order = _make_mock_order()
            mock_order.order_number = order_number
            mock_order.status = "pending"
            mock_order.status_1c = ""
            mock_order.paid_at = None
            mock_order.paid_at = None
            mock_order.shipped_at = None
            mock_order.pk = 300

            service = OrderStatusImportService()
            # [AI-Review][High] Используем num: префикс для избежания коллизий
            mock_cache = {f"num:{order_number}": mock_order}

            with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
                # ACT
                result = service.process(xml_data)

                # ASSERT — статус должен быть смаплен на "shipped"
                assert result.updated == 1, f"Failed for status variant: {status_variant}"
                assert mock_order.status == "shipped", f"Failed for status variant: {status_variant}"

    def test_error_isolation_continues_processing(self):
        """[AI-Review][High] Изоляция ошибок — одна ошибка не останавливает обработку."""
        # ARRANGE — 3 заказа: 1й вызывает исключение при save, 2й и 3й нормальные
        xml_data = build_multi_order_xml(
            [
                {
                    "order_id": "order-1",
                    "order_number": "ERROR-ORDER",
                    "status": "Отгружен",
                },
                {
                    "order_id": "order-2",
                    "order_number": "GOOD-ORDER-1",
                    "status": "Доставлен",
                },
                {
                    "order_id": "order-3",
                    "order_number": "GOOD-ORDER-2",
                    "status": "Подтвержден",
                },
            ]
        )

        # Mock orders
        error_order = _make_mock_order()
        error_order.order_number = "ERROR-ORDER"
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-1
        error_order.pk = 1
        error_order.save.side_effect = Exception("Database error!")

        good_order_1 = _make_mock_order()
        good_order_1.order_number = "GOOD-ORDER-1"
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-2
        good_order_1.pk = 2

        good_order_2 = _make_mock_order()
        good_order_2.order_number = "GOOD-ORDER-2"
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-3
        good_order_2.pk = 3

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {
            "num:ERROR-ORDER": error_order,
            "num:GOOD-ORDER-1": good_order_1,
            "num:GOOD-ORDER-2": good_order_2,
        }

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — обработка продолжилась, ошибка зафиксирована
            assert result.processed == 3
            assert result.updated == 2  # GOOD-ORDER-1 и GOOD-ORDER-2
            assert len(result.errors) == 1  # ERROR-ORDER
            assert "Database error" in result.errors[0]
            good_order_1.save.assert_called_once()
            good_order_2.save.assert_called_once()

    def test_errors_collected_in_import_result(self):
        """[AI-Review][Medium] Ошибки собираются в ImportResult.errors."""
        # ARRANGE — заказ не найден
        xml_data = build_test_xml(order_number="NOT-EXISTS", order_id="order-999")
        service = OrderStatusImportService()

        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            # ACT
            result = service.process(xml_data)

            # ASSERT — ошибка "not found" добавлена в errors
            assert result.not_found == 1
            assert len(result.errors) == 1
            assert "not found" in result.errors[0].lower()

    def test_extract_all_requisites_optimization(self):
        """[AI-Review][Low] Оптимизация: все реквизиты собираются в один dict."""
        # ARRANGE
        import defusedxml.ElementTree as ET

        xml_doc = """
        <Документ>
            <ЗначенияРеквизитов>
                <ЗначениеРеквизита>
                    <Наименование>СтатусЗаказа</Наименование>
                    <Значение>Отгружен</Значение>
                </ЗначениеРеквизита>
                <ЗначениеРеквизита>
                    <Наименование>ДатаОплаты</Наименование>
                    <Значение>2026-02-01</Значение>
                </ЗначениеРеквизита>
                <ЗначениеРеквизита>
                    <Наименование>Дата Отгрузки</Наименование>
                    <Значение>2026-02-02</Значение>
                </ЗначениеРеквизита>
            </ЗначенияРеквизитов>
        </Документ>
        """
        document = ET.fromstring(xml_doc)
        service = OrderStatusImportService()

        # ACT
        requisites = service._extract_all_requisites(document)

        # ASSERT — все реквизиты собраны, с нормализацией
        assert "статусзаказа" in requisites
        assert requisites["статусзаказа"] == "Отгружен"
        assert "датаоплаты" in requisites
        assert requisites["датаоплаты"] == "2026-02-01"
        # Нормализация удаляет все whitespace
        assert "датаотгрузки" in requisites

    def test_sent_to_1c_set_true_on_status_import(self):
        """[AI-Review][Medium] sent_to_1c=True при получении статуса из 1С."""
        # ARRANGE
        order_number = "FS-SENT-001"
        xml_data = build_test_xml(order_number=order_number, status="Отгружен")

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = False  # Not yet synced

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — sent_to_1c должен быть установлен в True
            assert result.updated == 1
            assert mock_order.sent_to_1c is True
            mock_order.save.assert_called_once()

    def test_processed_count_includes_invalid_documents(self):
        """[AI-Review][Low] result.processed включает все <Документ>, включая некорректные."""
        # ARRANGE — 2 документа: 1 валидный, 1 без статуса (некорректный)
        xml_data = """<?xml version="1.0" encoding="UTF-8"?>
<КоммерческаяИнформация ВерсияСхемы="3.1">
    <Контейнер>
        <Документ>
            <Ид>order-1</Ид>
            <Номер>VALID-001</Номер>
            <ЗначенияРеквизитов>
                <ЗначениеРеквизита>
                    <Наименование>СтатусЗаказа</Наименование>
                    <Значение>Отгружен</Значение>
                </ЗначениеРеквизита>
            </ЗначенияРеквизитов>
        </Документ>
        <Документ>
            <Ид>order-2</Ид>
            <Номер>INVALID-001</Номер>
            <!-- Нет СтатусЗаказа — некорректный документ -->
        </Документ>
    </Контейнер>
</КоммерческаяИнформация>
"""
        service = OrderStatusImportService()

        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            # ACT
            result = service.process(xml_data)

            # ASSERT — processed = 2 (оба документа), но только 1 обработан
            assert result.processed == 2  # Все найденные <Документ>
            assert result.skipped_invalid == 1  # Некорректный документ учтён отдельно
            assert result.not_found == 1  # Только валидный документ дошёл до поиска
            assert len(result.errors) == 2


# =============================================================================
# Round 3 Review Follow-up Tests
# =============================================================================


@pytest.mark.unit
class TestRound3ReviewFollowups:
    """Тесты для исправлений Round 3 код-ревью."""

    def test_sent_to_1c_at_set_when_sent_to_1c_becomes_true(self):
        """[AI-Review][Medium] Data Integrity: sent_to_1c_at устанавливается при sent_to_1c=True."""
        # ARRANGE
        order_number = "FS-SENT-AT-001"
        xml_data = build_test_xml(order_number=order_number, status="Отгружен")

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = False  # Ещё не синхронизирован
        mock_order.sent_to_1c_at = None

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        before_process = timezone.now()

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert result.updated == 1
            assert mock_order.sent_to_1c is True
            assert mock_order.sent_to_1c_at is not None
            # Проверяем что sent_to_1c_at установлен примерно в текущее время
            assert mock_order.sent_to_1c_at >= before_process

    def test_sent_to_1c_at_updated_if_already_synced(self):
        """sent_to_1c_at обновляется при повторной синхронизации."""
        # ARRANGE
        order_number = "FS-ALREADY-SYNCED"
        xml_data = build_test_xml(order_number=order_number, status="Доставлен")

        original_sync_time = timezone.now() - timedelta(days=1)

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "shipped"  # Другой статус — будет обновление
        mock_order.status_1c = "Отгружен"
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = True  # Уже синхронизирован
        mock_order.sent_to_1c_at = original_sync_time

        service = OrderStatusImportService()
        # [AI-Review][High] Используем num: префикс для избежания коллизий
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — статус обновлён и sent_to_1c_at обновлён
            assert result.updated == 1
            assert mock_order.sent_to_1c is True
            assert mock_order.sent_to_1c_at != original_sync_time

    def test_order_id_prefix_constant_used(self):
        """[AI-Review][Low] Flexibility: ORDER_ID_PREFIX используется для парсинга."""
        # ARRANGE
        service = OrderStatusImportService()

        # ACT / ASSERT — проверяем что константа имеет ожидаемое значение
        assert ORDER_ID_PREFIX == "order-"

        # Проверяем парсинг с использованием константы
        pk = service._parse_order_id_to_pk(f"{ORDER_ID_PREFIX}42")
        assert pk == 42

        # Некорректный формат
        pk_invalid = service._parse_order_id_to_pk("invalid-42")
        assert pk_invalid is None

    def test_max_errors_constant_defined(self):
        """[AI-Review][Low] Reliability: MAX_ERRORS константа определена."""
        assert MAX_ERRORS == 100

    def test_errors_list_truncated_at_max_errors(self):
        """[AI-Review][Low] Reliability: список ошибок ограничен MAX_ERRORS."""
        # ARRANGE — создаём много несуществующих заказов
        orders = []
        for i in range(150):
            orders.append(
                {
                    "order_id": f"order-{i}",
                    "order_number": f"NOT-EXISTS-{i}",
                    "status": "Отгружен",
                }
            )

        xml_data = build_multi_order_xml(orders)
        service = OrderStatusImportService()

        # Пустой кэш — все заказы не найдены
        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            # ACT
            result = service.process(xml_data)

            # ASSERT
            assert result.processed == 150
            assert result.not_found == 150
            # Ошибки ограничены MAX_ERRORS
            assert len(result.errors) == MAX_ERRORS


# =============================================================================
# Round 6 Review Follow-up Tests (Cache Key Collision & Race Condition)
# =============================================================================


@pytest.mark.unit
class TestRound6ReviewFollowups:
    """Тесты для исправлений Round 6 код-ревью."""

    def test_cache_key_collision_prevented_with_num_prefix(self):
        """[AI-Review][High] Cache Key Collision Risk: num: префикс предотвращает коллизии."""
        # ARRANGE — order_number может выглядеть как pk:123
        order_number = "pk:999"  # Edge case: order_number looks like pk key
        order_pk = 999

        xml_data = build_test_xml(
            order_id=f"order-{order_pk}",
            order_number=order_number,
            status="Отгружен",
        )

        mock_order_by_number = _make_mock_order()
        mock_order_by_number.order_number = order_number
        # [AI-Review][Medium] Data Integrity: pk должен соответствовать order_id
        mock_order_by_number.pk = order_pk

        # [AI-Review][Medium] Data Integrity: второй заказ с тем же pk создаст конфликт
        # Тест проверяет, что num: и pk: ключи не путаются, поэтому используем один заказ
        mock_order_by_pk = _make_mock_order()
        mock_order_by_pk.order_number = "DIFFERENT"
        mock_order_by_pk.pk = 1000  # Другой pk, не связанный с текущим XML

        service = OrderStatusImportService()

        # [AI-Review][High] Кэш с обоими типами ключей — они НЕ должны конфликтовать
        # num:pk:999 указывает на заказ с pk=999
        # pk:1000 указывает на другой заказ (не связан с текущим XML)
        mock_cache = {
            f"num:{order_number}": mock_order_by_number,  # num:pk:999 -> pk=999
            "pk:1000": mock_order_by_pk,  # pk:1000 -> другой заказ
        }

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — должен быть найден по order_number (приоритет)
            assert result.updated == 1
            mock_order_by_number.save.assert_called_once()
            mock_order_by_pk.save.assert_not_called()

    def test_bulk_fetch_creates_correct_cache_keys(self):
        """
        [AI-Review][High] _bulk_fetch_orders создаёт ключи
        с правильными префиксами.
        """
        # ARRANGE
        from unittest.mock import MagicMock
        from unittest.mock import patch as mock_patch

        order_updates = [
            OrderUpdateData(
                order_id="order-42",
                order_number="FS-TEST-001",
                status_1c="Отгружен",
            ),
            OrderUpdateData(
                order_id="order-100",
                order_number="FS-TEST-002",
                status_1c="Доставлен",
            ),
        ]

        mock_order_1 = _make_mock_order()
        mock_order_1.order_number = "FS-TEST-001"
        mock_order_1.pk = 42

        mock_order_2 = _make_mock_order()
        mock_order_2.order_number = "FS-TEST-002"
        mock_order_2.pk = 100

        service = OrderStatusImportService()

        with mock_patch("apps.orders.models.Order.objects") as mock_objects:
            # [AI-Review][High] Мокаем цепочку
            # select_for_update().filter().order_by().only()
            mock_select_for_update = MagicMock()
            mock_filter = MagicMock()
            mock_order_by = MagicMock()
            mock_order_by.only.return_value = [mock_order_1, mock_order_2]
            mock_filter.order_by.return_value = mock_order_by
            mock_select_for_update.filter.return_value = mock_filter
            mock_objects.select_for_update.return_value = mock_select_for_update

            # ACT
            cache = service._bulk_fetch_orders(order_updates)

            # ASSERT — ключи должны быть с правильными префиксами
            assert "num:FS-TEST-001" in cache
            assert "num:FS-TEST-002" in cache
            assert "pk:42" in cache
            assert "pk:100" in cache

            # Старый формат БЕЗ префикса НЕ должен присутствовать
            assert "FS-TEST-001" not in cache
            assert "FS-TEST-002" not in cache

            # select_for_update должен быть вызван
            mock_objects.select_for_update.assert_called_once()
            mock_select_for_update.filter.assert_called_once()
            # Порядок блокировок: субзаказы (is_master=False) раньше мастеров, как у отмены
            mock_filter.order_by.assert_called_once_with("is_master", "pk")
            mock_order_by.only.assert_called_once()

    def test_find_order_uses_num_prefix_for_cache_lookup(self):
        """[AI-Review][High] _find_order ищет по num:{order_number} в кэше."""
        # ARRANGE
        order_number = "FS-CACHE-001"
        order_data = OrderUpdateData(
            order_id="order-50",
            order_number=order_number,
            status_1c="Отгружен",
        )

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        mock_order.pk = 50

        service = OrderStatusImportService()

        # Кэш с правильным num: префиксом
        cache: dict[str, Order] = {f"num:{order_number}": cast(Order, mock_order)}

        # ACT
        found_order, conflict_msg = service._find_order(order_data, cache)

        # ASSERT
        assert conflict_msg is None
        assert found_order == mock_order

    def test_find_order_fallback_uses_select_for_update(self):
        # [AI-Review][Medium] Race Condition Risk: select_for_update()
        # в fallback запросе.
        # ARRANGE
        from unittest.mock import MagicMock
        from unittest.mock import patch as mock_patch

        order_data = OrderUpdateData(
            order_id="order-77",
            order_number="FS-LOCK-001",
            status_1c="Отгружен",
        )

        mock_order = _make_mock_order()
        mock_order.order_number = "FS-LOCK-001"
        mock_order.pk = 77

        service = OrderStatusImportService()

        with mock_patch("apps.orders.models.Order.objects") as mock_objects:
            # Настраиваем цепочку вызовов: select_for_update().filter().first()
            mock_select_for_update = MagicMock()
            mock_filter = MagicMock()
            mock_filter.first.return_value = mock_order
            mock_select_for_update.filter.return_value = mock_filter
            mock_objects.select_for_update.return_value = mock_select_for_update

            # ACT — вызываем без кэша (None), чтобы сработал fallback
            found_order, conflict_msg = service._find_order(order_data, orders_cache=None)

            # ASSERT — select_for_update() должен быть вызван
            mock_objects.select_for_update.assert_called_once()
            mock_select_for_update.filter.assert_called_once_with(order_number="FS-LOCK-001")
            assert conflict_msg is None
            assert found_order == mock_order

    def test_find_order_fallback_pk_uses_select_for_update(self):
        # [AI-Review][Medium] select_for_update() используется при поиске по pk.
        # ARRANGE
        from unittest.mock import MagicMock
        from unittest.mock import patch as mock_patch

        order_data = OrderUpdateData(
            order_id="order-88",
            order_number="",  # Пустой номер — сразу идёт поиск по pk
            status_1c="Отгружен",
        )

        mock_order = _make_mock_order()
        mock_order.pk = 88

        service = OrderStatusImportService()

        with mock_patch("apps.orders.models.Order.objects") as mock_objects:
            # Поиск по pk напрямую (order_number пустой, поэтому первый if пропускается)
            mock_select_for_update = MagicMock()
            mock_filter_pk = MagicMock()
            mock_filter_pk.first.return_value = mock_order  # Найден по pk

            mock_select_for_update.filter.return_value = mock_filter_pk
            mock_objects.select_for_update.return_value = mock_select_for_update

            # ACT
            found_order, conflict_msg = service._find_order(order_data, orders_cache=None)

            # ASSERT
            assert conflict_msg is None
            assert found_order == mock_order
            # select_for_update() вызван один раз для поиска по pk
            mock_objects.select_for_update.assert_called_once()
            mock_select_for_update.filter.assert_called_once_with(pk=88)


@pytest.mark.unit
class TestRound7ReviewFollowups:
    """Тесты для исправлений Round 7 код-ревью (сброс дат, маппинг, .only())."""

    def test_date_reset_when_tag_present_but_empty(self):
        # [AI-Review][Medium] Logic/Data Consistency: дата сбрасывается при пустом теге.
        # ARRANGE
        order_number = "FS-DATE-RESET-001"
        # XML с пустым тегом <ДатаОплаты></ДатаОплаты>
        xml_data = f"""<?xml version="1.0" encoding="UTF-8"?>
        <КоммерческаяИнформация ВерсияСхемы="3.1" ДатаФормирования="2026-02-04T12:00:00">
            <Контейнер>
                <Документ>
                    <Ид>order-123</Ид>
                    <Номер>{order_number}</Номер>
                    <ЗначенияРеквизитов>
                        <ЗначениеРеквизита>
                            <Наименование>СтатусЗаказа</Наименование>
                            <Значение>Отгружен</Значение>
                        </ЗначениеРеквизита>
                        <ЗначениеРеквизита>
                            <Наименование>ДатаОплаты</Наименование>
                            <Значение></Значение>
                        </ЗначениеРеквизита>
                    </ЗначенияРеквизитов>
                </Документ>
            </Контейнер>
        </КоммерческаяИнформация>"""

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.paid_at = timezone.now()  # Была установлена дата
        mock_order.shipped_at = None
        mock_order.sent_to_1c = False
        mock_order.sent_to_1c_at = None

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — дата должна быть сброшена (None)
            assert result.updated == 1
            assert mock_order.paid_at is None

    def test_date_not_changed_when_tag_absent(self):
        # [AI-Review][Medium] Logic/Data Consistency: дата НЕ меняется если тега нет.
        # ARRANGE
        order_number = "FS-DATE-KEEP-001"
        original_paid_at = timezone.now()
        # XML БЕЗ тега <ДатаОплаты>
        xml_data = f"""<?xml version="1.0" encoding="UTF-8"?>
        <КоммерческаяИнформация ВерсияСхемы="3.1" ДатаФормирования="2026-02-04T12:00:00">
            <Контейнер>
                <Документ>
                    <Ид>order-124</Ид>
                    <Номер>{order_number}</Номер>
                    <ЗначенияРеквизитов>
                        <ЗначениеРеквизита>
                            <Наименование>СтатусЗаказа</Наименование>
                            <Значение>Доставлен</Значение>
                        </ЗначениеРеквизита>
                    </ЗначенияРеквизитов>
                </Документ>
            </Контейнер>
        </КоммерческаяИнформация>"""

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-124
        mock_order.pk = 124
        mock_order.status = "shipped"
        mock_order.status_1c = "Отгружен"
        mock_order.paid_at = original_paid_at  # Была установлена дата
        mock_order.shipped_at = None
        mock_order.sent_to_1c = True
        mock_order.sent_to_1c_at = timezone.now()

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — дата НЕ должна измениться (тега не было)
            assert result.updated == 1
            assert mock_order.paid_at == original_paid_at

    def test_status_mapping_lower_precomputed(self):
        # [AI-Review][Low] Code Style: STATUS_MAPPING_LOWER существует и корректен.
        # ASSERT — все ключи должны быть в lowercase
        for key in STATUS_MAPPING_LOWER:
            assert key == key.lower()

        # ASSERT — все значения из STATUS_MAPPING должны быть в STATUS_MAPPING_LOWER
        for original_key, value in STATUS_MAPPING.items():
            assert STATUS_MAPPING_LOWER[original_key.lower()] == value

    def test_order_update_data_has_present_flags(self):
        # [AI-Review][Medium] Logic/Data Consistency: OrderUpdateData имеет флаги *_present.
        # ARRANGE
        data = OrderUpdateData(
            order_id="order-1",
            order_number="TEST-001",
            status_1c="Отгружен",
            paid_at=None,
            shipped_at=None,
            paid_at_present=True,
            shipped_at_present=False,
        )

        # ASSERT
        assert data.paid_at_present is True
        assert data.shipped_at_present is False

    @pytest.mark.parametrize(
        ("current_status", "status_1c"),
        [
            ("delivered", "Доставлен"),
            ("cancelled", "Отменен"),
            ("refunded", "Возвращен"),
        ],
    )
    def test_final_status_regression_is_skipped(self, current_status, status_1c):
        # [AI-Review][Medium] Финальные статусы не регрессируют в активные.
        # ARRANGE
        order_number = "FS-FINAL-001"
        xml_data = build_test_xml(order_number=order_number, status="Отгружен")

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = current_status  # финальный статус
        mock_order.status_1c = status_1c
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = True
        mock_order.sent_to_1c_at = timezone.now()

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — обновление должно быть пропущено
            assert result.updated == 0
            assert result.skipped_status_regression == 1
            assert result.skipped_unknown_status == 0
            assert mock_order.status == current_status
            # Переход заблокирован, но фактический статус 1С сохраняется —
            # расхождение видно в карточке заказа, а не только в счётчике импорта
            assert mock_order.status_1c == "Отгружен"
            mock_order.save.assert_called_once_with(update_fields=["status_1c", "sent_to_1c_at", "updated_at"])

    @pytest.mark.parametrize(
        ("current_status", "current_1c", "new_1c_status", "target_status"),
        [
            # cancelled → delivered (blocked)
            ("cancelled", "Отменен", "Доставлен", "delivered"),
            # cancelled → refunded (blocked)
            ("cancelled", "Отменен", "Возвращен", "refunded"),
            # delivered → cancelled (blocked)
            ("delivered", "Доставлен", "Отменен", "cancelled"),
            # delivered → refunded (blocked)
            ("delivered", "Доставлен", "Возвращен", "refunded"),
            # refunded → cancelled (blocked)
            ("refunded", "Возвращен", "Отменен", "cancelled"),
            # refunded → delivered (blocked)
            ("refunded", "Возвращен", "Доставлен", "delivered"),
        ],
    )
    def test_transition_between_final_statuses_is_blocked(
        self, current_status, current_1c, new_1c_status, target_status
    ):
        # [AI-Review][Medium] Переходы между финальными статусами блокируются.
        # ARRANGE
        order_number = f"FS-FINAL-TRANS-{get_unique_suffix()}"
        xml_data = build_test_xml(order_number=order_number, status=new_1c_status)

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = current_status
        mock_order.status_1c = current_1c
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = True
        mock_order.sent_to_1c_at = timezone.now()
        mock_order.payment_status = "paid"

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — переход между финальными статусами блокируется
            assert result.updated == 0
            assert result.skipped_status_regression == 1
            # Статус не изменился
            assert mock_order.status == current_status
            # Фактический статус 1С зафиксирован — менеджер видит расхождение
            assert mock_order.status_1c == new_1c_status
            mock_order.save.assert_called_once_with(update_fields=["status_1c", "sent_to_1c_at", "updated_at"])

    def test_status_update_logged_at_debug(self, caplog):
        # [AI-Review][Medium] Обновление статуса логируется на DEBUG, не INFO.
        # ARRANGE
        order_number = "FS-LOG-DEBUG-001"
        xml_data = build_test_xml(order_number=order_number, status="Отгружен")

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        # [AI-Review][Medium] Data Integrity:
        # pk должен соответствовать order_id=order-123
        mock_order.pk = 123
        mock_order.status = "pending"
        mock_order.status_1c = ""
        mock_order.paid_at = None
        mock_order.shipped_at = None
        mock_order.sent_to_1c = False
        mock_order.sent_to_1c_at = None

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            caplog.set_level(logging.DEBUG, logger="apps.orders.services.order_status_import")
            result = service.process(xml_data)

        # ASSERT
        assert result.updated == 1
        update_logs = [record for record in caplog.records if "status updated to" in record.message]
        assert update_logs, "Ожидали debug-лог обновления статуса"
        assert all(record.levelno == logging.DEBUG for record in update_logs)

    def test_parse_document_sets_present_flags(self):
        # [AI-Review][Medium] Logic/Data Consistency: _parse_document устанавливает флаги.
        # ARRANGE
        xml_str = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Документ>"
            "    <Ид>order-200</Ид>"
            "    <Номер>FS-FLAGS-1</Номер>"
            "    <ЗначенияРеквизитов>"
            "        <ЗначениеРеквизита>"
            "            <Наименование>СтатусЗаказа</Наименование>"
            "            <Значение>Отгружен</Значение>"
            "        </ЗначениеРеквизита>"
            "        <ЗначениеРеквизита>"
            "            <Наименование>ДатаОплаты</Наименование>"
            "            <Значение>2026-02-01</Значение>"
            "        </ЗначениеРеквизита>"
            "    </ЗначенияРеквизитов>"
            "</Документ>"
        )

        import defusedxml.ElementTree as ET

        document = ET.fromstring(xml_str)

        service = OrderStatusImportService()

        # ACT
        result = service._parse_document(document)

        # ASSERT — paid_at_present=True (тег есть), shipped_at_present=False (тега нет)
        assert result.paid_at_present is True
        assert result.shipped_at_present is False
        assert result.paid_at is not None


# =============================================================================
# Round 13 Review Follow-up Tests
# =============================================================================


@pytest.mark.unit
class TestRound13ReviewFollowups:
    # Тесты для исправлений Round 13 код-ревью.

    def test_import_result_skipped_property(self):
        # [AI-Review][Low] AC Deviation: ImportResult.skipped суммирует все skipped_*.
        # ARRANGE
        result = ImportResult(
            processed=10,
            updated=2,
            skipped_up_to_date=3,
            skipped_unknown_status=1,
            skipped_data_conflict=1,
            skipped_status_regression=2,
            skipped_invalid=1,
            not_found=0,
        )

        # ACT
        total_skipped = result.skipped

        # ASSERT
        assert total_skipped == 8  # 3 + 1 + 1 + 2 + 1

    def test_import_result_skipped_defaults_to_zero(self):
        # [AI-Review][Low] ImportResult.skipped возвращает 0 по умолчанию.
        # ARRANGE
        result = ImportResult()

        # ACT / ASSERT
        assert result.skipped == 0

    def test_order_update_data_has_parse_warnings_field(self):
        # [AI-Review][Medium] Observability: OrderUpdateData имеет поле parse_warnings.
        # ARRANGE
        data = OrderUpdateData(
            order_id="order-1",
            order_number="TEST-001",
            status_1c="Отгружен",
            parse_warnings=["Invalid date format: '2026-02-30'"],
        )

        # ASSERT
        assert data.parse_warnings == ["Invalid date format: '2026-02-30'"]

    def test_order_update_data_parse_warnings_defaults_to_empty(self):
        # [AI-Review][Medium] OrderUpdateData.parse_warnings по умолчанию пустой.
        # ARRANGE
        data = OrderUpdateData(
            order_id="order-1",
            order_number="TEST-001",
            status_1c="Отгружен",
        )

        # ASSERT
        assert data.parse_warnings == []

    def test_invalid_date_error_captured_in_import_result(self):
        # [AI-Review][Medium] Observability: ошибки парсинга дат попадают в ImportResult.errors.
        # ARRANGE — XML с некорректной датой
        xml_data = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<КоммерческаяИнформация ВерсияСхемы="3.1">'
            "    <Контейнер>"
            "        <Документ>"
            "            <Ид>order-1</Ид>"
            "            <Номер>FS-DATE-ERR-001</Номер>"
            "            <ЗначенияРеквизитов>"
            "                <ЗначениеРеквизита>"
            "                    <Наименование>СтатусЗаказа</Наименование>"
            "                    <Значение>Отгружен</Значение>"
            "                </ЗначениеРеквизита>"
            "                <ЗначениеРеквизита>"
            "                    <Наименование>ДатаОплаты</Наименование>"
            "                    <Значение>2026-02-30</Значение>"
            "                </ЗначениеРеквизита>"
            "            </ЗначенияРеквизитов>"
            "        </Документ>"
            "    </Контейнер>"
            "</КоммерческаяИнформация>"
        )

        service = OrderStatusImportService()

        with patch.object(service, "_bulk_fetch_orders", return_value=dict()):
            # ACT
            result = service.process(xml_data)

            # ASSERT — ошибка парсинга даты должна быть в errors
            assert result.processed == 1
            date_errors = [e for e in result.errors if "invalid paid_at date" in e.lower()]
            assert len(date_errors) == 1
            assert "2026-02-30" in date_errors[0]

    def test_parse_document_collects_date_warnings(self):
        # [AI-Review][Medium] _parse_document собирает предупреждения о датах.
        # ARRANGE
        xml_str = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            "<Документ>"
            "    <Ид>order-100</Ид>"
            "    <Номер>FS-WARN-001</Номер>"
            "    <ЗначенияРеквизитов>"
            "        <ЗначениеРеквизита>"
            "            <Наименование>СтатусЗаказа</Наименование>"
            "            <Значение>Отгружен</Значение>"
            "        </ЗначениеРеквизита>"
            "        <ЗначениеРеквизита>"
            "            <Наименование>ДатаОплаты</Наименование>"
            "            <Значение>not-a-date</Значение>"
            "        </ЗначениеРеквизита>"
            "        <ЗначениеРеквизита>"
            "            <Наименование>ДатаОтгрузки</Наименование>"
            "            <Значение>also-invalid</Значение>"
            "        </ЗначениеРеквизита>"
            "    </ЗначенияРеквизитов>"
            "</Документ>"
        )

        import defusedxml.ElementTree as ET

        document = ET.fromstring(xml_str)

        service = OrderStatusImportService()

        # ACT
        result = service._parse_document(document)

        # ASSERT — обе ошибки парсинга дат должны быть собраны
        assert len(result.parse_warnings) == 2
        assert any("paid_at" in w for w in result.parse_warnings)
        assert any("shipped_at" in w for w in result.parse_warnings)

    def test_final_statuses_derived_from_order_statuses(self):
        # [AI-Review][Low] DRY: FINAL_STATUSES производное от ORDER_STATUSES.
        from apps.orders.constants import ALL_ORDER_STATUSES, FINAL_STATUSES, ORDER_STATUSES

        # ASSERT — все финальные статусы должны быть в ORDER_STATUSES
        order_status_codes = {status for status, _ in ORDER_STATUSES}
        for final_status in FINAL_STATUSES:
            assert final_status in order_status_codes, f"{final_status} not in ORDER_STATUSES"
            assert final_status in ALL_ORDER_STATUSES

    def test_active_statuses_derived_from_order_statuses(self):
        # [AI-Review][Low] DRY: ACTIVE_STATUSES производное от ORDER_STATUSES.
        from apps.orders.constants import ACTIVE_STATUSES, ALL_ORDER_STATUSES, ORDER_STATUSES

        # ASSERT — все активные статусы должны быть в ORDER_STATUSES
        order_status_codes = {status for status, _ in ORDER_STATUSES}
        for active_status in ACTIVE_STATUSES:
            assert active_status in order_status_codes, f"{active_status} not in ORDER_STATUSES"
            assert active_status in ALL_ORDER_STATUSES

    def test_all_order_statuses_covers_final_and_active(self):
        # [AI-Review][Low] DRY: ALL_ORDER_STATUSES = FINAL_STATUSES U ACTIVE_STATUSES.
        from apps.orders.constants import ACTIVE_STATUSES, ALL_ORDER_STATUSES, FINAL_STATUSES

        # ASSERT — объединение должно равняться ALL_ORDER_STATUSES
        combined = FINAL_STATUSES | ACTIVE_STATUSES
        assert combined == ALL_ORDER_STATUSES

    def test_data_integrity_order_id_pk_mismatch_detected(self):
        # [AI-Review][Medium] Data Integrity: Conflict order_id and pk detected.
        # ARRANGE — XML с order_id=order-999, но в БД заказ с order_number имеет pk=1
        order_number = "FS-CONFLICT-001"
        xml_data = build_test_xml(
            order_id="order-999",
            order_number=order_number,
            status="Отгружен",
        )

        mock_order = _make_mock_order()
        mock_order.order_number = order_number
        mock_order.pk = 1  # Не совпадает с order-999

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_order}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            # ACT
            result = service.process(xml_data)

            # ASSERT — должен быть обнаружен конфликт данных
            assert result.skipped_data_conflict == 1
            assert result.updated == 0
            conflict_errors = [e for e in result.errors if "conflict" in e.lower()]
            assert len(conflict_errors) == 1


# =============================================================================
# Story 34-4: Master Status Aggregation
# =============================================================================


def _make_master_with_subs(
    sub_statuses: list[str],
    sub_payment_statuses: list[str] | None = None,
    master_status: str = "pending",
    master_payment_status: str = "pending",
) -> tuple:
    """Helper: создать master + sub_orders в БД."""
    from decimal import Decimal

    from tests.conftest import create_factories

    factories = create_factories()
    OrderFactory = factories["OrderFactory"]

    suffix = get_unique_suffix()
    master = OrderFactory(
        order_number=f"FS-MASTER-{suffix}",
        is_master=True,
        parent_order=None,
        status=master_status,
        payment_status=master_payment_status,
        total_amount=Decimal("1000.00"),
    )

    subs = []
    for i, status in enumerate(sub_statuses):
        ps = sub_payment_statuses[i] if sub_payment_statuses else "pending"
        sub = OrderFactory(
            order_number=f"FS-SUB-{suffix}-{i}",
            is_master=False,
            parent_order=master,
            status=status,
            payment_status=ps,
            total_amount=Decimal("500.00"),
        )
        subs.append(sub)
    return master, subs


@pytest.mark.unit
class TestMasterStatusAggregation:
    """Тесты агрегации master.status (Story 34-4, AC4, AC5, AC6, AC7, AC8)."""

    def test_aggregate_all_same_status(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["confirmed", "confirmed"])
        service = OrderStatusImportService()

        # ACT
        new_status, regression_blocked = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "confirmed"
        assert regression_blocked is False

    def test_aggregate_mixed_with_pending(self):
        # ARRANGE — master в confirmed, но есть sub в pending → должно стать pending
        master, subs = _make_master_with_subs(["pending", "confirmed"], master_status="confirmed")
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "pending"

    def test_aggregate_mixed_no_pending_returns_earliest(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["confirmed", "shipped"])
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "confirmed"

    def test_aggregate_mixed_processing_and_delivered(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["processing", "delivered"])
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "processing"

    def test_aggregate_all_cancelled(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["cancelled", "cancelled"])
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "cancelled"

    def test_aggregate_cancelled_plus_active(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["cancelled", "shipped"])
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "shipped"

    def test_aggregate_cancelled_plus_refunded(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["cancelled", "refunded"])
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "cancelled"

    def test_aggregate_all_delivered(self):
        # ARRANGE
        master, subs = _make_master_with_subs(["delivered", "delivered"])
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "delivered"

    def test_aggregate_empty_sub_orders(self):
        """Legacy master без subs — не трогаем."""
        # ARRANGE
        from decimal import Decimal

        from tests.conftest import create_factories

        factories = create_factories()
        OrderFactory = factories["OrderFactory"]

        master = OrderFactory(
            order_number=f"FS-LEGACY-{get_unique_suffix()}",
            is_master=True,
            parent_order=None,
            status="pending",
            total_amount=Decimal("100.00"),
        )
        service = OrderStatusImportService()

        # ACT
        new_status, regression_blocked = service._aggregate_master_status(master)

        # ASSERT
        assert new_status is None
        assert regression_blocked is False

    def test_aggregate_status_regression_blocked(self):
        """AC5: блокировка регрессии финального статуса мастера."""
        # ARRANGE
        master, subs = _make_master_with_subs(
            ["shipped", "shipped"],
            master_status="delivered",
        )
        service = OrderStatusImportService()

        # ACT
        new_status, regression_blocked = service._aggregate_master_status(master)

        # ASSERT
        assert new_status is None
        assert regression_blocked is True

    def test_aggregate_payment_all_paid(self):
        """AC6: все субзаказы оплачены → master.payment_status='paid'."""
        # ARRANGE
        master, subs = _make_master_with_subs(
            ["confirmed", "confirmed"],
            sub_payment_statuses=["paid", "paid"],
        )
        service = OrderStatusImportService()

        # ACT
        new_ps = service._aggregate_master_payment_status(master)

        # ASSERT
        assert new_ps == "paid"

    def test_aggregate_payment_refunded_priority(self):
        """AC6: refunded приоритетнее paid."""
        # ARRANGE
        master, subs = _make_master_with_subs(
            ["cancelled", "confirmed"],
            sub_payment_statuses=["refunded", "paid"],
        )
        service = OrderStatusImportService()

        # ACT
        new_ps = service._aggregate_master_payment_status(master)

        # ASSERT
        assert new_ps == "refunded"

    def test_aggregate_payment_mixed_pending_paid(self):
        """AC6: mixed pending+paid → pending."""
        # ARRANGE — master в paid, но есть sub в pending → должно стать pending
        master, subs = _make_master_with_subs(
            ["pending", "confirmed"],
            sub_payment_statuses=["pending", "paid"],
            master_payment_status="paid",
        )
        service = OrderStatusImportService()

        # ACT
        new_ps = service._aggregate_master_payment_status(master)

        # ASSERT
        assert new_ps == "pending"

    def test_aggregate_sent_to_1c_at_max(self):
        """AC7: master.sent_to_1c_at = max(sub.sent_to_1c_at)."""
        # ARRANGE
        master, subs = _make_master_with_subs(["confirmed", "confirmed"])
        t1 = timezone.now() - timedelta(hours=2)
        t2 = timezone.now()
        subs[0].sent_to_1c_at = t1
        subs[0].save(update_fields=["sent_to_1c_at"])
        subs[1].sent_to_1c_at = t2
        subs[1].save(update_fields=["sent_to_1c_at"])
        service = OrderStatusImportService()

        # ACT
        new_ts = service._aggregate_master_sent_to_1c_at(master)

        # ASSERT
        assert new_ts == t2

    def test_aggregate_sent_to_1c_at_none_filter(self):
        """AC7: None значения игнорируются."""
        # ARRANGE
        master, subs = _make_master_with_subs(["confirmed", "confirmed"])
        t1 = timezone.now()
        subs[0].sent_to_1c_at = t1
        subs[0].save(update_fields=["sent_to_1c_at"])
        subs[1].sent_to_1c_at = None
        subs[1].save(update_fields=["sent_to_1c_at"])
        service = OrderStatusImportService()

        # ACT
        new_ts = service._aggregate_master_sent_to_1c_at(master)

        # ASSERT
        assert new_ts == t1

    def test_master_paid_at_shipped_at_not_aggregated(self):
        """AC8: paid_at/shipped_at мастера не изменяются."""
        # ARRANGE
        master, subs = _make_master_with_subs(["confirmed", "confirmed"])
        master.paid_at = None
        master.shipped_at = None
        master.save(update_fields=["paid_at", "shipped_at"])
        t = timezone.now()
        subs[0].paid_at = t
        subs[0].save(update_fields=["paid_at"])
        subs[1].paid_at = None
        subs[1].save(update_fields=["paid_at"])
        service = OrderStatusImportService()
        result = ImportResult()
        aggregated_ids: set[int] = set()

        # ACT
        service._apply_master_aggregation({master.pk}, result, aggregated_ids)

        # ASSERT — master.paid_at/shipped_at не попали в update_fields
        master.refresh_from_db()
        assert master.paid_at is None
        assert master.shipped_at is None

    def test_aggregate_idempotent_no_save_if_unchanged(self):
        """AC12: если статус уже верный — save() не вызывается."""
        # ARRANGE
        master, subs = _make_master_with_subs(
            ["confirmed", "confirmed"],
            master_status="confirmed",
        )
        service = OrderStatusImportService()

        # ACT
        new_status, regression_blocked = service._aggregate_master_status(master)

        # ASSERT
        assert new_status is None
        assert regression_blocked is False

    def test_vat_group_none_sub_included_in_aggregation(self):
        """AC13: sub с vat_group=None участвует в агрегации."""
        # ARRANGE
        from decimal import Decimal

        from tests.conftest import create_factories

        factories = create_factories()
        OrderFactory = factories["OrderFactory"]

        suffix = get_unique_suffix()
        master = OrderFactory(
            order_number=f"FS-MASTER-{suffix}",
            is_master=True,
            parent_order=None,
            status="pending",
            total_amount=Decimal("1000.00"),
        )
        sub_no_vat = OrderFactory(
            order_number=f"FS-SUB-NV-{suffix}",
            is_master=False,
            parent_order=master,
            vat_group=None,
            status="confirmed",
            total_amount=Decimal("500.00"),
        )
        sub_with_vat = OrderFactory(
            order_number=f"FS-SUB-V5-{suffix}",
            is_master=False,
            parent_order=master,
            vat_group=Decimal("5.00"),
            status="confirmed",
            total_amount=Decimal("500.00"),
        )
        service = OrderStatusImportService()

        # ACT
        new_status, _ = service._aggregate_master_status(master)

        # ASSERT
        assert new_status == "confirmed"


@pytest.mark.unit
class TestMasterGuardInImport:
    """Тесты master-guard (Story 34-4, AC2)."""

    def test_master_with_subs_is_rejected(self):
        """AC2: XML с номером мастера с subs → SKIPPED_MASTER_UNEXPECTED."""
        # ARRANGE
        from decimal import Decimal

        from tests.conftest import create_factories

        factories = create_factories()
        OrderFactory = factories["OrderFactory"]

        suffix = get_unique_suffix()
        master = OrderFactory(
            order_number=f"FS-MG-{suffix}",
            is_master=True,
            parent_order=None,
            status="pending",
            sent_to_1c=False,
            total_amount=Decimal("1000.00"),
        )
        OrderFactory(
            order_number=f"FS-MG-SUB-{suffix}",
            is_master=False,
            parent_order=master,
            status="pending",
            total_amount=Decimal("500.00"),
        )
        xml_data = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{master.pk}",
            order_number=master.order_number,
            status="Отгружен",
        )
        service = OrderStatusImportService()

        # ACT
        result = service.process(xml_data)

        # ASSERT
        assert result.skipped_master_unexpected == 1
        assert result.updated == 0

    def test_legacy_master_without_subs_processed_normally(self):
        """AC2: legacy master без subs обновляется как раньше."""
        # ARRANGE
        from decimal import Decimal

        from tests.conftest import create_factories

        factories = create_factories()
        OrderFactory = factories["OrderFactory"]

        suffix = get_unique_suffix()
        master = OrderFactory(
            order_number=f"FS-LEG-{suffix}",
            is_master=True,
            parent_order=None,
            status="pending",
            sent_to_1c=False,
            total_amount=Decimal("100.00"),
        )
        xml_data = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{master.pk}",
            order_number=master.order_number,
            status="Отгружен",
        )
        service = OrderStatusImportService()

        # ACT
        result = service.process(xml_data)

        # ASSERT
        assert result.updated == 1
        master.refresh_from_db()
        assert master.status == "shipped"

    def test_sub_order_processed_normally(self):
        """AC1: XML с номером субзаказа → sub обновлён, master агрегирован."""
        # ARRANGE
        from decimal import Decimal

        from tests.conftest import create_factories

        factories = create_factories()
        OrderFactory = factories["OrderFactory"]

        suffix = get_unique_suffix()
        master = OrderFactory(
            order_number=f"FS-MSUB-{suffix}",
            is_master=True,
            parent_order=None,
            status="pending",
            sent_to_1c=False,
            total_amount=Decimal("1000.00"),
        )
        sub = OrderFactory(
            order_number=f"FS-MSUB-S1-{suffix}",
            is_master=False,
            parent_order=master,
            status="pending",
            sent_to_1c=False,
            total_amount=Decimal("500.00"),
        )
        xml_data = build_test_xml(
            order_id=f"{ORDER_ID_PREFIX}{sub.pk}",
            order_number=sub.order_number,
            status="Подтвержден",
        )
        service = OrderStatusImportService()

        # ACT
        result = service.process(xml_data)

        # ASSERT
        assert result.updated == 1
        sub.refresh_from_db()
        assert sub.status == "confirmed"
        master.refresh_from_db()
        assert master.status == "confirmed"


# =============================================================================
# Story 34-5: Modern-flow unit tests (Group B) — sub-order mock-based
# =============================================================================


def _make_sub_mock_order(parent_order_id: int = 9999, **overrides):
    """Создать mock субзаказа (is_master=False, parent_order_id задан).

    Returns:
        MagicMock, симулирующий sub-order для unit-тестов импорта.
    """
    mock = _make_mock_order()
    mock.is_master = False
    mock.parent_order_id = parent_order_id
    mock.sub_orders.exists.return_value = False
    for key, value in overrides.items():
        setattr(mock, key, value)
    return mock


@pytest.mark.unit
class TestModernSubOrderImportUnit:
    """Group B: modern-flow unit-тесты с mock sub-orders (Story 34-5, AC3).

    Проверяют, что import service корректно обрабатывает sub-order:
    - master-guard не отклоняет is_master=False заказы
    - статус субзаказа обновляется
    - parent_order_id фигурирует для агрегации (даже если мастер не в DB)
    """

    def test_sub_order_not_rejected_by_master_guard(self):
        """Sub-order (is_master=False) не отклоняется master-guard."""
        order_number = f"FS-SUB-UNIT-{get_unique_suffix()}"
        xml_data = build_test_xml(
            order_id="order-500",
            order_number=order_number,
            status="Подтвержден",
        )
        mock_sub = _make_sub_mock_order(parent_order_id=1001)
        mock_sub.pk = 500
        mock_sub.order_number = order_number
        mock_sub.status = "pending"
        mock_sub.status_1c = ""
        mock_sub.sent_to_1c = False
        mock_sub.sent_to_1c_at = None
        mock_sub.paid_at = None
        mock_sub.shipped_at = None

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_sub}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            result = service.process(xml_data)

        assert result.updated == 1
        assert result.skipped_master_unexpected == 0
        mock_sub.save.assert_called_once()

    def test_sub_order_status_updated_to_shipped(self):
        """XML Отгружен → sub.status='shipped' после обработки."""
        order_number = f"FS-SUB-SHIP-{get_unique_suffix()}"
        sub_pk = 600
        xml_data = build_test_xml(
            order_id=f"order-{sub_pk}",
            order_number=order_number,
            status="Отгружен",
        )
        mock_sub = _make_sub_mock_order(parent_order_id=1002)
        mock_sub.pk = sub_pk
        mock_sub.order_number = order_number
        mock_sub.status = "pending"
        mock_sub.status_1c = ""
        mock_sub.sent_to_1c = False
        mock_sub.sent_to_1c_at = None
        mock_sub.paid_at = None
        mock_sub.shipped_at = None

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_sub}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            result = service.process(xml_data)

        assert result.updated == 1
        assert mock_sub.status == "shipped"
        assert mock_sub.status_1c == "Отгружен"
        assert mock_sub.sent_to_1c is True

    def test_sub_order_xml_addressed_by_sub_pk(self):
        """XML <Ід>order-{sub.pk}</Ід> корректно парсится для субзаказа."""
        sub_pk = 700
        order_number = f"FS-SUB-ID-{get_unique_suffix()}"
        xml_data = build_test_xml(
            order_id=f"order-{sub_pk}",
            order_number=order_number,
            status="Доставлен",
        )
        mock_sub = _make_sub_mock_order(parent_order_id=1003)
        mock_sub.pk = sub_pk
        mock_sub.order_number = order_number
        mock_sub.status = "shipped"
        mock_sub.status_1c = "Отгружен"
        mock_sub.sent_to_1c = True
        mock_sub.sent_to_1c_at = timezone.now()
        mock_sub.paid_at = None
        mock_sub.shipped_at = None

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_sub}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            result = service.process(xml_data)

        assert result.updated == 1
        assert mock_sub.status == "delivered"

    def test_sub_order_regression_blocked_same_as_legacy(self):
        """Статусная регрессия блокируется для sub-order так же, как для legacy."""
        order_number = f"FS-SUB-REG-{get_unique_suffix()}"
        xml_data = build_test_xml(
            order_id="order-800",
            order_number=order_number,
            status="Подтвержден",  # confirmed < shipped
        )
        mock_sub = _make_sub_mock_order(parent_order_id=1004)
        mock_sub.pk = 800
        mock_sub.order_number = order_number
        mock_sub.status = "shipped"
        mock_sub.status_1c = "Отгружен"
        mock_sub.sent_to_1c = True
        mock_sub.sent_to_1c_at = timezone.now()
        mock_sub.paid_at = None
        mock_sub.shipped_at = None

        service = OrderStatusImportService()
        mock_cache = {f"num:{order_number}": mock_sub}

        with patch.object(service, "_bulk_fetch_orders", return_value=mock_cache):
            result = service.process(xml_data)

        assert result.skipped_status_regression == 1
        assert result.updated == 0
        assert mock_sub.status == "shipped"
        # Статус OPTISPORT не регрессирует, но фактический статус 1С фиксируется:
        # иначе расхождение с 1С было бы видно только в счётчике импорта
        assert mock_sub.status_1c == "Подтвержден"
        mock_sub.save.assert_called_once_with(update_fields=["status_1c", "sent_to_1c_at", "updated_at"])


# =============================================================================
# Выгрузка заказов БУС (bus_format=True), спека spec-1c-order-statuses-import
# =============================================================================

BUS_NS = "urn:1C.ru:commerceml_3"


def build_bus_document(
    order_id: str = "order-123",
    order_number: str = "FS-BUS-001",
    status: str | None = "Передан на склад",
    cancelled: bool = False,
    deletion_mark: bool = False,
    lines: tuple[str, ...] = ("goods-guid-1",),
    operation: str = "Заказ товара",
    extra_requisites: dict[str, str] | None = None,
) -> str:
    """Документ в раскладке `БУС_ВыгрузкаСервер.СформироватьЗаказ` (Module.bsl:7981)."""
    requisites = {"Проведен": "true", "Отменен": "true" if cancelled else "false"}
    if status is not None:
        requisites["Статуса заказа ИД"] = status
    requisites.update(extra_requisites or {})
    requisites_xml = "".join(
        f"<ЗначениеРеквизита><Наименование>{name}</Наименование><Значение>{value}</Значение></ЗначениеРеквизита>"
        for name, value in requisites.items()
    )
    lines_xml = "".join(f"<Товар><Ид>{line_id}</Ид><Количество>1</Количество></Товар>" for line_id in lines)
    return (
        f"<Документ><Ид>{order_id}</Ид><Номер>{order_number}</Номер>"
        f"<ПометкаУдаления>{'true' if deletion_mark else 'false'}</ПометкаУдаления>"
        f"<Дата>2026-11-23</Дата><ХозОперация>{operation}</ХозОперация>"
        f"<Товары>{lines_xml}</Товары>"
        f"<ЗначенияРеквизитов>{requisites_xml}</ЗначенияРеквизитов></Документ>"
    )


def build_bus_xml(*documents: str) -> str:
    """Контейнер выгрузки БУС с namespace CommerceML 3."""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'<КоммерческаяИнформация xmlns="{BUS_NS}" ВерсияСхемы="3.1" ДатаФормирования="2026-11-23T12:00:00">'
        f"<Контейнер>{''.join(documents)}</Контейнер></КоммерческаяИнформация>"
    )


@pytest.mark.unit
class TestBusFormatParsing:
    """Разбор документа БУС: namespace, ХозОперация, источник статуса, отмена."""

    def test_namespace_is_stripped_and_bus_status_requisite_read(self):
        service = OrderStatusImportService(bus_format=True)

        updates, total, errors = service._parse_orders_xml(build_bus_xml(build_bus_document()))

        assert total == 1
        assert errors == []
        assert len(updates) == 1
        assert updates[0].status_1c == "Передан на склад"
        assert updates[0].order_id == "order-123"
        assert updates[0].final_status_blocked is False

    def test_legacy_mode_also_reads_bus_status_requisite(self):
        """«Статуса заказа ИД» читается в обоих режимах, namespace снимается в обоих."""
        service = OrderStatusImportService()

        updates, _, errors = service._parse_orders_xml(build_bus_xml(build_bus_document(status="К выполнению")))

        assert errors == []
        assert updates[0].status_1c == "К выполнению"

    def test_bus_status_requisite_wins_over_legacy_requisite(self):
        service = OrderStatusImportService(bus_format=True)
        xml = build_bus_xml(build_bus_document(status="Закрыт", extra_requisites={"СтатусЗаказа": "К выполнению"}))

        updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].status_1c == "Закрыт"

    @pytest.mark.parametrize("bus_format", [False, True])
    def test_non_order_document_is_skipped_without_error(self, bus_format):
        service = OrderStatusImportService(bus_format=bus_format)
        skips: dict[str, int] = {}
        xml = build_bus_xml(build_bus_document(operation="Выплата безналичных денег"), build_bus_document())

        updates, total, errors = service._parse_orders_xml(xml, skips=skips)

        assert total == 2
        assert errors == []
        assert len(updates) == 1
        assert skips == {"skipped_non_order": 1}

    def test_no_status_is_counted_not_error_in_bus_mode(self):
        service = OrderStatusImportService(bus_format=True)

        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            result = service.process(build_bus_xml(build_bus_document(status=None)))

        assert result.skipped_no_status == 1
        assert result.skipped_invalid == 0
        assert result.errors == []
        assert result.skipped == 1

    def test_no_status_is_still_invalid_in_legacy_mode(self):
        service = OrderStatusImportService()

        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            result = service.process(build_bus_xml(build_bus_document(status=None)))

        assert result.skipped_invalid == 1
        assert result.skipped_no_status == 0
        assert len(result.errors) == 1

    def test_payment_and_shipment_dates_are_ignored_in_bus_mode(self):
        service = OrderStatusImportService(bus_format=True)
        xml = build_bus_xml(
            build_bus_document(extra_requisites={"ДатаОплаты": "2026-11-20", "ДатаОтгрузки": "2026-11-21"})
        )

        updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].paid_at is None
        assert updates[0].paid_at_present is False
        assert updates[0].shipped_at_present is False

    def test_cancel_without_lines_becomes_cancelled_status(self):
        service = OrderStatusImportService(bus_format=True)
        xml = build_bus_xml(build_bus_document(status="К выполнению", cancelled=True, lines=()))

        updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].status_1c == "Отменен"
        assert STATUS_MAPPING[updates[0].status_1c] == "cancelled"
        assert updates[0].final_status_blocked is False

    def test_cancel_with_only_delivery_line_is_real(self):
        service = OrderStatusImportService(bus_format=True)
        xml = build_bus_xml(build_bus_document(status=None, cancelled=True, lines=("ORDER_DELIVERY",)))

        updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].status_1c == "Отменен"

    def test_cancel_with_deletion_mark_is_real_even_with_lines(self):
        service = OrderStatusImportService(bus_format=True)
        xml = build_bus_xml(build_bus_document(cancelled=True, deletion_mark=True))

        updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].status_1c == "Отменен"

    def test_false_cancel_keeps_mapped_status_and_blocks_final(self, caplog):
        service = OrderStatusImportService(bus_format=True)
        xml = build_bus_xml(build_bus_document(status="Передан на склад", cancelled=True))

        with caplog.at_level(logging.WARNING):
            updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].status_1c == "Передан на склад"
        assert updates[0].final_status_blocked is True
        assert updates[0].parse_warnings
        assert "Выгружать отменённые товары" in caplog.text

    def test_legacy_mode_ignores_cancel_requisite(self):
        service = OrderStatusImportService()
        xml = build_bus_xml(build_bus_document(status="К выполнению", cancelled=True, lines=()))

        updates, _, _ = service._parse_orders_xml(xml)

        assert updates[0].status_1c == "К выполнению"
        assert updates[0].final_status_blocked is False


@pytest.mark.unit
class TestBusFormatProcessing:
    """Матрица I/O спеки в режиме bus_format (заказы — моки, без БД)."""

    def _run(self, xml: str, order) -> ImportResult:
        service = OrderStatusImportService(bus_format=True)
        cache = {f"num:{order.order_number}": order, f"pk:{order.pk}": order}
        with patch.object(service, "_bulk_fetch_orders", return_value=cache):
            return service.process(xml)

    def _order(self, status: str, status_1c: str = "", number: str = "FS-BUS-001"):
        order = _make_mock_order(status=status, status_1c=status_1c, sent_to_1c=True)
        order.pk = 123
        order.order_number = number
        return order

    def test_stage_at_warehouse_from_processing(self):
        order = self._order("processing", "К выполнению")

        result = self._run(build_bus_xml(build_bus_document(status="Передан на склад")), order)

        assert result.updated == 1
        assert order.status == "at_warehouse"
        assert order.status_1c == "Передан на склад"

    def test_shipped_does_not_regress_to_at_warehouse(self):
        order = self._order("shipped", "Отгружен")

        result = self._run(build_bus_xml(build_bus_document(status="Передан на склад")), order)

        assert result.skipped_status_regression == 1
        assert order.status == "shipped"
        assert order.status_1c == "Передан на склад"

    def test_real_cancel_sets_cancelled_and_status_1c(self):
        order = self._order("at_warehouse", "Передан на склад")

        result = self._run(build_bus_xml(build_bus_document(status=None, cancelled=True, lines=())), order)

        assert result.updated == 1
        assert order.status == "cancelled"
        assert order.status_1c == "Отменен"

    def test_false_cancel_with_non_final_status_is_applied(self):
        order = self._order("processing", "К выполнению")

        result = self._run(build_bus_xml(build_bus_document(status="Передан на склад", cancelled=True)), order)

        assert result.updated == 1
        assert order.status == "at_warehouse"

    def test_false_cancel_with_final_status_keeps_status_and_writes_status_1c(self):
        """«Закрыт» при `Отменен`=true и живых строках: `delivered` начислил бы бонус за отмену."""
        order = self._order("shipped", "Отгружен")

        result = self._run(build_bus_xml(build_bus_document(status="Закрыт", cancelled=True)), order)

        assert result.updated == 0
        assert result.skipped_status_regression == 1
        assert order.status == "shipped"
        assert order.status_1c == "Закрыт"
        order.save.assert_called_once_with(update_fields=["status_1c", "sent_to_1c_at", "updated_at"])

    def test_closed_without_cancel_becomes_delivered(self):
        order = self._order("shipped", "Отгружен")

        result = self._run(build_bus_xml(build_bus_document(status="Закрыт")), order)

        assert result.updated == 1
        assert order.status == "delivered"

    def test_foreign_order_is_not_found(self):
        service = OrderStatusImportService(bus_format=True)

        with patch.object(service, "_bulk_fetch_orders", return_value={}):
            result = service.process(build_bus_xml(build_bus_document(order_id="7d1c-guid", order_number="УТ-42")))

        assert result.not_found == 1
        assert result.updated == 0

    def test_payment_date_does_not_mark_order_paid(self):
        order = self._order("processing", "К выполнению")
        order.payment_status = "pending"
        xml = build_bus_xml(build_bus_document(status="К выполнению", extra_requisites={"ДатаОплаты": "2026-11-20"}))

        self._run(xml, order)

        assert order.payment_status == "pending"
        assert order.paid_at is None


# Состояния «Заказа клиента» УТ 11 по жизненному циклу — у каждого свой Ид статуса
# (spec-1c-order-statuses-followup: таблица 1:1 в форме БУС).
UT11_ORDER_STATES: tuple[tuple[str, str], ...] = (
    ("Ожидается согласование", "pending"),
    ("Ожидается оплата до обеспечения", "processing"),
    ("Готов к обеспечению", "processing"),
    ("Ожидается оплата до отгрузки", "processing"),
    ("Ожидается обеспечение", "processing"),
    ("Готов к отгрузке", "at_warehouse"),
    ("В процессе отгрузки", "at_warehouse"),
    ("Ожидается оплата", "shipped"),
    ("Готов к закрытию", "shipped"),
    ("Закрыт", "delivered"),
)

# Прежние ключи: на них держатся настроенные базы и реальная выгрузка orders_1_89b0ff0d-….xml
LEGACY_STATUS_KEYS: dict[str, str] = {
    "ОжидаетОбработки": "processing",
    "Подтвержден": "confirmed",
    "Отгружен": "shipped",
    "Доставлен": "delivered",
    "Отменен": "cancelled",
    "Возвращен": "refunded",
    "Не согласован": "pending",
    "На согласовании": "pending",
    "К выполнению": "processing",
    "Передан на склад": "at_warehouse",
    "Закрыт": "delivered",
}


@pytest.mark.unit
class TestUT11StatesOneToOne:
    """Каждому состоянию УТ — свой одноимённый Ид статуса, порядок ключей — по жизненному циклу.

    Форма БУС собирает таблицу соответствий по строке на Ид в порядке `mode=info`,
    а выгрузка заказа берёт первую строку с нужным состоянием (`БУС_ВыгрузкаСервер:8179`).
    """

    @pytest.mark.parametrize(("state", "expected"), UT11_ORDER_STATES)
    def test_ut11_state_is_mapped(self, state, expected):
        assert STATUS_MAPPING[state] == expected
        assert STATUS_MAPPING_LOWER[state.lower()] == expected

    def test_first_ten_keys_are_ut11_states_in_lifecycle_order(self):
        assert list(STATUS_MAPPING)[: len(UT11_ORDER_STATES)] == [state for state, _ in UT11_ORDER_STATES]

    @pytest.mark.parametrize(("key", "expected"), LEGACY_STATUS_KEYS.items())
    def test_legacy_key_is_preserved(self, key, expected):
        assert STATUS_MAPPING[key] == expected

    def _order(self, status: str, status_1c: str = ""):
        order = _make_mock_order(status=status, status_1c=status_1c, sent_to_1c=True)
        order.pk = 123
        order.order_number = "FS-BUS-001"
        return order

    def _run(self, xml: str, order, bus_format: bool = True) -> ImportResult:
        service = OrderStatusImportService(bus_format=bus_format)
        cache = {f"num:{order.order_number}": order, f"pk:{order.pk}": order}
        with patch.object(service, "_bulk_fetch_orders", return_value=cache):
            return service.process(xml)

    def test_new_status_id_moves_processing_to_at_warehouse(self):
        order = self._order("processing", "Ожидается обеспечение")

        result = self._run(build_bus_xml(build_bus_document(status="В процессе отгрузки")), order)

        assert result.updated == 1
        assert order.status == "at_warehouse"
        assert order.status_1c == "В процессе отгрузки"

    def test_old_status_id_works_as_before(self):
        order = self._order("processing", "К выполнению")

        result = self._run(build_bus_xml(build_bus_document(status="Передан на склад")), order)

        assert result.updated == 1
        assert order.status == "at_warehouse"
        assert order.status_1c == "Передан на склад"

    def test_cancel_on_new_status_id_becomes_cancelled(self):
        order = self._order("processing", "Ожидается обеспечение")

        result = self._run(
            build_bus_xml(build_bus_document(status="Готов к закрытию", cancelled=True, lines=())),
            order,
        )

        assert result.updated == 1
        assert order.status == "cancelled"
        assert order.status_1c == "Отменен"

    def test_false_cancel_on_new_status_id_applies_mapped_status_with_warning(self, caplog):
        order = self._order("processing", "Ожидается обеспечение")

        with caplog.at_level(logging.WARNING):
            result = self._run(
                build_bus_xml(build_bus_document(status="Готов к закрытию", cancelled=True)),
                order,
            )

        assert result.updated == 1
        assert order.status == "shipped"
        assert order.status_1c == "Готов к закрытию"
        assert "Выгружать отменённые товары" in caplog.text

    def test_legacy_path_recognises_new_status_names(self):
        order = self._order("processing", "К выполнению")

        result = self._run(
            build_test_xml(order_id="order-123", order_number="FS-BUS-001", status="Готов к отгрузке"),
            order,
            bus_format=False,
        )

        assert result.updated == 1
        assert order.status == "at_warehouse"
        assert order.status_1c == "Готов к отгрузке"


@pytest.mark.unit
class TestRegressionIsNotAnError:
    """Блокировка отката — штатный пропуск: INFO, без записи в `errors`.

    Прод 01.12.2026: заказ на согласовании в 1С («Ожидается согласование» → `pending`)
    при `processing` на сайте давал WARNING и `errors=1` в `[BUS ORDERS]` на каждом
    обмене, хотя так и задумано.
    """

    LOGGER = "apps.orders.services.order_status_import"

    def _order(self, status: str, status_1c: str = ""):
        order = _make_mock_order(status=status, status_1c=status_1c, sent_to_1c=True)
        order.pk = 123
        order.order_number = "FS-BUS-001"
        return order

    def _run(self, xml: str, order) -> ImportResult:
        service = OrderStatusImportService(bus_format=True)
        cache = {f"num:{order.order_number}": order, f"pk:{order.pk}": order}
        with patch.object(service, "_bulk_fetch_orders", return_value=cache):
            return service.process(xml)

    def test_priority_regression_logged_info_without_error(self, caplog):
        order = self._order("processing")

        with caplog.at_level(logging.INFO, logger=self.LOGGER):
            result = self._run(build_bus_xml(build_bus_document(status="Ожидается согласование")), order)

        assert result.skipped_status_regression == 1
        assert result.errors == []
        assert order.status == "processing"
        assert order.status_1c == "Ожидается согласование"
        regression_records = [r for r in caplog.records if "status regression" in r.getMessage()]
        assert [r.levelno for r in regression_records] == [logging.INFO]
        assert "FS-BUS-001" in regression_records[0].getMessage()

    def test_transition_from_final_logged_info_without_error(self, caplog):
        order = self._order("delivered", "Закрыт")

        with caplog.at_level(logging.INFO, logger=self.LOGGER):
            result = self._run(build_bus_xml(build_bus_document(status="Готов к закрытию")), order)

        assert result.skipped_status_regression == 1
        assert result.errors == []
        assert order.status == "delivered"
        assert order.status_1c == "Готов к закрытию"
        final_records = [r for r in caplog.records if "transition from final status" in r.getMessage()]
        assert [r.levelno for r in final_records] == [logging.INFO]

    def test_false_cancel_block_stays_warning(self, caplog):
        """Отмена при живых строках — сигнал о галке в 1С, остаётся WARNING."""
        order = self._order("processing", "Ожидается обеспечение")

        with caplog.at_level(logging.INFO, logger=self.LOGGER):
            result = self._run(build_bus_xml(build_bus_document(status="Закрыт", cancelled=True)), order)

        assert result.skipped_status_regression == 1
        assert order.status == "processing"
        assert any(r.levelno == logging.WARNING and "blocked" in r.getMessage() for r in caplog.records)


@pytest.mark.unit
class TestAtWarehousePriority:
    """`at_warehouse` встаёт между `processing` и `shipped`, логика регрессий прежняя."""

    def test_priority_order(self):
        from apps.orders.constants import ACTIVE_STATUSES, STATUS_PRIORITY

        assert STATUS_PRIORITY["processing"] < STATUS_PRIORITY["at_warehouse"] < STATUS_PRIORITY["shipped"]
        assert STATUS_PRIORITY == {
            "pending": 1,
            "confirmed": 2,
            "processing": 3,
            "at_warehouse": 4,
            "shipped": 5,
            "delivered": 6,
            "cancelled": 0,
            "refunded": 0,
        }
        assert "at_warehouse" in ACTIVE_STATUSES

    def test_master_aggregates_to_slowest_sub_order(self):
        service = OrderStatusImportService()
        master = MagicMock()
        master.status = "processing"
        master.sub_orders.values_list.return_value = ["at_warehouse", "shipped"]

        new_status, blocked = service._aggregate_master_status(master)

        assert (new_status, blocked) == ("at_warehouse", False)
