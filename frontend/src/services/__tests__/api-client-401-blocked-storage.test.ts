/**
 * Ветка 401 apiClient в браузере при недоступном localStorage.
 *
 * Сессия по одному accessToken хранилища не требует и начинается и при заблокированном
 * localStorage. Раньше 401 в такой сессии ставил `isRefreshing = true`, а `getRefreshToken`
 * бросал до сброса флага: все следующие 401 вставали в очередь и висели. Выход при этом тоже
 * обрывался на `localStorage.getItem` — cookie и стор оставались прежними.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '@/__mocks__/api/server';
import apiClient from '../api-client';
import { useAuthStore } from '@/stores/authStore';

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

function clearAuthCookies() {
  document.cookie = 'accessToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
}

describe('apiClient: 401 при недоступном localStorage', () => {
  const refreshCalls = vi.fn();
  let storageSpies: Array<{ mockRestore: () => void }> = [];

  beforeEach(() => {
    refreshCalls.mockReset();
    server.use(
      http.get('*/products/probe/', () =>
        HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 })
      ),
      http.post('*/auth/refresh/', () => {
        refreshCalls();
        return HttpResponse.json({ access: 'new-access', refresh: 'new-refresh' });
      })
    );
    // Сессия по одному accessToken: setAccessToken хранилища не трогает
    document.cookie = 'accessToken=access-only;path=/';
    useAuthStore.getState().setAccessToken('access-only');

    const blocked = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    };
    // mockRestore явно: vi.restoreAllMocks не снимает spyOn с localStorage
    storageSpies = [
      vi.spyOn(window.localStorage, 'getItem').mockImplementation(blocked),
      vi.spyOn(window.localStorage, 'removeItem').mockImplementation(blocked),
    ];
  });

  afterEach(() => {
    storageSpies.forEach(spy => spy.mockRestore());
    clearAuthCookies();
    useAuthStore.setState({ accessToken: null, user: null, isAuthenticated: false });
  });

  it('выход доходит до конца, второй 401 подряд не висит, refresh не вызывается', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const first = await settleWithin(apiClient.get('/products/probe/'), 2000);
    expect(first).toMatchObject({ response: { status: 401 } });

    // Выход по 401 очистил cookie и стор, хотя хранилище бросает на каждом обращении
    await vi.waitFor(() => expect(useAuthStore.getState().isAuthenticated).toBe(false));
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(document.cookie).not.toContain('accessToken=');

    // Флаг продления снят: следующий 401 не встаёт в очередь навсегда
    const second = await settleWithin(apiClient.get('/products/probe/'), 2000);
    expect(second).not.toBe('timeout');
    expect(second).toMatchObject({ response: { status: 401 } });

    expect(refreshCalls).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
