/**
 * Auth Store Tests
 */
import { renderHook } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '@/__mocks__/api/server';
import type { User } from '@/types/api';
import { authSelectors, isVerifiedB2B, useAuthStore } from '../authStore';

describe('authStore', () => {
  beforeEach(async () => {
    // Reset store перед каждым тестом
    await useAuthStore.getState().logout();
    localStorage.clear();
  });

  test('setTokens saves tokens correctly', () => {
    const store = useAuthStore.getState();

    store.setTokens('test-access', 'test-refresh');

    const state = useAuthStore.getState();
    expect(state.accessToken).toBe('test-access');
    expect(state.isAuthenticated).toBe(true);
    expect(localStorage.getItem('refreshToken')).toBe('test-refresh');
  });

  test('setUser saves user data', () => {
    const store = useAuthStore.getState();
    const user = {
      id: 1,
      email: 'test@test.com',
      first_name: 'Test',
      last_name: 'User',
      phone: '+79001234567',
      role: 'retail' as const,
    };

    store.setUser(user);

    const state = useAuthStore.getState();
    expect(state.user).toEqual(user);
  });

  test('logout clears all data', async () => {
    const store = useAuthStore.getState();

    // Setup: установить токены и пользователя
    store.setTokens('test-access', 'test-refresh');
    store.setUser({
      id: 1,
      email: 'test@test.com',
      first_name: 'Test',
      last_name: 'User',
      phone: '+79001234567',
      role: 'retail',
    });

    // Act: выполнить logout
    await store.logout();

    // Assert: проверить что все очищено
    const state = useAuthStore.getState();
    expect(state.accessToken).toBeNull();
    expect(state.user).toBeNull();
    expect(state.isAuthenticated).toBe(false);
    expect(localStorage.getItem('refreshToken')).toBeNull();
  });

  test.each([
    ['выход кнопкой', false],
    ['выход без запроса к серверу', true],
  ])(
    '%s сбрасывает состояние оформления: список проблем корзины не достаётся следующему',
    async (_title, skipServerLogout) => {
      const { useOrderStore } = await import('../orderStore');
      useOrderStore.setState({
        error: 'Некоторые позиции корзины нельзя заказать.',
        cartProblems: [
          {
            variant_id: 501,
            product_name: 'Защита голени BoyBo, BBS340',
            sku: 'BBS340-38',
            color_name: 'Синий',
            size_value: '38',
            problem: 'insufficient_stock',
            requested: 2,
            available: 0,
            min_quantity: null,
          },
        ],
      });

      await useAuthStore.getState().logout(skipServerLogout);

      expect(useOrderStore.getState().cartProblems).toBeNull();
      expect(useOrderStore.getState().error).toBeNull();
    }
  );

  test.each<[string, Parameters<ReturnType<typeof useAuthStore.getState>['logout']>]>([
    ['logout()', []],
    ['logout(true)', [true]],
    ["logout(true, 'expired')", [true, 'expired']],
  ])('%s очищает локальную корзину', async (_title, args) => {
    const { useCartStore } = await import('../cartStore');
    useCartStore.getState().setItems([
      {
        id: 1,
        variant_id: 101,
        product: { id: 1, name: 'Мяч', slug: 'ball', image: null },
        variant: { sku: 'SKU-101', color_name: null, size_value: null },
        quantity: 4,
        unit_price: '100.00',
        total_price: '400.00',
        added_at: '2026-12-05T00:00:00Z',
      },
    ]);

    await useAuthStore.getState().logout(...args);

    const cart = useCartStore.getState();
    expect(cart.items).toEqual([]);
    expect(cart.totalItems).toBe(0);
    expect(cart.totalPrice).toBe(0);
  });

  test('getRefreshToken returns token from localStorage', () => {
    const store = useAuthStore.getState();
    localStorage.setItem('refreshToken', 'test-refresh');

    expect(store.getRefreshToken()).toBe('test-refresh');
  });

  test('logout при недоступном localStorage всё равно чистит cookie и стор', async () => {
    // Сессия по одному accessToken: стор и cookie без хранилища
    document.cookie = 'accessToken=access-only;path=/';
    useAuthStore.getState().setAccessToken('access-only');
    const blocked = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    };
    // mockRestore явно: vi.restoreAllMocks не снимает spyOn с localStorage
    const spies = [
      vi.spyOn(window.localStorage, 'getItem').mockImplementation(blocked),
      vi.spyOn(window.localStorage, 'removeItem').mockImplementation(blocked),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      await expect(useAuthStore.getState().logout(true)).resolves.toBeUndefined();

      const state = useAuthStore.getState();
      expect(state.accessToken).toBeNull();
      expect(state.isAuthenticated).toBe(false);
      expect(document.cookie).not.toContain('accessToken=');
    } finally {
      spies.forEach(spy => spy.mockRestore());
      warn.mockRestore();
    }
  });
});

describe('authSelectors.useIsB2BUser', () => {
  const makeUser = (role: User['role'], is_verified: boolean): User => ({
    id: 1,
    email: 'test@test.com',
    first_name: 'Test',
    last_name: 'User',
    phone: '+79001234567',
    role,
    is_verified,
  });

  beforeEach(async () => {
    await useAuthStore.getState().logout();
    localStorage.clear();
  });

  test.each(['vip', 'special_price', 'dealer', 'wholesale_level1', 'trainer'] as const)(
    'верифицированная роль %s — B2B',
    role => {
      useAuthStore.getState().setUser(makeUser(role, true));

      const { result } = renderHook(() => authSelectors.useIsB2BUser());

      expect(result.current).toBe(true);
    }
  );

  test.each(['vip', 'special_price', 'dealer'] as const)(
    'неверифицированная роль %s считается розничной',
    role => {
      useAuthStore.getState().setUser(makeUser(role, false));

      const { result } = renderHook(() => authSelectors.useIsB2BUser());

      expect(result.current).toBe(false);
    }
  );

  test('розница не B2B даже после верификации', () => {
    useAuthStore.getState().setUser(makeUser('retail', true));

    const { result } = renderHook(() => authSelectors.useIsB2BUser());

    expect(result.current).toBeFalsy();
  });
});

describe('authStore: признак сессии B2B и sessionExpired', () => {
  const HINT = 'fs_b2b_session_hint';
  const makeUser = (role: User['role'], is_verified: boolean): User => ({
    id: 1,
    email: 'test@test.com',
    first_name: 'Test',
    last_name: 'User',
    phone: '+79001234567',
    role,
    is_verified,
  });

  beforeEach(async () => {
    await useAuthStore.getState().logout();
    localStorage.clear();
    useAuthStore.setState({ sessionExpired: false });
  });

  test('isVerifiedB2B: верифицированный B2B — да; неверифицированный, розница, гость — нет', () => {
    expect(isVerifiedB2B(makeUser('vip', true))).toBe(true);
    expect(isVerifiedB2B(makeUser('admin', true))).toBe(true);
    expect(isVerifiedB2B(makeUser('vip', false))).toBe(false);
    expect(isVerifiedB2B(makeUser('retail', true))).toBe(false);
    expect(isVerifiedB2B(null)).toBe(false);
  });

  test('setUser: верифицированный B2B — признак active, sessionExpired сброшен', () => {
    localStorage.setItem(HINT, 'expired');
    useAuthStore.setState({ sessionExpired: true });

    useAuthStore.getState().setUser(makeUser('vip', true));

    expect(localStorage.getItem(HINT)).toBe('active');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test.each([
    ['розница', makeUser('retail', true)],
    ['неверифицированный B2B', makeUser('wholesale_level1', false)],
  ])('setUser: %s — признак удаляется', (_label, user) => {
    localStorage.setItem(HINT, 'active');
    useAuthStore.setState({ sessionExpired: true });

    useAuthStore.getState().setUser(user);

    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test.each(['active', 'expired'] as const)(
    "logout(true, 'expired'): признак %s → expired, sessionExpired = true",
    async hint => {
      localStorage.setItem(HINT, hint);

      await useAuthStore.getState().logout(true, 'expired');

      expect(localStorage.getItem(HINT)).toBe('expired');
      expect(useAuthStore.getState().sessionExpired).toBe(true);
    }
  );

  test("logout(true, 'expired') без признака (розница, гость): баннеру не с чего появиться", async () => {
    await useAuthStore.getState().logout(true, 'expired');

    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test("logout(true, 'expired') меняет признак синхронно, до первого await", () => {
    localStorage.setItem(HINT, 'active');

    void useAuthStore.getState().logout(true, 'expired');

    expect(localStorage.getItem(HINT)).toBe('expired');
    expect(useAuthStore.getState().sessionExpired).toBe(true);
  });

  test.each(['active', 'expired'] as const)(
    'logout(true) без причины: признак %s и sessionExpired не меняются',
    async hint => {
      localStorage.setItem(HINT, hint);
      useAuthStore.setState({ sessionExpired: hint === 'expired' });

      await useAuthStore.getState().logout(true);

      expect(localStorage.getItem(HINT)).toBe(hint);
      expect(useAuthStore.getState().sessionExpired).toBe(hint === 'expired');
    }
  );

  test('logout() с refresh-токеном: признак удаляется после запроса logoutFromServer', async () => {
    localStorage.setItem(HINT, 'active');
    localStorage.setItem('refreshToken', 'refresh');
    let hintDuringRequest: string | null = 'not-called';
    server.use(
      http.post('*/auth/logout/', () => {
        hintDuringRequest = localStorage.getItem(HINT);
        return new HttpResponse(null, { status: 205 });
      })
    );

    await useAuthStore.getState().logout();

    expect(hintDuringRequest).toBe('active');
    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test('logout() без refresh-токена (запроса не было): признак всё равно удаляется', async () => {
    localStorage.setItem(HINT, 'expired');
    useAuthStore.setState({ sessionExpired: true });

    await useAuthStore.getState().logout();

    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test('выход кнопкой при просроченном access: вложенный expired, затем внешний logout() удаляет признак', async () => {
    // «Выйти» → /auth/logout/ с просроченным access → 401 → интерцептор → 401 на refresh →
    // logout(true, 'expired') отрабатывает синхронно, внешний logout() снимает признак после него
    localStorage.setItem(HINT, 'active');
    useAuthStore.getState().setTokens('expired-access', 'dead-refresh');
    const observed: Array<[string | null, boolean]> = [];
    const unsubscribe = useAuthStore.subscribe(state => {
      observed.push([localStorage.getItem(HINT), state.sessionExpired]);
    });
    server.use(
      http.post('*/auth/logout/', () =>
        HttpResponse.json({ detail: 'Token expired' }, { status: 401 })
      ),
      http.post('*/auth/refresh/', () =>
        HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 })
      )
    );
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await useAuthStore.getState().logout();
    } finally {
      unsubscribe();
      errorSpy.mockRestore();
    }

    // Первым — вложенный выход с expired, последним — внешний, снявший признак
    expect(observed[0]).toEqual(['expired', true]);
    expect(observed[observed.length - 1]).toEqual([null, false]);
    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test('dismissSessionExpired удаляет признак и сбрасывает sessionExpired', () => {
    localStorage.setItem(HINT, 'expired');
    useAuthStore.setState({ sessionExpired: true });

    useAuthStore.getState().dismissSessionExpired();

    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test("недоступный localStorage: setUser, logout(true, 'expired') и закрытие не бросают", async () => {
    const blocked = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    };
    // mockRestore явно: vi.restoreAllMocks не снимает spyOn с localStorage
    const spies = [
      vi.spyOn(window.localStorage, 'getItem').mockImplementation(blocked),
      vi.spyOn(window.localStorage, 'setItem').mockImplementation(blocked),
      vi.spyOn(window.localStorage, 'removeItem').mockImplementation(blocked),
    ];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      expect(() => useAuthStore.getState().setUser(makeUser('vip', true))).not.toThrow();
      await expect(useAuthStore.getState().logout(true, 'expired')).resolves.toBeUndefined();
      expect(useAuthStore.getState().sessionExpired).toBe(false);
      expect(() => useAuthStore.getState().dismissSessionExpired()).not.toThrow();
    } finally {
      spies.forEach(spy => spy.mockRestore());
      warn.mockRestore();
    }
  });
});
