/**
 * Ожидание заказа, который сервер не смог загрузить без сессии браузера.
 *
 * Серверный рендер получил 401 на всех способах авторизации (просроченный `accessToken`, нет
 * `sessionid`), а у браузера есть cookie `refreshToken`: сессию восстановит AuthProvider. Здесь
 * заказ загружается на клиенте через `ordersService.getById` — запрос ждёт восстановления сессии
 * (`waitForAuthReady`) и проходит штатный refresh-flow `api-client`.
 *
 * Итоги:
 * - заказ получен — `OrderDetailClient`;
 * - сохранённой сессии у браузера нет (при монтировании или после неудачной загрузки: refresh
 *   отвергнут, клиент разлогинен) — один `router.refresh()`: middleware уводит на `/login` и
 *   запоминает точку возврата, после входа клиент вернётся на этот заказ;
 * - 404, прочая ошибка или потолок 15 с при сохранённой сессии — «Заказ не найден» (`notFound()`).
 */

'use client';

import { useEffect, useRef, useState } from 'react';
import { notFound, useRouter } from 'next/navigation';
import { Spinner } from '@/components/ui';
import ordersService from '@/services/ordersService';
import { hasStoredSession } from '@/utils/storedSession';
import { describeRequestError } from '@/utils/requestErrorSummary';
import type { Order } from '@/types/order';
import { OrderDetailClient } from './OrderDetailClient';

/**
 * Потолок ожидания заказа при сохранённой сессии. Восстановление может идти дольше (до трёх
 * попыток по 30 с); после потолка — «Заказ не найден», но поздний ответ для того же заказа,
 * пока компонент смонтирован, всё равно применяется.
 */
export const ORDER_PENDING_TIMEOUT_MS = 15_000;

/** Спиннер загрузки заказа: тот же, что fallback у Suspense на странице заказа. */
export function OrderDetailLoading() {
  return (
    <div className="flex items-center justify-center py-16">
      <Spinner size="large" />
    </div>
  );
}

/** Состояние загрузки, привязанное к заказу: смена `orderId` сама сбрасывает его. */
type PendingState =
  | { orderId: string; status: 'loading' }
  | { orderId: string; status: 'loaded'; order: Order }
  | { orderId: string; status: 'not-found' };

export interface OrderDetailPendingProps {
  /** ID заказа из адреса страницы */
  orderId: string;
}

export function OrderDetailPending({ orderId }: OrderDetailPendingProps) {
  const router = useRouter();
  // Роутер через ref: эффект загрузки зависит только от заказа
  const routerRef = useRef(router);
  routerRef.current = router;

  const [state, setState] = useState<PendingState>({ orderId, status: 'loading' });
  // router.refresh() — не больше одного раза за монтирование, в том числе при смене заказа
  const refreshedRef = useRef(false);

  useEffect(() => {
    // Флаг отмены: ответ для другого заказа или после размонтирования не применяется
    let active = true;

    /** Выход без сессии: middleware уводит на /login с точкой возврата. */
    const refreshOnce = () => {
      if (refreshedRef.current) return;
      refreshedRef.current = true;
      routerRef.current.refresh();
    };

    /** «Заказ не найден», если заказ для этого id ещё не получен. */
    const showNotFound = () => {
      if (!active) return;
      setState(prev =>
        prev.orderId === orderId && prev.status === 'loaded'
          ? prev
          : { orderId, status: 'not-found' }
      );
    };

    // Сессии у браузера уже нет (разлогин в другой вкладке): ждать нечего
    if (!hasStoredSession()) {
      console.warn(`Заказ ${orderId} не запрошен: сохранённой сессии нет, переход ко входу`);
      refreshOnce();
      return () => {
        active = false;
      };
    }

    const timer = setTimeout(() => {
      console.warn(
        `Заказ ${orderId} не получен за ${ORDER_PENDING_TIMEOUT_MS / 1000} с: показано «Заказ не найден»`
      );
      showNotFound();
    }, ORDER_PENDING_TIMEOUT_MS);

    ordersService
      .getById(orderId)
      .then(order => {
        // Поздний ответ (после потолка) для того же заказа тоже применяется
        if (active) setState({ orderId, status: 'loaded', order });
      })
      .catch(error => {
        if (!active) return;
        // Сводка, а не сама ошибка Axios: в её config.headers — Bearer покупателя
        console.warn(`Заказ ${orderId} не получен:`, describeRequestError(error));
        // Refresh-токен отвергнут: api-client уже разлогинил клиента и удалил cookie
        if (!hasStoredSession()) {
          refreshOnce();
          return;
        }
        showNotFound();
      })
      .finally(() => clearTimeout(timer));

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [orderId]);

  // Состояние другого заказа — от прошлого orderId: для нового заказа загрузка начинается заново
  const current: PendingState = state.orderId === orderId ? state : { orderId, status: 'loading' };

  if (current.status === 'loaded') {
    return <OrderDetailClient order={current.order} />;
  }

  // notFound() — только здесь, в рендере: из эффекта, промиса или catch исключение не дошло бы
  // до boundary
  if (current.status === 'not-found') {
    notFound();
  }

  return <OrderDetailLoading />;
}
