'use client';

/**
 * CartItemCard - компонент карточки товара в корзине
 *
 * Отображает информацию о товаре с возможностью изменения количества и удаления.
 * Поддерживает Optimistic Updates через cartStore.
 * Позицию, из-за которой заказ нельзя оформить (`order_problem` от сервера), выделяет
 * цветом ошибки с подписью и действиями (spec-cart-problem-items-highlight).
 *
 * @see Story 26.2: Cart Item Card Component
 */

import { useState } from 'react';
import Image from 'next/image';
import { AlertCircle, Package, Trash2 } from 'lucide-react';
import { useToast } from '@/components/ui/Toast';
import type { CartEditResult } from '@/stores/cartStore';
import type { CartItem, CartItemOrderProblem } from '@/types/cart';
import { formatPrice } from '@/utils/pricing';
import { QuantitySelector } from './QuantitySelector';

/** Текст уведомления об отказе: причина от сервера (ответ 400), иначе фиксированный текст */
const failureText = (result: CartEditResult, fallback: string) =>
  result.serverReason && result.error ? result.error : fallback;

/** Как показать проблему позиции: подпись, исправление количеством и доступность счётчика */
interface OrderProblemView {
  label: string;
  /** «Уменьшить до A» / «Увеличить до M»; `null` — помогает только удаление */
  fix: { quantity: number; label: string } | null;
  /** Изменение количества не поможет — счётчик и ввод выключены */
  counterDisabled: boolean;
}

/**
 * Подпись и действия по проблеме от сервера. Правила и приоритет проблем считает только
 * сервер (`apps/cart/item_problems.py`), здесь — лишь их вид
 */
export function describeOrderProblem(problem: CartItemOrderProblem): OrderProblemView {
  if (problem.problem === 'unavailable') {
    return { label: 'Товар больше недоступен', fix: null, counterDisabled: true };
  }
  if (problem.problem === 'insufficient_stock') {
    const available = problem.available ?? 0;
    if (available <= 0) {
      return { label: 'Нет в наличии', fix: null, counterDisabled: true };
    }
    if (problem.min_quantity != null) {
      return {
        label: `Доступно: ${available} шт. при минимуме ${problem.min_quantity} шт. — заказать нельзя`,
        fix: null,
        counterDisabled: true,
      };
    }
    return {
      label: `Доступно: ${available}`,
      fix: { quantity: available, label: `Уменьшить до ${available}` },
      counterDisabled: false,
    };
  }
  const minQuantity = problem.min_quantity;
  return {
    label: `Минимум: ${minQuantity ?? ''} шт.`,
    fix:
      minQuantity != null ? { quantity: minQuantity, label: `Увеличить до ${minQuantity}` } : null,
    counterDisabled: false,
  };
}

/**
 * Props для CartItemCard
 */
interface CartItemCardProps {
  /** Элемент корзины с данными о товаре */
  item: CartItem;
  /** Callback при изменении количества */
  onQuantityChange?: (id: number, quantity: number) => Promise<CartEditResult>;
  /** Callback при удалении товара */
  onRemove?: (id: number) => Promise<CartEditResult>;
}

/**
 * Компонент карточки товара в корзине
 *
 * Функции:
 * - Отображение изображения товара (ширина 64px, от `sm` — 88px; высота по пропорциям)
 *   с квадратным fallback placeholder
 * - Отображение названия, артикула (SKU), цвета, размера
 * - Отображение цены за единицу и суммы по позиции
 * - Кнопки +/- для изменения количества с debounce, без верхней границы
 *   (превышение остатка отклоняет сервер)
 * - Кнопка удаления товара; уведомление — только об ошибке
 * - Optimistic Updates при изменении quantity
 * - Пока идёт запрос по позиции, её счётчик и действия заблокированы
 * - Проблемная позиция: рамка цвета ошибки, подпись и действия под счётчиком;
 *   карточка принимает фокус (`tabIndex={-1}`) для перехода из сводки на странице
 *
 * Раскладка — одна grid-разметка на все экраны. Уже `sm` кнопка удаления стоит в правом
 * верхнем углу напротив названия, артикул идёт под ней до правого края, а счётчик с суммой
 * занимают всю ширину карточки. От `sm` картинка и кнопка — боковые колонки на всю высоту.
 */
export function CartItemCard({ item, onQuantityChange, onRemove }: CartItemCardProps) {
  const { error: toastError } = useToast();
  // Запрос по этой позиции в полёте: счётчик и действия заблокированы
  const [isPending, setIsPending] = useState(false);

  const problem = item.order_problem ? describeOrderProblem(item.order_problem) : null;
  const fix = problem?.fix ?? null;

  /**
   * Обработчик изменения количества товара
   * Вызывает onQuantityChange с Optimistic Update
   */
  const handleQuantityChange = async (newQuantity: number) => {
    if (!onQuantityChange) return;

    setIsPending(true);
    try {
      const result = await onQuantityChange(item.id, newQuantity);
      if (!result.success) {
        toastError(failureText(result, 'Не удалось обновить количество'));
      }
    } finally {
      setIsPending(false);
    }
  };

  /**
   * Обработчик удаления товара из корзины
   * Уведомление — только при ошибке
   */
  const handleRemove = async () => {
    if (!onRemove) return;

    setIsPending(true);
    try {
      const result = await onRemove(item.id);
      if (!result.success) {
        toastError(failureText(result, 'Не удалось удалить товар'));
      }
    } finally {
      setIsPending(false);
    }
  };

  // Парсинг цен из string (Decimal from backend) в number
  const unitPrice = parseFloat(item.unit_price);
  const totalPrice = parseFloat(item.total_price);

  return (
    <div
      className={`grid grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-[auto_1fr_auto] gap-x-3 gap-y-0 p-4 sm:gap-x-4 sm:p-6 bg-[var(--bg-panel)] rounded-[var(--radius-md)] shadow-[var(--shadow-default)]${
        problem
          ? ' ring-2 ring-[var(--color-accent-danger)] scroll-mt-[76px] focus:outline-none focus-visible:ring-4'
          : ''
      }`}
      data-testid="cart-item-card"
      data-order-problem={item.order_problem?.problem}
      tabIndex={problem ? -1 : undefined}
    >
      {/* Ячейки заданы через *-start / *-end: `sm:col-span-*` и `sm:row-span-*` — сокращения
          grid-column / grid-row и сбросили бы базовое начало */}

      {/* Изображение товара */}
      <div className="col-start-1 row-start-1 row-end-3 sm:row-end-4">
        {item.product.image ? (
          <Image
            src={item.product.image}
            alt={item.product.name}
            width={88}
            height={88}
            className="w-16 h-auto sm:w-[88px] rounded-[var(--radius)] object-cover"
            data-testid="cart-item-image"
            onError={e => {
              // Fallback при ошибке загрузки изображения
              const target = e.currentTarget as HTMLImageElement;
              target.style.display = 'none';
              const parent = target.parentElement;
              if (parent) {
                const placeholder = document.createElement('div');
                placeholder.className =
                  'w-16 h-16 sm:w-[88px] sm:h-[88px] rounded-[var(--radius)] bg-[var(--color-neutral-300)] flex items-center justify-center';
                placeholder.innerHTML =
                  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-[var(--color-text-secondary)]"><path d="m7.5 4.27 9 5.15"/><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>';
                parent.appendChild(placeholder);
              }
            }}
          />
        ) : (
          // Image placeholder при отсутствии изображения
          <div
            className="w-16 h-16 sm:w-[88px] sm:h-[88px] rounded-[var(--radius)] bg-[var(--color-neutral-300)] flex items-center justify-center"
            data-testid="cart-item-image-placeholder"
          >
            <Package size={32} className="text-[var(--color-text-secondary)]" />
          </div>
        )}
      </div>

      {/* Название товара. Кастомные text-body-* здесь не годятся: у них нет вариантов `sm:` */}
      <h3
        className="col-start-2 row-start-1 min-w-0 break-words hyphens-auto sm:hyphens-manual text-[16px] leading-6 sm:text-[18px] sm:leading-7 font-medium text-[var(--color-text-primary)]"
        data-testid="cart-item-name"
      >
        {item.product.name}
      </h3>

      {/* Артикул товара, цвет, размер. self-start: не растягивать по высоте рядом с высоким фото */}
      <p
        className="col-start-2 col-end-4 sm:col-end-3 row-start-2 self-start min-w-0 break-words text-body-s text-[var(--color-text-secondary)]"
        data-testid="cart-item-sku"
      >
        Арт: {item.variant.sku || '—'}
        {item.variant.color_name && ` | Цвет: ${item.variant.color_name}`}
        {item.variant.size_value && ` | Размер: ${item.variant.size_value}`}
      </p>

      {/* Quantity + Price Row: не помещаются в строку — сумма переносится под счётчик */}
      <div className="col-start-1 col-end-4 sm:col-start-2 sm:col-end-3 row-start-3 min-w-0 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mt-3 sm:mt-4">
        <QuantitySelector
          value={item.quantity}
          min={1}
          max={null}
          onChange={handleQuantityChange}
          isLoading={isPending}
          disabled={problem?.counterDisabled ?? false}
        />

        {/* Price Display */}
        <div className="ml-auto text-right">
          <p
            className="text-body-s text-[var(--color-text-secondary)]"
            data-testid="cart-item-unit-price"
          >
            {formatPrice(unitPrice)} × {item.quantity}
          </p>
          <p
            className="text-title-m font-bold text-[var(--color-text-primary)]"
            data-testid="cart-item-total-price"
          >
            {formatPrice(totalPrice)}
          </p>
        </div>
      </div>

      {/* Проблема позиции: под счётчиком, в той же колонке; отдельная строка сетки,
          поэтому у карточки без проблем раскладка прежняя */}
      {problem && (
        <div
          className="col-start-1 col-end-4 sm:col-start-2 sm:col-end-3 row-start-4 min-w-0 mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-[var(--radius-sm)] bg-[var(--color-accent-danger-bg)] px-3 py-1"
          data-testid="cart-item-problem"
        >
          <p
            className="min-w-0 break-words py-2 text-body-s font-medium text-[var(--color-accent-danger)]"
            data-testid="cart-item-problem-text"
          >
            <AlertCircle size={16} className="mr-1 inline-block align-[-3px]" aria-hidden="true" />
            {problem.label}
          </p>
          <div className="flex flex-wrap gap-x-4">
            {fix && (
              <button
                type="button"
                onClick={() => handleQuantityChange(fix.quantity)}
                disabled={isPending}
                className="min-h-11 text-body-s font-semibold text-[var(--color-text-primary)] underline hover:no-underline disabled:opacity-50 disabled:cursor-not-allowed"
                data-testid="cart-item-problem-fix"
              >
                {fix.label}
              </button>
            )}
            <button
              type="button"
              onClick={handleRemove}
              disabled={isPending}
              className="min-h-11 text-body-s font-semibold text-[var(--color-text-primary)] underline hover:no-underline disabled:opacity-50 disabled:cursor-not-allowed"
              data-testid="cart-item-problem-remove"
            >
              Удалить
            </button>
          </div>
        </div>
      )}

      {/* Delete Button: в DOM после счётчика — порядок фокуса не зависит от раскладки.
          Уже `sm` — 44×44 с выносом в поле карточки только вверх и вправо */}
      <button
        onClick={handleRemove}
        disabled={isPending}
        className="col-start-3 row-start-1 sm:row-end-4 self-start sm:self-stretch flex items-center justify-center w-11 h-11 -mt-2.5 -mr-2.5 sm:w-auto sm:h-auto sm:mt-0 sm:mr-0 sm:p-2 text-[var(--color-text-secondary)] hover:text-[var(--color-accent-danger)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        aria-label="Удалить товар"
        data-testid="remove-item-button"
      >
        <Trash2 size={20} />
      </button>
    </div>
  );
}
