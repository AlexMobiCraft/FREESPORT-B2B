import Link from 'next/link';

import { cn } from '@/utils/cn';

export interface OrderOutcomeUnknownHintProps {
  className?: string;
}

/**
 * Приписка к ошибке оформления, когда исход неизвестен (5xx или ответа нет):
 * заказ мог быть создан. Ссылка — клиентский переход Next: черновик формы
 * чекаута переживает только его.
 */
export function OrderOutcomeUnknownHint({ className }: OrderOutcomeUnknownHintProps) {
  return (
    <p className={cn('mt-2', className)} data-testid="order-outcome-unknown-hint">
      Возможно, заказ уже оформлен — проверьте раздел{' '}
      <Link href="/profile/orders" className="font-medium underline hover:no-underline">
        «Заказы»
      </Link>
    </p>
  );
}
