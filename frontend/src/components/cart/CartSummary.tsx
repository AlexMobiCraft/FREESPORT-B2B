/**
 * CartSummary Component - Блок итогов заказа и кнопка оформления
 *
 * Функции:
 * - Отображение итоговой суммы заказа (totalPrice из cartStore)
 * - Поле ввода промокода (promo_code stub, скидка рассчитывается на backend)
 * - Кнопка "Оформить заказ" с условным рендерингом Link/button; неактивна,
 *   пока у позиции есть `order_problem`, с подсказкой под ней
 * - Sticky позиционирование на desktop
 * - Hydration паттерн с mounted state
 * - Accessibility: aria-live для динамических сумм
 *
 * - Блок условий возврата и поддержки (Story 41.4)
 *
 * @see Story 26.3: Cart Summary & Checkout CTA
 * @see Story 26.4: Promo Code Integration
 * @see Story 41.4: Торговая информация и ссылка на политику при оплате
 */
'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useCartStore } from '@/stores/cartStore';
import { formatPrice } from '@/utils/pricing';
import { cn } from '@/utils/cn';
import { ReturnsAndSupportNotice } from '@/components/common';
import PromoCodeInput from './PromoCodeInput';

/**
 * Компонент итогов корзины с кнопкой оформления заказа
 */
export const CartSummary = () => {
  // Hydration паттерн - предотвращаем mismatch между server/client
  const [mounted, setMounted] = useState(false);
  const { items, totalPrice } = useCartStore();

  useEffect(() => {
    setMounted(true);
  }, []);

  // До монтирования или при пустой корзине - кнопка неактивна
  const isEmpty = !mounted || items.length === 0;
  // Позиция с проблемой (`order_problem` от сервера — те же данные, что у сводки
  // «Позиций с проблемами» на CartPage) не пройдёт оформление: кнопка неактивна,
  // пока клиент её не исправит
  const hasProblems = mounted && items.some(item => item.order_problem);
  const isDisabled = isEmpty || hasProblems;

  return (
    <div
      className="bg-[var(--bg-panel)] rounded-[var(--radius-lg)] p-6
                 shadow-[0_18px_40px_rgba(0,55,166,0.12)] lg:sticky lg:top-24"
      data-testid="cart-summary"
    >
      {/* Заголовок */}
      <h2 className="text-title-m font-semibold text-[var(--color-text-primary)] mb-6">
        Итоги заказа
      </h2>

      {/* Price Breakdown - с aria-live для динамических обновлений */}
      <div className="space-y-3 mb-6" aria-live="polite">
        {/* Сумма товаров */}
        <div className="flex justify-between text-body-m">
          <span className="text-[var(--color-text-secondary)]">Товары на сумму</span>
          <span
            className="text-[var(--color-text-primary)] font-medium"
            data-testid="subtotal-amount"
          >
            {mounted ? formatPrice(totalPrice) : '—'}
          </span>
        </div>
      </div>

      {/* Divider */}
      <div className="border-t border-[var(--color-neutral-300)] my-4" />

      {/* Total - итоговая сумма */}
      <div className="flex justify-between items-center mb-6">
        <span className="text-title-m font-semibold text-[var(--color-text-primary)]">
          Итого к оплате
        </span>
        <span
          className="text-headline-m font-bold text-[var(--color-text-primary)]"
          data-testid="total-amount"
        >
          {mounted ? formatPrice(totalPrice) : '—'}
        </span>
      </div>

      {/* Promo Code (Story 26.4) */}
      <PromoCodeInput />

      {/* Checkout Button - условный рендеринг Link/button */}
      {isDisabled ? (
        <button
          disabled
          aria-describedby={hasProblems ? 'checkout-blocked-hint' : undefined}
          className={cn(
            'w-full h-14 flex items-center justify-center',
            'bg-[var(--color-primary)]',
            'rounded-[var(--radius-md)] text-body-l font-medium text-[var(--color-text-inverse)]',
            'opacity-50 cursor-not-allowed'
          )}
          data-testid="checkout-button"
          aria-disabled="true"
        >
          Перейти к оформлению
        </button>
      ) : (
        <Link
          href="/checkout"
          className={cn(
            'w-full h-14 flex items-center justify-center',
            'bg-[var(--color-primary)]',
            'rounded-[var(--radius-md)] text-body-l font-medium text-[var(--color-text-inverse)]',
            'hover:bg-[var(--color-primary-hover)] transition-colors'
          )}
          data-testid="checkout-button"
        >
          Перейти к оформлению
        </Link>
      )}

      {hasProblems && (
        <p
          id="checkout-blocked-hint"
          role="status"
          className="mt-2 text-body-s text-[var(--color-accent-danger)]"
          data-testid="checkout-blocked-hint"
        >
          Исправьте позиции с проблемами, чтобы оформить заказ
        </p>
      )}

      {/* Условия возврата и канал поддержки (Story 41.4, FR-41-15).
          Отдельного условия не нужно: при пустой корзине CartPage рендерит EmptyCart
          и CartSummary на экран не попадает. Ссылку на политику ПДн здесь не выводим —
          FR-41-20 относится к оформлению заказа, а не к корзине. */}
      <ReturnsAndSupportNotice className="text-body-s text-[var(--color-text-secondary)]" />
    </div>
  );
};

export default CartSummary;
