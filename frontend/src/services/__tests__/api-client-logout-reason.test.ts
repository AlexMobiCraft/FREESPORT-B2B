/**
 * Причина выхода в интерцепторе apiClient, когда продление сессии не удалось.
 *
 * Баннер «Сессия истекла» показывается, только если backend отверг refresh-токен (401 на
 * `/auth/refresh/`). Сетевая ошибка и 5xx на refresh тоже разлогинивают, но без причины:
 * признак сессии B2B остаётся `'active'`, баннера нет.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '@/__mocks__/api/server';
import apiClient from '../api-client';
import { useAuthStore } from '@/stores/authStore';

const HINT = 'fs_b2b_session_hint';

function clearAuthCookies() {
  document.cookie = 'accessToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
  document.cookie = 'refreshToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
}

describe('apiClient: причина выхода при неудачном refresh', () => {
  beforeEach(() => {
    server.use(
      http.get('*/products/probe/', () =>
        HttpResponse.json({ detail: 'Token expired' }, { status: 401 })
      )
    );
    // Верифицированный B2B-клиент работал в этом браузере
    localStorage.setItem(HINT, 'active');
    useAuthStore.getState().setTokens('expired-access', 'dead-refresh');
    useAuthStore.setState({ sessionExpired: false });
  });

  afterEach(() => {
    clearAuthCookies();
    localStorage.clear();
    useAuthStore.setState({
      accessToken: null,
      user: null,
      isAuthenticated: false,
      sessionExpired: false,
    });
  });

  it('401 на refresh: выход с причиной expired — признак expired, sessionExpired', async () => {
    server.use(
      http.post('*/auth/refresh/', () =>
        HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 })
      )
    );

    await expect(apiClient.get('/products/probe/')).rejects.toMatchObject({
      response: { status: 401 },
    });

    await vi.waitFor(() => expect(useAuthStore.getState().isAuthenticated).toBe(false));
    expect(localStorage.getItem(HINT)).toBe('expired');
    expect(useAuthStore.getState().sessionExpired).toBe(true);
  });

  it.each([
    ['сетевая ошибка', () => HttpResponse.error()],
    ['502', () => HttpResponse.json({ detail: 'Bad Gateway' }, { status: 502 })],
  ])('%s на refresh: выход без причины, признак active, баннера нет', async (_label, reply) => {
    server.use(http.post('*/auth/refresh/', reply));

    await expect(apiClient.get('/products/probe/')).rejects.toBeDefined();

    await vi.waitFor(() => expect(useAuthStore.getState().isAuthenticated).toBe(false));
    expect(localStorage.getItem(HINT)).toBe('active');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });
});
