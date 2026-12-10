/**
 * AC4: каталог в сессии только по accessToken — вся цепочка без моков сервисов выдачи.
 *
 * Ни refresh token, ни сессии Django: у браузера только действующий cookie `accessToken`.
 * Сервер в этом случае анонимную выдачу не отдаёт (`initialProducts = null`), клиент грузит её
 * сам. Настоящие AuthProvider, api-client и productsService; ответ MSW о товарах зависит от
 * Bearer, как гейт оптовых цен в backend: без него `opt1_price` закрыт нулём. Потеря Bearer на
 * любом шаге (восстановление сессии, ожидание в api-client, запрос выдачи) оставит в карточке
 * розницу. После `exp` клиент выходит, и выдача перезапрашивается гостем.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';

import { server } from '@/__mocks__/api/server';
import { AuthProvider } from '@/providers/AuthProvider';
import { useAuthStore } from '@/stores/authStore';
import CatalogPage from '../CatalogPageClient';

vi.mock('@/services/categoriesService', () => ({
  default: {
    getTree: vi.fn(() => Promise.resolve([{ id: 1, name: 'Спорт', slug: 'sport', children: [] }])),
    getVisibleCategories: vi.fn(() => Promise.resolve([1])),
  },
}));

vi.mock('@/services/brandsService', () => ({
  default: {
    getAll: vi.fn(() => Promise.resolve([{ id: 1, name: 'Nike', slug: 'nike' }])),
    getVisibleBrands: vi.fn(() => Promise.resolve([1])),
  },
}));

// Направления экипировки (GH-461): по умолчанию справочник пуст
vi.mock('@/services/directionsService', () => ({
  default: {
    getAll: vi.fn(() => Promise.resolve([])),
    getVisibleDirections: vi.fn(() => Promise.resolve([])),
  },
}));

vi.mock('@/stores/cartStore', () => ({
  useCartStore: vi.fn(() => ({ addItem: vi.fn(() => Promise.resolve({ success: true })) })),
}));

vi.mock('@/components/ui/Toast', () => ({
  useToast: vi.fn(() => ({ success: vi.fn(), error: vi.fn() })),
}));

/** Один объект роутера на все рендеры, как у Next */
const mockRouter = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/catalog',
}));

const EXP_MARGIN_MS = 30_000;

function jwt(exp: number) {
  const b64url = (value: string) =>
    btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp, user_id: 4630 }))}.c2ln`;
}

function clearAuthCookies() {
  for (const name of ['accessToken', 'refreshToken']) {
    document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/`;
  }
}

/** Карточка выдачи: розница 2 530, оптовику 1 — 1 800 (видна только по его Bearer). */
const listItem = (opt1Price: number) => ({
  id: 322,
  name: 'Мяч BGS322',
  slug: 'bgs322',
  retail_price: 2530,
  opt1_price: opt1Price,
  rrp: opt1Price > 0 ? 2530 : null,
  main_image: '/images/ball.jpg',
  is_in_stock: true,
  stock_quantity: 10,
  can_be_ordered: true,
  brand: { id: 1, name: 'Nike', slug: 'nike', is_featured: false },
  category: { id: 1, name: 'Спорт', slug: 'sport' },
  is_hit: false,
  is_new: false,
  is_sale: false,
  is_promo: false,
  is_premium: false,
  discount_percent: null,
});

describe('Каталог: сессия только по accessToken (AC4)', () => {
  let token: string;
  let exp: number;
  let listAuthorizations: Array<string | null>;
  const refreshCalls = vi.fn();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(min-width: 1024px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    clearAuthCookies();
    await useAuthStore.getState().logout(true);

    exp = Math.floor(Date.now() / 1000) + 3600;
    token = jwt(exp);
    document.cookie = `accessToken=${token};path=/`;

    listAuthorizations = [];
    refreshCalls.mockReset();
    // Роутер общий для всех блоков файла: счёт router.refresh() — только этого теста
    mockRouter.refresh.mockClear();
    server.use(
      http.get('*/users/profile/', ({ request }) =>
        request.headers.get('Authorization') === `Bearer ${token}`
          ? HttpResponse.json({
              id: 4630,
              email: 'opt@example.com',
              role: 'wholesale_level1',
              is_verified: true,
            })
          : HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 })
      ),
      http.post('*/auth/refresh/', () => {
        refreshCalls();
        return HttpResponse.json({ access: 'refreshed', refresh: 'refreshed' });
      }),
      http.get('*/products/', ({ request }) => {
        const authorization = request.headers.get('Authorization');
        listAuthorizations.push(authorization);
        const item = listItem(authorization === `Bearer ${token}` ? 1800 : 0);
        return HttpResponse.json({ count: 1, next: null, previous: null, results: [item] });
      }),
      http.get('*/users/favorites/', () => HttpResponse.json([]))
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
  });

  it('выдача уходит с Bearer, в карточке цена роли; после exp — выдача гостя', async () => {
    render(
      <AuthProvider>
        <CatalogPage initialProducts={null} />
      </AuthProvider>
    );

    expect(await screen.findByText('Мяч BGS322')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('1 800 ₽')).toBeInTheDocument());
    expect(useAuthStore.getState().user?.role).toBe('wholesale_level1');
    // Запрос выдачи дождался восстановления сессии и ушёл с тем же Bearer, без продления
    expect(listAuthorizations.length).toBeGreaterThan(0);
    expect(new Set(listAuthorizations)).toEqual(new Set([`Bearer ${token}`]));
    expect(refreshCalls).not.toHaveBeenCalled();

    // Срок accessToken истёк на открытой странице: выход, router.refresh() и выдача гостя
    const requestsBeforeExpiry = listAuthorizations.length;
    await act(async () => {
      vi.advanceTimersByTime(exp * 1000 - EXP_MARGIN_MS - Date.now() + 1000);
    });

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText('1 800 ₽')).not.toBeInTheDocument());
    expect(listAuthorizations.slice(requestsBeforeExpiry)).toContain(null);
    expect(listAuthorizations.slice(requestsBeforeExpiry)).not.toContain(`Bearer ${token}`);
    expect(refreshCalls).not.toHaveBeenCalled();
  });
});

describe('Каталог: действующий accessToken, профиль не загрузился (AC4)', () => {
  let token: string;
  let exp: number;
  let listAuthorizations: Array<string | null>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(min-width: 1024px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
    mockRouter.refresh.mockClear();

    exp = Math.floor(Date.now() / 1000) + 3600;
    token = jwt(exp);
    document.cookie = `accessToken=${token};path=/`;

    listAuthorizations = [];
    server.use(
      // Профиль недоступен (сеть), а API товаров отвечает: сессия по Bearer жива, роли нет
      http.get('*/users/profile/', () => HttpResponse.error()),
      http.get('*/products/', ({ request }) => {
        const authorization = request.headers.get('Authorization');
        listAuthorizations.push(authorization);
        const withSession = authorization === `Bearer ${token}`;
        // current_price считает backend по роли из Bearer
        const item = {
          ...listItem(withSession ? 1800 : 0),
          current_price: withSession ? '1800.00' : '2530.00',
        };
        return HttpResponse.json({ count: 1, next: null, previous: null, results: [item] });
      }),
      http.get('*/users/favorites/', () => HttpResponse.json([]))
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
  });

  it('в карточке цена роли из ответа, после выхода — снова розница гостя', async () => {
    render(
      <AuthProvider>
        <CatalogPage initialProducts={null} />
      </AuthProvider>
    );

    // Восстановление исчерпало попытки профиля (1 с + 2 с), сессия по Bearer осталась;
    // запрос выдачи ждал его и ушёл с тем же Bearer
    for (let step = 0; step < 4; step += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
    }
    expect(await screen.findByText('Мяч BGS322')).toBeInTheDocument();
    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);

    // Выдача получена с Bearer: карточка верит current_price, а не рознице гостя
    await waitFor(() => expect(screen.getByText('1 800 ₽')).toBeInTheDocument());
    expect(new Set(listAuthorizations)).toEqual(new Set([`Bearer ${token}`]));
    expect(screen.queryByText('2 530 ₽')).not.toBeInTheDocument();
    // Роль неизвестна — РРЦ и режим B2B не включаются
    expect(screen.queryByText(/РРЦ/)).not.toBeInTheDocument();

    // Выход по `exp`: выдача гостя, цены роли на экране нет
    await act(async () => {
      vi.advanceTimersByTime(exp * 1000 - EXP_MARGIN_MS - Date.now() + 1000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    await waitFor(() => expect(screen.getByText('2 530 ₽')).toBeInTheDocument());
    expect(screen.queryByText('1 800 ₽')).not.toBeInTheDocument();
  });
});
