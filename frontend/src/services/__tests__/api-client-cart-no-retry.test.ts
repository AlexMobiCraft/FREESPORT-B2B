/**
 * Запросы, меняющие корзину, при сбое не повторяются (spec-cart-requests-no-retry).
 * Остальные запросы, в том числе `GET /cart/`, повторяются как раньше.
 *
 * Паузы повторов (1, 2, 4 с) не ждём: они записываются в `pauses` и срабатывают сразу.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delay, http, HttpResponse } from 'msw';
import { server } from '@/__mocks__/api/server';
import apiClient from '../api-client';
import cartService from '@/services/cartService';
import { useAuthStore } from '@/stores/authStore';

const RETRY_PAUSES = [1000, 2000, 4000];

describe('apiClient: повторы и корзина', () => {
  let pauses: number[] = [];
  let timerSpy: { mockRestore: () => void };
  /** «МЕТОД путь» каждого запроса, дошедшего до сервера */
  let requests: string[] = [];

  const respondWith = (status: number) =>
    server.use(
      http.all('*/api/v1/*', ({ request }) => {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return HttpResponse.json({ detail: 'Сбой' }, { status });
      })
    );

  beforeEach(() => {
    pauses = [];
    requests = [];
    const realSetTimeout = globalThis.setTimeout;
    timerSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: () => void,
      ms?: number
    ) => {
      if (ms !== undefined && RETRY_PAUSES.includes(ms)) {
        pauses.push(ms);
        return realSetTimeout(handler, 0);
      }
      return realSetTimeout(handler, ms);
    }) as typeof setTimeout);
  });

  afterEach(() => {
    timerSpy.mockRestore();
    useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  });

  describe.each([500, 503])('изменение корзины, ответ %i', status => {
    it.each([
      ['добавление', () => cartService.add(101, 1), 'POST /api/v1/cart/items/'],
      ['изменение', () => cartService.update(7, 2), 'PATCH /api/v1/cart/items/7/'],
      ['удаление', () => cartService.remove(7), 'DELETE /api/v1/cart/items/7/'],
      ['очистка', () => cartService.clear(), 'DELETE /api/v1/cart/clear/'],
      ['промокод', () => cartService.applyPromo('SALE'), 'POST /api/v1/cart/apply-promo/'],
    ])('%s: один запрос, ошибка без паузы повторов', async (_name, send, sent) => {
      respondWith(status);

      await expect(send()).rejects.toMatchObject({ response: { status } });

      expect(requests).toEqual([sent]);
      expect(pauses).toEqual([]);
    });
  });

  it('обрыв сети при добавлении: один запрос', async () => {
    server.use(
      http.all('*/api/v1/*', ({ request }) => {
        requests.push(`${request.method} ${new URL(request.url).pathname}`);
        return HttpResponse.error();
      })
    );

    await expect(cartService.add(101, 1)).rejects.toMatchObject({ code: 'ERR_NETWORK' });

    expect(requests).toEqual(['POST /api/v1/cart/items/']);
    expect(pauses).toEqual([]);
  });

  it.each([
    ['POST /orders/', () => apiClient.post('/orders/', {}), 'POST /api/v1/orders/'],
    ['GET /cart/', () => cartService.get(), 'GET /api/v1/cart/'],
  ])('%s: повторы как раньше', async (_name, send, sent) => {
    respondWith(503);

    await expect(send()).rejects.toMatchObject({ response: { status: 503 } });

    expect(requests).toEqual(Array(5).fill(sent));
    expect(pauses).toEqual(RETRY_PAUSES);
  });

  it('401 и продление токена: оба запроса отправлены повторно, 500 после этого не повторяется', async () => {
    const sentWith: Array<string | null> = [];
    const refreshCalls = vi.fn();
    server.use(
      http.post('*/cart/items/', ({ request }) => {
        const authorization = request.headers.get('Authorization');
        sentWith.push(authorization);
        return authorization === 'Bearer new-access'
          ? HttpResponse.json({ detail: 'Сбой' }, { status: 500 })
          : HttpResponse.json({ detail: 'Token expired' }, { status: 401 });
      }),
      http.post('*/auth/refresh/', async () => {
        refreshCalls();
        // Пока токен продлевается, 401 второго запроса ставит его в очередь ожидания:
        // ответ придерживается, пока оба запроса не дошли до сервера и не получили 401
        await vi.waitFor(() => expect(sentWith).toHaveLength(2));
        await delay(50);
        return HttpResponse.json({ access: 'new-access', refresh: 'new-refresh' });
      })
    );
    useAuthStore.getState().setTokens('old-access', 'old-refresh');

    const results = await Promise.allSettled([cartService.add(101, 1), cartService.add(102, 1)]);

    expect(results).toMatchObject([
      { status: 'rejected', reason: { response: { status: 500 } } },
      { status: 'rejected', reason: { response: { status: 500 } } },
    ]);
    // Одно продление на два запроса — значит, второй ждал в очереди
    expect(refreshCalls).toHaveBeenCalledTimes(1);
    expect(sentWith).toEqual([
      'Bearer old-access',
      'Bearer old-access',
      'Bearer new-access',
      'Bearer new-access',
    ]);
    expect(pauses).toEqual([]);
  });
});
