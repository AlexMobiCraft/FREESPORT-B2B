/**
 * Ветка 401 apiClient на сервере.
 * @vitest-environment node
 *
 * SSR страницы товара шлёт Bearer из cookie `accessToken`, и backend может ответить 401
 * (токен в blacklist). На сервере refresh-flow запускать нельзя: refresh-токена в памяти
 * процесса нет, а глобального `localStorage` в Node (`node:22-alpine`) нет вовсе. Раньше
 * ветка ставила `isRefreshing = true` и падала на `localStorage` вне `try`: флаг оставался
 * взведённым до перезапуска процесса, и каждый следующий серверный 401 вставал в очередь
 * и висел — вместе с SSR страницы.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '@/__mocks__/api/server';

const API_BASE_URL = 'http://localhost:8001/api/v1';

/** Промис или его исход, или 'timeout', если он не завершился за `ms`. */
async function settleWithin<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), ms);
  });
  try {
    return await Promise.race([
      promise.then(
        () => 'resolved' as const,
        (error: unknown) => error
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('apiClient: 401 на сервере', () => {
  const refreshCalls = vi.fn();

  beforeEach(() => {
    // Как в node:22-alpine: глобального localStorage нет
    vi.stubGlobal('localStorage', undefined);
    refreshCalls.mockReset();
    server.use(
      http.get(`${API_BASE_URL}/products/:slug/`, () =>
        HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 })
      ),
      http.post(`${API_BASE_URL}/auth/refresh/`, () => {
        refreshCalls();
        return HttpResponse.json({ access: 'new-access' });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('отдаёт 401 вызывающему, второй 401 подряд не висит, refresh не вызывается', async () => {
    vi.resetModules();
    const { default: apiClient } = await import('../api-client');
    const request = () =>
      apiClient.get('/products/some-product/', { headers: { Authorization: 'Bearer revoked' } });

    const first = await settleWithin(request(), 2000);
    expect(first).toMatchObject({ response: { status: 401 } });

    const second = await settleWithin(request(), 2000);
    expect(second).not.toBe('timeout');
    expect(second).toMatchObject({ response: { status: 401 } });

    expect(refreshCalls).not.toHaveBeenCalled();
  });
});
