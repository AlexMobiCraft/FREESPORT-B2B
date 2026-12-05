/**
 * Ожидание заказа вместе с настоящим refresh-flow: refresh-токен отвергнут.
 *
 * Сервер отдал `OrderDetailPending`: accessToken просрочен, сессии Django нет, есть refresh-токен.
 * Клиентский `GET /orders/42/` получает 401, api-client пробует `POST /auth/refresh/` — тоже 401
 * (токен в blacklist), разлогинивает клиента (`logout(true)` удаляет refresh-токен из localStorage
 * и cookie) и только потом отдаёт ошибку. Компонент видит, что сохранённой сессии больше нет, и
 * один раз вызывает `router.refresh()`: middleware уведёт на /login с точкой возврата.
 *
 * Здесь настоящие ordersService, api-client, authStore и storedSession; замокан только роутер.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { notFound } from 'next/navigation';

import { server } from '@/__mocks__/api/server';
import { useAuthStore } from '@/stores/authStore';
import { OrderDetailPending } from '../OrderDetailPending';

/** Один роутер на все рендеры: считаем вызовы router.refresh(). */
const mockRouter = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  notFound: vi.fn(),
}));

function expiredJwt() {
  const b64url = (value: string) =>
    btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const exp = Math.floor(Date.now() / 1000) - 60;
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp }))}.c2ln`;
}

function clearAuthCookies() {
  for (const name of ['accessToken', 'refreshToken']) {
    document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/`;
  }
}

describe('OrderDetailPending + api-client: refresh-токен отвергнут', () => {
  let orderRequests: number;
  let refreshRequests: number;

  beforeEach(async () => {
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
    mockRouter.refresh.mockClear();
    vi.mocked(notFound).mockClear();

    const expired = expiredJwt();
    localStorage.setItem('refreshToken', 'refresh-revoked');
    document.cookie = 'refreshToken=refresh-revoked;path=/';
    document.cookie = `accessToken=${expired};path=/`;
    useAuthStore.setState({ accessToken: expired, isAuthenticated: true, user: null });

    orderRequests = 0;
    refreshRequests = 0;
    server.use(
      http.get('*/orders/42/', () => {
        orderRequests += 1;
        return HttpResponse.json({ detail: 'Token is invalid or expired' }, { status: 401 });
      }),
      http.post('*/auth/refresh/', () => {
        refreshRequests += 1;
        return HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 });
      })
    );
  });

  afterEach(async () => {
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
  });

  it('ровно один router.refresh(), notFound() не вызван, на экране спиннер', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    render(<OrderDetailPending orderId="42" />);

    await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));

    expect(orderRequests).toBe(1);
    expect(refreshRequests).toBe(1);
    // api-client разлогинил клиента до того, как отдал ошибку
    expect(localStorage.getItem('refreshToken')).toBeNull();
    expect(document.cookie).not.toContain('refreshToken=');
    expect(notFound).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toBeInTheDocument();

    // Повторного обновления нет
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
  });
});
