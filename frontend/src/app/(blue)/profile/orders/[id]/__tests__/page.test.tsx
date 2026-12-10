/**
 * SSR-страница заказа: что рендерится по итогу серверной загрузки.
 *
 * Тест вызывает настоящую страницу, настоящие `ordersService.server` и `server-auth`; ответ MSW
 * зависит от заголовков Authorization и Cookie. Клиентские компоненты заменены метками: важно,
 * какой из них выбрал сервер и с какими пропсами.
 *
 * @vitest-environment node
 */

import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { server } from '@/__mocks__/api/server';

vi.mock('next/headers', () => ({
  cookies: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

vi.mock('@/components/business/OrderDetail', () => ({
  OrderDetailClient: () => null,
  OrderDetailPending: () => null,
  OrderDetailLoading: () => null,
}));

import OrderDetailPage from '../page';
import {
  OrderDetailClient,
  OrderDetailLoading,
  OrderDetailPending,
} from '@/components/business/OrderDetail';

const API_BASE_URL = 'http://localhost:8001/api/v1';
const SESSION_ID = 'live-session';

const b64url = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
const jwt = (exp: number) =>
  `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp, user_id: 4630 }))}.c2ln`;
const EXPIRED_TOKEN = jwt(Math.floor(Date.now() / 1000) - 60);
const LIVE_REFRESH = jwt(Math.floor(Date.now() / 1000) + 7 * 24 * 3600);

const ORDER = { id: 42, order_number: 'FS-42', items: [] };

/** Заказ 42 отдаётся живой сессии, 404 — несуществующему; остальным — 401. */
function serveOrders() {
  server.use(
    http.get(`${API_BASE_URL}/orders/:id/`, ({ request, params }) => {
      if (params.id === 'missing') return HttpResponse.json({}, { status: 404 });
      if (request.headers.get('cookie') === `sessionid=${SESSION_ID}`) {
        return HttpResponse.json(ORDER);
      }
      return HttpResponse.json({ detail: 'unauthorized' }, { status: 401 });
    })
  );
}

function openCookies(values: Record<string, string>) {
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) => (name in values ? { name, value: values[name] } : undefined),
  } as unknown as Awaited<ReturnType<typeof cookies>>);
}

/** Что страница рендерит внутри Suspense: серверный компонент содержимого вызывается сам. */
async function renderContent(id: string): Promise<ReactElement> {
  const page = await OrderDetailPage({ params: Promise.resolve({ id }) });
  const { fallback, children } = page.props as { fallback: ReactNode; children: ReactElement };
  // Fallback Suspense — тот же спиннер, что у OrderDetailPending в ожидании
  expect(isValidElement(fallback) && fallback.type).toBe(OrderDetailLoading);
  const content = children.type as (props: unknown) => Promise<ReactElement>;
  return content(children.props);
}

describe('Order Detail Page — итог серверной загрузки', () => {
  beforeEach(() => {
    serveOrders();
    vi.mocked(notFound).mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('JWT просрочен, сессия жива — заказ по sessionid', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, sessionid: SESSION_ID, refreshToken: LIVE_REFRESH });

    const element = await renderContent('42');

    expect(element.type).toBe(OrderDetailClient);
    expect(element.props).toEqual({ order: ORDER });
    expect(notFound).not.toHaveBeenCalled();
  });

  it('все 401 и refreshToken — OrderDetailPending с orderId, не notFound()', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, refreshToken: LIVE_REFRESH });

    const element = await renderContent('42');

    expect(element.type).toBe(OrderDetailPending);
    expect(element.props).toEqual({ orderId: '42' });
    expect(notFound).not.toHaveBeenCalled();
  });

  it('все 401 без cookie refreshToken — notFound()', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN });

    await expect(renderContent('42')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it('все 401 и мусорный refreshToken — notFound()', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, refreshToken: 'undefined' });

    await expect(renderContent('42')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it('404 — notFound(), даже при refreshToken', async () => {
    openCookies({ sessionid: SESSION_ID, refreshToken: LIVE_REFRESH });

    await expect(renderContent('missing')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledTimes(1);
  });

  it('сбой backend — notFound(), даже при refreshToken', async () => {
    server.use(
      http.get(`${API_BASE_URL}/orders/:id/`, () => HttpResponse.json({}, { status: 500 }))
    );
    openCookies({ sessionid: SESSION_ID, refreshToken: LIVE_REFRESH });

    await expect(renderContent('42')).rejects.toThrow('NEXT_NOT_FOUND');
    expect(notFound).toHaveBeenCalledTimes(1);
  });
});
