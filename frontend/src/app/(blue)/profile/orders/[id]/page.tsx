/**
 * Order Detail Page - SSR Version
 * Страница детального просмотра заказа с SSR для первичной загрузки
 * Story 16.2 - AC: 2, 4, 5, 6
 *
 * Гибридный подход:
 * - Server Component загружает данные заказа (SSR) по цепочке «Bearer → sessionid → аноним»
 * - OrderDetailClient обрабатывает интерактивность (CSR)
 * - OrderDetailPending догружает заказ на клиенте, если сервер не узнал клиента, а у браузера
 *   есть refresh-токен
 */

import { notFound } from 'next/navigation';
import { Suspense } from 'react';
import {
  OrderDetailClient,
  OrderDetailLoading,
  OrderDetailPending,
} from '@/components/business/OrderDetail';
import { getOrderByIdServer } from '@/services/ordersService.server';
import { getServerAuthCandidates } from '@/utils/server-auth';

interface OrderDetailPageProps {
  params: Promise<{ id: string }>;
}

/**
 * Server Component - загружает данные заказа на сервере
 */
async function OrderDetailContent({ orderId }: { orderId: string }) {
  const { order, unauthorized } = await getOrderByIdServer(orderId);

  if (order) {
    return <OrderDetailClient order={order} />;
  }

  // Все способы авторизации получили 401 (accessToken просрочен, сессии Django нет), а у браузера
  // есть refresh-токен: клиент восстановит сессию и загрузит заказ сам. «Заказ не найден» на
  // своём заказе здесь был бы ложным
  if (unauthorized) {
    const { hasRefreshCookie } = await getServerAuthCandidates();
    if (hasRefreshCookie) {
      return <OrderDetailPending orderId={orderId} />;
    }
  }

  // 404 (заказ не найден или чужой), сбой backend, 401 без refresh-токена
  notFound();
}

/**
 * SSR страница детального просмотра заказа
 * Данные загружаются на сервере для быстрого первичного рендера
 */
export default async function OrderDetailPage({ params }: OrderDetailPageProps) {
  const { id } = await params;

  return (
    <Suspense fallback={<OrderDetailLoading />}>
      <OrderDetailContent orderId={id} />
    </Suspense>
  );
}

/**
 * Metadata для SEO (опционально)
 */
export async function generateMetadata({ params }: OrderDetailPageProps) {
  const { id } = await params;

  return {
    title: `Заказ #${id} | OPTISPORT`,
    description: 'Детальная информация о заказе',
  };
}
