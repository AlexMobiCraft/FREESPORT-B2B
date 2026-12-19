/**
 * Orders Service - Server-side methods для SSR
 * Story 16.2: SSR для первичной загрузки данных заказов
 *
 * Авторизация — по цепочке кандидатов из cookie браузера (utils/server-auth): Bearer из годного
 * `accessToken`, затем `Cookie: sessionid`, в конце анонимный запрос. Своего чтения cookie здесь нет.
 */

import type { Order, OrderListItem } from '@/types/order';
import type { PaginatedResponse } from '@/types/api';
import { getServerAuthCandidates, type ServerAuthHeaders } from '@/utils/server-auth';

/**
 * Получает базовый URL API для серверных запросов
 */
function getServerApiUrl(): string {
  // INTERNAL_API_URL - серверная переменная для Docker-сети
  // Fallback на публичный URL
  return (
    process.env.INTERNAL_API_URL ||
    process.env.NEXT_PUBLIC_API_URL_INTERNAL ||
    process.env.NEXT_PUBLIC_API_URL ||
    'http://backend:8000'
  );
}

/** Ответ backend не 2xx. В сообщении и полях — только статус, без заголовков запроса. */
export class ServerFetchError extends Error {
  readonly status: number;

  constructor(status: number, statusText: string) {
    super(`HTTP ${status}: ${statusText}`);
    this.name = 'ServerFetchError';
    this.status = status;
  }
}

/** Ответ 401: кандидат авторизации отвергнут (просроченный или отозванный токен, мёртвая сессия). */
function isUnauthorized(error: unknown): boolean {
  return error instanceof ServerFetchError && error.status === 401;
}

/** Один запрос к backend с заголовками одного кандидата авторизации (или без них). */
async function fetchWithAuth<T>(url: string, auth: ServerAuthHeaders): Promise<T> {
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...auth,
    },
    cache: 'no-store', // Отключаем кэширование для персонализированных данных
  });

  if (!response.ok) {
    // Тело не нужно: отменяем, чтобы undici сразу отпустил соединение (до двух 401 на рендер).
    // Отмену не ждём — рендер не должен висеть на ней (поток MSW в тестах её не завершает), а
    // сбой отмены итог не меняет
    try {
      response.body?.cancel().catch(() => undefined);
    } catch {
      // Тело уже захвачено — отменять нечего
    }
    throw new ServerFetchError(response.status, response.statusText);
  }

  return response.json();
}

/**
 * Серверный fetch по цепочке кандидатов авторизации.
 *
 * Каждый запрос несёт ровно одного кандидата: Bearer и `sessionid` вместе не шлём — DRF первым
 * проверяет JWT и на просроченный или отозванный токен отвечает 401, не глядя на живую сессию.
 * 401 переводит к следующему кандидату, после всех — анонимный запрос. Если и он получил 401,
 * вызывающему уходит `ServerFetchError` со статусом 401: все способы авторизации отвергнуты.
 * Любая другая ошибка (404, 5xx, сеть) уходит вызывающему сразу.
 */
async function serverFetch<T>(endpoint: string): Promise<T> {
  const { candidates } = await getServerAuthCandidates();
  const url = `${getServerApiUrl()}/api/v1${endpoint}`;

  for (const auth of candidates) {
    try {
      return await fetchWithAuth<T>(url, auth);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
    }
  }

  return fetchWithAuth<T>(url, {});
}

/**
 * Итог серверной загрузки заказа.
 * - `order` — заказ, если он получен;
 * - `unauthorized` — все кандидаты авторизации и анонимный запрос получили 401: сервер не узнал
 *   клиента, но браузер, возможно, восстановит сессию сам;
 * - `order: null` без `unauthorized` — 404 (заказ не найден или чужой), сбой backend или сети.
 */
export type OrderByIdServerResult =
  | { order: Order; unauthorized: false }
  | { order: null; unauthorized: boolean };

/**
 * Получить заказ по ID (Server-side)
 * Используется в Server Components для SSR
 */
export async function getOrderByIdServer(orderId: string): Promise<OrderByIdServerResult> {
  try {
    const order = await serverFetch<Order>(`/orders/${orderId}/`);
    return { order, unauthorized: false };
  } catch (error) {
    if (isUnauthorized(error)) {
      return { order: null, unauthorized: true };
    }
    console.error('Server fetch order error:', error);
    return { order: null, unauthorized: false };
  }
}

/**
 * Получить список заказов (Server-side)
 * Используется в Server Components для SSR
 */
export async function getOrdersServer(params?: {
  page?: number;
  page_size?: number;
  status?: string;
}): Promise<PaginatedResponse<OrderListItem> | null> {
  try {
    const searchParams = new URLSearchParams();
    if (params?.page) searchParams.set('page', String(params.page));
    if (params?.page_size) searchParams.set('page_size', String(params.page_size));
    if (params?.status) searchParams.set('status', params.status);

    const query = searchParams.toString();
    const endpoint = `/orders/${query ? `?${query}` : ''}`;

    return await serverFetch<PaginatedResponse<OrderListItem>>(endpoint);
  } catch (error) {
    console.error('Server fetch orders error:', error);
    return null;
  }
}
