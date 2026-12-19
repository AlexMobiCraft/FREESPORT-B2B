/**
 * OrderDetail Client Component
 * Клиентская часть страницы детального просмотра заказа
 * Story 16.2 - SSR: Интерактивность (повторить заказ, экспорт PDF)
 */

'use client';

import React, { useState, useCallback } from 'react';
import { OrderDetail } from './OrderDetail';
import { useToast } from '@/components/ui';
import { useCartStore } from '@/stores/cartStore';
import { authSelectors } from '@/stores/authStore';
import { generateOrderPdf } from '@/utils/orderPdfExport';
import { formatOrderNumber } from '@/utils/orderNumberFormat';
import { getItemsLabel, getItemsLabelGenitive } from '@/utils/itemsLabel';
import type { Order, OrderItem } from '@/types/order';

/** Причина отказа у позиции, пропущенной клиентом: варианта нет или он неактивен */
const UNAVAILABLE_REASON = 'Товар больше недоступен';
/** Сколько позиций называть в уведомлении «Повторить заказ», остальные — «и ещё K» */
const MAX_LISTED_ITEMS = 3;
/** Сколько висит уведомление с перечнем недобавленных позиций, мс */
const REFUSALS_TOAST_DURATION = 10000;

/** Название позиции с размером и цветом: у размеров одной модели `product_name` одинаков */
const itemName = (item: OrderItem) => {
  const options = [item.variant_size, item.variant_color].filter(Boolean).join(', ');
  return options ? `${item.product_name} (${options})` : item.product_name;
};

/**
 * Строки о недобавленных позициях: отказы с причиной — по строке на позицию под
 * «Не добавлены:», отказы без причины (сеть, 5xx) — одной строкой
 */
const refusalLines = (explained: string[], unexplained: string[]) => {
  const lines: string[] = [];

  if (explained.length > 0) {
    lines.push('Не добавлены:', ...explained.slice(0, MAX_LISTED_ITEMS));
    if (explained.length > MAX_LISTED_ITEMS) {
      lines.push(`и ещё ${explained.length - MAX_LISTED_ITEMS}`);
    }
  }

  if (unexplained.length > 0) {
    const rest = unexplained.length - MAX_LISTED_ITEMS;
    const names = unexplained.slice(0, MAX_LISTED_ITEMS).join(', ');
    const more = rest > 0 ? ` и ещё ${rest}` : '';
    lines.push(`Не удалось добавить: ${names}${more}. Попробуйте ещё раз`);
  }

  return lines;
};

interface OrderDetailClientProps {
  order: Order;
}

/**
 * Клиентский компонент для интерактивных действий с заказом
 * Получает данные заказа из Server Component (SSR)
 */
export function OrderDetailClient({ order }: OrderDetailClientProps) {
  const toast = useToast();

  const isB2BUser = authSelectors.useIsB2BUser();
  const addItem = useCartStore(state => state.addItem);
  const refetchSilently = useCartStore(state => state.refetchSilently);

  const [isRepeatLoading, setIsRepeatLoading] = useState(false);
  const [isExportLoading, setIsExportLoading] = useState(false);

  /**
   * Повторить заказ - добавить все товары в корзину
   * ВАЖНО: cartStore.addItem требует variant_id, не product_id
   */
  const handleRepeatOrder = useCallback(async () => {
    if (!order?.items || order.items.length === 0) {
      toast.warning('В заказе нет товаров для добавления в корзину', 'Пустой заказ');
      return;
    }

    setIsRepeatLoading(true);

    let successCount = 0;
    /** «товар — причина»: причину назвал сервер или позиция пропущена клиентом */
    const explained: string[] = [];
    /** Названия позиций, отказ по которым пришёл без причины */
    const unexplained: string[] = [];
    /** Хоть один запрос добавления вернул отказ */
    let addFailed = false;

    try {
      for (const item of order.items) {
        // Проверяем наличие варианта и его активность (AC5: предупреждение о недоступных товарах)
        if (!item.variant || !item.variant.is_active) {
          explained.push(`${itemName(item)} — ${UNAVAILABLE_REASON}`);
          continue;
        }

        try {
          // Используем variant.id вместо product id (CART-001 fix)
          const result = await addItem(item.variant.id, item.quantity);

          if (result.success) {
            successCount++;
          } else {
            addFailed = true;
            if (result.serverReason && result.error) {
              explained.push(`${itemName(item)} — ${result.error}`);
            } else {
              unexplained.push(itemName(item));
            }
          }
        } catch {
          unexplained.push(itemName(item));
        }
      }

      // Перечитывание внутри `addItem` отбрасывается, если за отказом идёт следующее
      // добавление, — поэтому ещё раз после цикла
      if (addFailed) void refetchSilently();

      // Формируем сообщения
      const total = order.items.length;
      const refusals = refusalLines(explained, unexplained);

      if (refusals.length === 0) {
        toast.success(
          total === 1
            ? 'Товар добавлен в корзину'
            : `Все ${total} ${getItemsLabel(total)} добавлены в корзину`,
          'Товары добавлены'
        );
      } else if (successCount > 0) {
        toast.toast({
          variant: 'warning',
          title: 'Частично добавлено',
          message: [
            `Добавлено ${successCount} из ${total} ${getItemsLabelGenitive(total)}`,
            ...refusals,
          ].join('\n'),
          duration: REFUSALS_TOAST_DURATION,
        });
      } else {
        toast.toast({
          variant: 'error',
          title: 'Ошибка',
          message: refusals.join('\n'),
          duration: REFUSALS_TOAST_DURATION,
        });
      }
    } catch (err) {
      console.error('Failed to repeat order:', err);
      toast.error('Не удалось добавить товары в корзину', 'Ошибка');
    } finally {
      setIsRepeatLoading(false);
    }
  }, [order, addItem, refetchSilently, toast]);

  /**
   * Экспорт заказа в PDF (AC6: только для B2B пользователей)
   */
  const handleExportPDF = useCallback(async () => {
    if (!order) return;

    setIsExportLoading(true);

    try {
      await generateOrderPdf(order);
      toast.success(
        `Заказ №${formatOrderNumber(order.order_number)} экспортирован в PDF`,
        'Экспорт завершён'
      );
    } catch (err) {
      console.error('Failed to export PDF:', err);
      toast.error('Не удалось экспортировать заказ в PDF', 'Ошибка');
    } finally {
      setIsExportLoading(false);
    }
  }, [order, toast]);

  return (
    <OrderDetail
      order={order}
      showExportPDF={isB2BUser}
      onRepeatOrder={handleRepeatOrder}
      onExportPDF={handleExportPDF}
      isRepeatLoading={isRepeatLoading}
      isExportLoading={isExportLoading}
    />
  );
}
