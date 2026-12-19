'use client';

import Link from 'next/link';

import { ReturnsAndSupportNotice } from '@/components/common';
import { InfoPanel } from '@/components/ui';
import { OrderOutcomeUnknownHint } from './OrderOutcomeUnknownHint';

const CTA_CLASS =
  'h-12 px-8 inline-flex items-center justify-center bg-primary hover:bg-primary-hover text-text-inverse font-medium rounded-[var(--radius-sm)] transition-colors disabled:cursor-not-allowed disabled:opacity-60';

const SECONDARY_CLASS =
  'h-12 px-8 inline-flex items-center justify-center border border-gray-300 text-gray-900 font-medium rounded-[var(--radius-sm)] hover:bg-gray-50 transition-colors';

export interface CheckoutOrderRetryProps {
  /** Повтор отправки с тем же ключом идемпотентности */
  onRetry: () => void;
  isSubmitting: boolean;
  /** Ошибка последнего повтора */
  error: string | null;
  /** Исход последнего повтора тоже неизвестен — к ошибке добавляется ссылка на «Заказы» */
  outcomeUnknown: boolean;
}

/**
 * Чекаут опустел после отправки с неизвестным исходом (5xx или нет ответа): заказ мог
 * быть создан, поэтому вместо «Корзина пуста» — предложение повторить оформление.
 * Повтор идёт с тем же ключом идемпотентности: созданный заказ найдётся, второго не будет.
 */
export function CheckoutOrderRetry({
  onRetry,
  isSubmitting,
  error,
  outcomeUnknown,
}: CheckoutOrderRetryProps) {
  return (
    <div className="rounded-lg bg-white p-6 shadow-sm" data-testid="checkout-retry-order">
      <div className="flex flex-col items-center py-4 text-center">
        <h2 className="mb-2 text-lg font-semibold text-gray-900">Возможно, заказ уже оформлен</h2>
        <p className="mb-6 max-w-xl text-sm text-gray-600">
          Сервер не подтвердил прошлую попытку оформления, а корзина теперь пуста. Проверьте раздел
          «Заказы» или повторите оформление — если заказ уже создан, второй не появится.
        </p>

        {error && (
          <InfoPanel
            variant="error"
            title="Ошибка оформления заказа"
            message={
              outcomeUnknown ? (
                <>
                  {error}
                  <OrderOutcomeUnknownHint />
                </>
              ) : (
                error
              )
            }
            className="mb-6 w-full max-w-xl text-left"
          />
        )}

        <div className="flex flex-col gap-3 sm:flex-row">
          <button
            type="button"
            onClick={onRetry}
            disabled={isSubmitting}
            className={CTA_CLASS}
            data-testid="checkout-retry-order-button"
          >
            {isSubmitting ? 'Оформляем…' : 'Повторить оформление'}
          </button>
          <Link href="/profile/orders" className={SECONDARY_CLASS}>
            Перейти в «Заказы»
          </Link>
        </div>
      </div>
      <ReturnsAndSupportNotice className="mt-6 text-center text-xs text-gray-500" />
    </div>
  );
}
