/**
 * AuthProvider Integration Tests
 * Story 28.4 - Защищенные маршруты и управление сессиями
 *
 * Тестирует:
 * - Успешная инициализация с валидным refresh token
 * - Logout при истекшем refresh token (401/403)
 * - Дети рендерятся сразу, isInitialized публикуется через контекст
 * - Обработка network errors с retry logic
 * - Запросы детей ждут восстановления сессии (authReadyGate)
 * - Заблокированный localStorage не подвешивает инициализацию
 * - Сессия только по accessToken: выход по `exp` и по 401 с router.refresh()
 */

import { describe, test, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import React, { useEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from '../AuthProvider';
import { useAuthStore } from '@/stores/authStore';
import apiClient from '@/services/api-client';
import { server } from '@/__mocks__/api/server';
import { http, HttpResponse } from 'msw';
import { handlers as baseHandlers } from '@/__mocks__/handlers';

/** Один объект роутера на все рендеры, как у Next: глобальный мок создаёт новый на каждый вызов */
const mockRouter = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

// Mock localStorage
const localStorageMock = (() => {
  let store: Record<string, string> = {};

  return {
    getItem: (key: string) => store[key] || null,
    setItem: (key: string, value: string) => {
      store[key] = value.toString();
    },
    removeItem: (key: string) => {
      delete store[key];
    },
    clear: () => {
      store = {};
    },
  };
})();

Object.defineProperty(window, 'localStorage', {
  value: localStorageMock,
});

// Setup MSW server
// Story 31.2: Изменено на 'warn' т.к. logout теперь async и делает API call
beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }));
afterAll(() => server.close());

/** Состояние контекста в DOM: дети рендерятся сразу, конец инициализации виден только здесь */
function AuthStateProbe() {
  const { isInitialized, isLoading } = useAuth();
  return (
    <div data-testid="auth-state">
      {isInitialized ? 'initialized' : 'pending'}
      {isLoading ? ':loading' : ''}
    </div>
  );
}

function renderProvider(extraChildren?: React.ReactNode) {
  return render(
    <AuthProvider>
      <div data-testid="app-content">App Content</div>
      <AuthStateProbe />
      {extraChildren}
    </AuthProvider>
  );
}

async function waitForInit(timeout?: number) {
  await waitFor(
    () => {
      expect(screen.getByTestId('auth-state')).toHaveTextContent(/^initialized$/);
    },
    timeout ? { timeout } : undefined
  );
}

const PROFILE = {
  id: 1,
  email: 'test@example.com',
  first_name: 'Test',
  last_name: 'User',
  role: 'wholesale_level1',
  is_verified: true,
};

/** Ребёнок, который, как секции главной, грузит данные в useEffect при монтировании */
function EagerFetcher({ onDone }: { onDone: () => void }) {
  useEffect(() => {
    apiClient
      .get('/products/probe/')
      .catch(() => undefined)
      .finally(onDone);
  }, [onDone]);
  return null;
}

async function resetAuth() {
  // Clear localStorage и authStore перед каждым тестом
  localStorageMock.clear();
  server.resetHandlers();
  // Возвращаем базовые handlers (включая /users/profile/, /auth/logout/, /auth/refresh/)
  server.use(...baseHandlers);
  // Story 31.2: logout теперь async
  await useAuthStore.getState().logout();
  vi.clearAllMocks();
}

describe('AuthProvider - Session Initialization', () => {
  beforeEach(resetAuth);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('initializes without refresh token - shows children immediately', async () => {
    const profileSpy = vi.fn();
    server.use(
      http.get('*/users/profile/', () => {
        profileSpy();
        return HttpResponse.json(PROFILE);
      })
    );

    renderProvider();

    expect(screen.getByTestId('app-content')).toBeInTheDocument();
    await waitForInit();

    // Профиль не запрашивался, store пуст
    expect(profileSpy).not.toHaveBeenCalled();
    expect(useAuthStore.getState().user).toBeNull();
  });

  test('initializes session with valid refresh token', async () => {
    localStorageMock.setItem('refreshToken', 'valid-refresh-token');
    server.use(http.get('*/users/profile/', () => HttpResponse.json(PROFILE)));

    renderProvider();
    await waitForInit();

    // Проверка: authStore был обновлен
    const { user } = useAuthStore.getState();
    expect(user?.email).toBe('test@example.com');
    expect(user?.role).toBe('wholesale_level1');
  });

  test('logs out on expired refresh token (401)', async () => {
    localStorageMock.setItem('refreshToken', 'expired-token');

    server.use(
      http.get('*/users/profile/', () => {
        return HttpResponse.json({ detail: 'Invalid token' }, { status: 401 });
      }),
      // ВАЖНО: api-client interceptor попытается refresh при 401, нужно обработать
      http.post('*/auth/refresh/', () => {
        return HttpResponse.json({ detail: 'Invalid refresh token' }, { status: 401 });
      })
    );

    renderProvider();
    await waitForInit();

    // Проверка: logout был вызван
    await waitFor(() => {
      expect(localStorageMock.getItem('refreshToken')).toBeNull();
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  test('does not call server logout when profile stays 401 after a successful refresh', async () => {
    // Токены пользователя, которого уже нет (сброс БД): refresh проверяет только подпись
    // и отдаёт новый access, а профиль с ним снова 401. Серверный logout получил бы тот же 401.
    localStorageMock.setItem('refreshToken', 'orphaned-refresh-token');
    const logoutSpy = vi.fn();

    server.use(
      http.get('*/users/profile/', () =>
        HttpResponse.json({ detail: 'Пользователь не найден' }, { status: 401 })
      ),
      http.post('*/auth/refresh/', () =>
        HttpResponse.json({ access: 'new-access', refresh: 'new-refresh' })
      ),
      http.post('*/auth/logout/', () => {
        logoutSpy();
        return HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 });
      })
    );

    renderProvider();
    await waitForInit();

    await waitFor(() => {
      expect(localStorageMock.getItem('refreshToken')).toBeNull();
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(logoutSpy).not.toHaveBeenCalled();
  });

  test('logs out on forbidden token (403)', async () => {
    localStorageMock.setItem('refreshToken', 'forbidden-token');

    server.use(
      http.get('*/users/profile/', () => {
        return HttpResponse.json({ detail: 'Token expired' }, { status: 403 });
      })
    );

    renderProvider();
    await waitForInit();

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  test('renders children and no spinner while session is restoring', async () => {
    localStorageMock.setItem('refreshToken', 'valid-token');

    server.use(
      http.get('*/users/profile/', async () => {
        await new Promise(resolve => setTimeout(resolve, 100));
        return HttpResponse.json(PROFILE);
      })
    );

    renderProvider();

    // Сервер рендерит это же состояние: содержимое есть, инициализация идёт
    expect(screen.getByTestId('app-content')).toBeInTheDocument();
    expect(screen.getByTestId('auth-state')).toHaveTextContent('pending:loading');
    expect(screen.queryByText('Загрузка...')).not.toBeInTheDocument();

    await waitForInit();
  });

  test('retries on network error and succeeds', async () => {
    localStorageMock.setItem('refreshToken', 'valid-token');

    let attempt = 0;

    // Mock /users/profile/ - первый вызов failит, второй succeeds
    server.use(
      http.get('*/users/profile/', () => {
        attempt++;
        if (attempt === 1) {
          // Первая попытка - network error
          return HttpResponse.error();
        }
        // Вторая попытка - success
        return HttpResponse.json(PROFILE);
      })
    );

    renderProvider();

    // Должен retry и в итоге успешно инициализировать
    await waitForInit(5000);

    const { user } = useAuthStore.getState();
    expect(user?.email).toBe('test@example.com');
    expect(attempt).toBeGreaterThan(1); // Должно было быть несколько попыток
  });

  test('preserves tokens after all retry attempts fail (network error)', async () => {
    localStorageMock.setItem('refreshToken', 'valid-token');

    // Mock /users/profile/ - все вызовы failят (network error, не 401/403)
    server.use(
      http.get('*/users/profile/', () => {
        return HttpResponse.error();
      })
    );

    renderProvider();

    // После всех попыток инициализация завершается, но logout НЕ вызывается
    // (сохраняем токены для повторных попыток при временной недоступности бэкенда)
    await waitForInit(10000);

    const { isAuthenticated } = useAuthStore.getState();
    expect(isAuthenticated).toBe(false);
    // Токены сохраняются — network error не должен приводить к потере сессии
    expect(localStorageMock.getItem('refreshToken')).toBe('valid-token');
  });

  test('blocked localStorage: finishes as guest instead of hanging', async () => {
    // mockRestore явно: vi.restoreAllMocks не снимает spyOn с localStorage
    const getItemSpy = vi.spyOn(localStorageMock, 'getItem').mockImplementation(() => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      renderProvider();
      await waitForInit();

      expect(screen.getByTestId('app-content')).toBeInTheDocument();
      expect(useAuthStore.getState().user).toBeNull();
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      getItemSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});

describe('AuthProvider - запросы детей ждут восстановления сессии', () => {
  beforeEach(resetAuth);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Порядок событий на «сервере» и заголовок Authorization запроса ребёнка */
  function trackRequests(profileResponse: () => Response) {
    const events: string[] = [];
    let probeAuthorization: string | null = 'not-requested';
    server.use(
      http.get('*/users/profile/', async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
        events.push('profile');
        return profileResponse();
      }),
      http.post('*/auth/refresh/', () => {
        events.push('refresh');
        return HttpResponse.json({ access: 'fresh-access' });
      }),
      http.get('*/products/probe/', ({ request }) => {
        events.push('probe');
        probeAuthorization = request.headers.get('Authorization');
        return HttpResponse.json({ ok: true });
      })
    );
    // MSW в jsdom видит один XHR-запрос дважды (XHR и нижележащий http) —
    // сравниваем порядок первых появлений, а не число срабатываний
    return {
      order: () => [...new Set(events)],
      getProbeAuthorization: () => probeAuthorization,
    };
  }

  test('запрос ребёнка уходит после профиля и с новым токеном', async () => {
    localStorageMock.setItem('refreshToken', 'valid-token');
    const { order, getProbeAuthorization } = trackRequests(() => HttpResponse.json(PROFILE));
    const onDone = vi.fn();

    renderProvider(<EagerFetcher onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(order()).toEqual(['profile', 'refresh', 'probe']);
    expect(getProbeAuthorization()).toBe('Bearer fresh-access');
  });

  test('без refresh token запрос ребёнка не ждёт', async () => {
    const { order, getProbeAuthorization } = trackRequests(() => HttpResponse.json(PROFILE));
    const onDone = vi.fn();

    renderProvider(<EagerFetcher onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(order()).toEqual(['probe']);
    expect(getProbeAuthorization()).toBeNull();
  });

  test('истёкшая сессия (403): ожидание снимается, запрос уходит анонимно', async () => {
    localStorageMock.setItem('refreshToken', 'expired-token');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { order, getProbeAuthorization } = trackRequests(() =>
      HttpResponse.json({ detail: 'Token expired' }, { status: 403 })
    );
    const onDone = vi.fn();

    renderProvider(<EagerFetcher onDone={onDone} />);

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(order()).toEqual(['profile', 'probe']);
    expect(getProbeAuthorization()).toBeNull();
  });

  test('исключение внутри инициализации тоже снимает ожидание', async () => {
    localStorageMock.setItem('refreshToken', 'valid-token');
    // accessToken из cookie гидрируется через setTokens до запроса профиля, вне
    // внутренних try; setTokens пишет в localStorage — пусть бросит
    document.cookie = 'accessToken=cookie-access;path=/';
    const setItemSpy = vi.spyOn(localStorageMock, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError');
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { order, getProbeAuthorization } = trackRequests(() => HttpResponse.json(PROFILE));
    const onDone = vi.fn();

    try {
      renderProvider(<EagerFetcher onDone={onDone} />);

      await waitFor(() => expect(onDone).toHaveBeenCalled());
      await waitForInit();
      expect(order()).toEqual(['probe']);
      expect(getProbeAuthorization()).toBeNull();
      expect(warnSpy).toHaveBeenCalledWith('Auth initialization failed:', expect.any(DOMException));
    } finally {
      setItemSpy.mockRestore();
      warnSpy.mockRestore();
      document.cookie = 'accessToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
    }
  });
});

/** JWT с заданным exp; подпись произвольная — фронт её не проверяет */
function jwt(exp: number) {
  const b64url = (value: string) =>
    btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp, user_id: 4630 }))}.c2ln`;
}

const nowSec = () => Math.floor(Date.now() / 1000);

function setAccessCookie(value: string) {
  document.cookie = `accessToken=${value};path=/`;
}

function clearAuthCookies() {
  document.cookie = 'accessToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
  document.cookie = 'refreshToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/';
}

describe('AuthProvider - сессия только по accessToken, без refresh token', () => {
  beforeEach(async () => {
    await resetAuth();
    clearAuthCookies();
  });

  afterEach(() => {
    clearAuthCookies();
    vi.restoreAllMocks();
  });

  /** Профиль отвечает только на заданный Bearer; refresh и запрос ребёнка записываются */
  function serveAccessOnly(validBearer: string) {
    const refreshCalls: unknown[] = [];
    let profileAuthorization: string | null = 'not-requested';
    let cartAuthorization: string | null = 'not-requested';
    server.use(
      http.get('*/users/profile/', ({ request }) => {
        profileAuthorization = request.headers.get('Authorization');
        return profileAuthorization === validBearer
          ? HttpResponse.json(PROFILE)
          : HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 });
      }),
      http.post('*/auth/refresh/', async ({ request }) => {
        refreshCalls.push(await request.json());
        return HttpResponse.json({ access: 'refreshed-access', refresh: 'refreshed-refresh' });
      }),
      http.get('*/products/probe/', ({ request }) => {
        cartAuthorization = request.headers.get('Authorization');
        return HttpResponse.json({ ok: true });
      })
    );
    return {
      refreshCalls,
      getProfileAuthorization: () => profileAuthorization,
      getChildAuthorization: () => cartAuthorization,
    };
  }

  test('действующий accessToken: профиль и запросы детей с Bearer, продления нет', async () => {
    const token = jwt(nowSec() + 3600);
    setAccessCookie(token);
    const { refreshCalls, getProfileAuthorization, getChildAuthorization } = serveAccessOnly(
      `Bearer ${token}`
    );
    const onDone = vi.fn();

    renderProvider(<EagerFetcher onDone={onDone} />);

    await waitForInit();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(getProfileAuthorization()).toBe(`Bearer ${token}`);
    expect(useAuthStore.getState().user?.role).toBe('wholesale_level1');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    // Запрос ребёнка (корзина, товар) дождался профиля и ушёл с тем же Bearer
    expect(getChildAuthorization()).toBe(`Bearer ${token}`);
    expect(refreshCalls).toEqual([]);
    // Refresh token не выдуман: в хранилище его по-прежнему нет
    expect(localStorageMock.getItem('refreshToken')).toBeNull();
  });

  test('просроченный accessToken без refresh token: гость, профиль не запрашивается', async () => {
    setAccessCookie(jwt(nowSec() - 60));
    const { getProfileAuthorization, getChildAuthorization } = serveAccessOnly('Bearer none');
    const onDone = vi.fn();

    renderProvider(<EagerFetcher onDone={onDone} />);

    await waitForInit();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(getProfileAuthorization()).toBe('not-requested');
    expect(getChildAuthorization()).toBeNull();
    expect(useAuthStore.getState().user).toBeNull();
  });

  test('accessToken отвергнут (401): выход без попытки refresh', async () => {
    const token = jwt(nowSec() + 3600);
    setAccessCookie(token);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { refreshCalls, getProfileAuthorization } = serveAccessOnly('Bearer other');

    renderProvider();

    await waitForInit();
    expect(getProfileAuthorization()).toBe(`Bearer ${token}`);
    expect(refreshCalls).toEqual([]);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().accessToken).toBeNull();
    // Страница отрисована сервером по тому же Bearer — перерисовать гостем
    await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));
  });
});

describe('AuthProvider - конец сессии только по accessToken', () => {
  const EXP_MARGIN_MS = 30_000;

  beforeEach(async () => {
    await resetAuth();
    clearAuthCookies();
    server.use(http.get('*/users/profile/', () => HttpResponse.json(PROFILE)));
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAuthCookies();
    vi.restoreAllMocks();
  });

  /** Фейковые часы до рендера: таймер до `exp` ставится при восстановлении сессии */
  function useFakeClock() {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldAdvanceTime: true,
    });
  }

  test('за 30 с до exp — выход и router.refresh(), не раньше', async () => {
    useFakeClock();
    const exp = nowSec() + 3600;
    setAccessCookie(jwt(exp));

    renderProvider();
    await waitForInit();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);

    const remaining = exp * 1000 - EXP_MARGIN_MS - Date.now();
    await act(async () => {
      vi.advanceTimersByTime(remaining - 500);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(mockRouter.refresh).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(document.cookie).not.toContain('accessToken=');
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
  });

  test('401 в access-only: выход без /auth/refresh/ и router.refresh()', async () => {
    const token = jwt(nowSec() + 3600);
    setAccessCookie(token);
    const refreshCalls = vi.fn();
    server.use(
      http.post('*/auth/refresh/', () => {
        refreshCalls();
        return HttpResponse.json({ access: 'refreshed-access', refresh: 'refreshed-refresh' });
      })
    );

    renderProvider();
    await waitForInit();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(mockRouter.refresh).not.toHaveBeenCalled();

    // Токен отозван на backend, пока страница открыта
    server.use(
      http.get('*/products/probe/', () =>
        HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 })
      )
    );
    await act(async () => {
      await apiClient.get('/products/probe/').catch(() => undefined);
    });

    expect(refreshCalls).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));
  });

  test('при refresh token таймера до exp и router.refresh() нет', async () => {
    useFakeClock();
    const exp = nowSec() + 3600;
    localStorageMock.setItem('refreshToken', 'valid-refresh-token');
    setAccessCookie(jwt(exp));

    renderProvider();
    await waitForInit();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(exp * 1000 - Date.now() + 60_000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  test('после входа (новые токены) таймер прежнего accessToken снят', async () => {
    useFakeClock();
    const exp = nowSec() + 3600;
    setAccessCookie(jwt(exp));

    renderProvider();
    await waitForInit();

    act(() => {
      useAuthStore.getState().setTokens('login-access', 'login-refresh');
    });
    await act(async () => {
      vi.advanceTimersByTime(exp * 1000 - Date.now() + 60_000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().accessToken).toBe('login-access');
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  test('токен пересёк exp − 30 с между SSR и гидрацией: выход сразу и router.refresh()', async () => {
    // Сервер ещё отправил Bearer, а к гидрации запаса до exp уже нет: таймера не будет
    setAccessCookie(jwt(nowSec() + 10));
    const profileCalls = vi.fn();
    server.use(
      http.get('*/users/profile/', () => {
        profileCalls();
        return HttpResponse.json(PROFILE);
      })
    );

    renderProvider();
    await waitForInit();

    expect(profileCalls).not.toHaveBeenCalled();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    // Cookie удалена — следующая загрузка не повторит обновление
    expect(document.cookie).not.toContain('accessToken=');
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
  });

  test.each(['undefined', 'null'])(
    'только мусорный cookie refreshToken=%s, без accessToken: cookie удалён после инициализации',
    async garbage => {
      document.cookie = `refreshToken=${garbage};path=/`;

      renderProvider();
      await waitForInit();

      // Иначе middleware 30 дней считал бы мусор сессией (/login → /)
      expect(document.cookie).not.toContain('refreshToken=');
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
    }
  );

  test.each(['undefined', 'not-a-jwt'])(
    'мусорный accessToken (%s) без refresh token: router.refresh() нет',
    async value => {
      setAccessCookie(value);

      renderProvider();
      await waitForInit();

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(mockRouter.refresh).not.toHaveBeenCalled();
    }
  );

  test('профиль, пришедший после выхода по таймеру, не возвращает пользователя в стор', async () => {
    useFakeClock();
    // Запаса до exp — 2 с: таймер сработает, пока профиль ещё в пути
    setAccessCookie(jwt(nowSec() + 32));
    let releaseProfile!: () => void;
    const profileGate = new Promise<void>(resolve => {
      releaseProfile = resolve;
    });
    server.use(
      http.get('*/users/profile/', async () => {
        await profileGate;
        return HttpResponse.json(PROFILE);
      })
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    renderProvider();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));

    releaseProfile();
    await waitForInit();

    expect(useAuthStore.getState().user).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  test('выход по таймеру при ещё идущем профиле отпускает запросы детей гостем', async () => {
    useFakeClock();
    setAccessCookie(jwt(nowSec() + 32));
    let releaseProfile!: () => void;
    const profileGate = new Promise<void>(resolve => {
      releaseProfile = resolve;
    });
    const probeAuthorizations: Array<string | null> = [];
    server.use(
      http.get('*/users/profile/', async () => {
        await profileGate;
        return HttpResponse.json(PROFILE);
      }),
      http.get('*/products/probe/', ({ request }) => {
        probeAuthorizations.push(request.headers.get('Authorization'));
        return HttpResponse.json({ ok: true });
      })
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    renderProvider();
    // Запрос ребёнка начат во время восстановления: он ждёт инициализацию
    let probeDone = false;
    const probe = apiClient.get('/products/probe/').then(() => {
      probeDone = true;
    });

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);

    // Профиль всё ещё в пути, а запрос ребёнка уже ушёл — без Bearer вышедшей сессии
    await waitFor(() => expect(probeDone).toBe(true));
    // Перехватчик XHR в happy-dom с фейковыми часами может зафиксировать запрос дважды
    expect([...new Set(probeAuthorizations)]).toEqual([null]);
    await waitForInit();
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);

    // Запоздалый профиль пользователя в стор не возвращает
    releaseProfile();
    await probe;
    await act(async () => {
      vi.advanceTimersByTime(100);
    });
    expect(useAuthStore.getState().user).toBeNull();
  });

  test.each(['undefined', 'null'])(
    'cookie refreshToken=%s — мусор: сессия по одному accessToken с таймером до exp',
    async garbage => {
      useFakeClock();
      const exp = nowSec() + 3600;
      document.cookie = `refreshToken=${garbage};path=/`;
      setAccessCookie(jwt(exp));
      const refreshCalls = vi.fn();
      server.use(
        http.post('*/auth/refresh/', () => {
          refreshCalls();
          return HttpResponse.json({ access: 'refreshed-access', refresh: 'refreshed-refresh' });
        })
      );

      renderProvider();
      await waitForInit();
      expect(useAuthStore.getState().isAuthenticated).toBe(true);
      // Мусор не стал refresh token и не попал в хранилище
      expect(localStorageMock.getItem('refreshToken')).toBeNull();

      await act(async () => {
        vi.advanceTimersByTime(exp * 1000 - Date.now());
      });
      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
      expect(refreshCalls).not.toHaveBeenCalled();
    }
  );

  test('недоступный localStorage: выход по таймеру всё равно чистит cookie и стор', async () => {
    useFakeClock();
    const exp = nowSec() + 3600;
    setAccessCookie(jwt(exp));
    const blocked = () => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    };
    // mockRestore явно: vi.restoreAllMocks не снимает spyOn с localStorage
    const spies = [
      vi.spyOn(localStorageMock, 'getItem').mockImplementation(blocked),
      vi.spyOn(localStorageMock, 'setItem').mockImplementation(blocked),
      vi.spyOn(localStorageMock, 'removeItem').mockImplementation(blocked),
    ];
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      renderProvider();
      await waitForInit();
      // Сессия по cookie началась без хранилища
      expect(useAuthStore.getState().isAuthenticated).toBe(true);

      await act(async () => {
        vi.advanceTimersByTime(exp * 1000 - Date.now());
      });

      expect(useAuthStore.getState().isAuthenticated).toBe(false);
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(document.cookie).not.toContain('accessToken=');
      expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    } finally {
      spies.forEach(spy => spy.mockRestore());
    }
  });

  test('после размонтирования таймер снят', async () => {
    useFakeClock();
    const exp = nowSec() + 3600;
    setAccessCookie(jwt(exp));

    const { unmount } = renderProvider();
    await waitForInit();
    unmount();

    await act(async () => {
      vi.advanceTimersByTime(exp * 1000 - Date.now() + 60_000);
    });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });
});

describe('AuthProvider - refresh в интерцепторе во время восстановления', () => {
  beforeEach(async () => {
    await resetAuth();
    clearAuthCookies();
  });

  afterEach(() => {
    clearAuthCookies();
    vi.restoreAllMocks();
  });

  test('после ротации в интерцепторе прежний refresh token повторно не отправляется', async () => {
    // Ни accessToken, ни сессии Django: профиль без Bearer — 401, интерцептор обновляет токены
    localStorageMock.setItem('refreshToken', 'refresh-1');
    const revoked = new Set<string>();
    const refreshBodies: string[] = [];
    server.use(
      http.get('*/users/profile/', ({ request }) =>
        request.headers.get('Authorization') === 'Bearer access-2'
          ? HttpResponse.json(PROFILE)
          : HttpResponse.json({ detail: 'Unauthorized' }, { status: 401 })
      ),
      // Ротация с blacklist, как в backend: использованный refresh token больше не принимается
      http.post('*/auth/refresh/', async ({ request }) => {
        const { refresh } = (await request.json()) as { refresh: string };
        refreshBodies.push(refresh);
        if (refresh !== 'refresh-1' || revoked.has(refresh)) {
          return HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 });
        }
        revoked.add(refresh);
        return HttpResponse.json({ access: 'access-2', refresh: 'refresh-2' });
      })
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    renderProvider();
    await waitForInit();

    expect(useAuthStore.getState().user?.email).toBe('test@example.com');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().accessToken).toBe('access-2');
    expect(localStorageMock.getItem('refreshToken')).toBe('refresh-2');
    expect([...new Set(refreshBodies)]).toEqual(['refresh-1']);
    expect(warnSpy).not.toHaveBeenCalledWith(
      'Failed to refresh tokens during init:',
      expect.anything()
    );
  });
});

describe('AuthProvider - причина выхода при неудачном refresh во время инициализации', () => {
  const HINT = 'fs_b2b_session_hint';

  beforeEach(async () => {
    await resetAuth();
    clearAuthCookies();
    useAuthStore.setState({ sessionExpired: false });
  });

  afterEach(() => {
    clearAuthCookies();
    useAuthStore.setState({ sessionExpired: false });
    vi.restoreAllMocks();
  });

  /**
   * Ветка явного refresh после профиля: accessToken-cookie нет, профиль ответил по сессии Django
   * (setUser пишет признак active), затем /auth/refresh/ — ответ `refreshReply`.
   */
  function setupSessionProfileThenRefresh(refreshReply: () => Response) {
    localStorageMock.setItem('refreshToken', 'dead-refresh');
    server.use(
      http.get('*/users/profile/', () => HttpResponse.json(PROFILE)),
      http.post('*/auth/refresh/', refreshReply)
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  test('401 на refresh: выход с причиной expired — признак expired, sessionExpired', async () => {
    setupSessionProfileThenRefresh(() =>
      HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 })
    );

    renderProvider();
    await waitForInit();

    expect(useAuthStore.getState().user).toBeNull();
    expect(localStorageMock.getItem('refreshToken')).toBeNull();
    expect(localStorageMock.getItem(HINT)).toBe('expired');
    expect(useAuthStore.getState().sessionExpired).toBe(true);
  });

  test.each([
    ['сетевая ошибка', () => HttpResponse.error()],
    ['503', () => HttpResponse.json({ detail: 'Unavailable' }, { status: 503 })],
  ])('%s на refresh: выход без причины, признак active', async (_label, reply) => {
    setupSessionProfileThenRefresh(reply);

    renderProvider();
    await waitForInit();

    expect(useAuthStore.getState().user).toBeNull();
    expect(localStorageMock.getItem(HINT)).toBe('active');
    expect(useAuthStore.getState().sessionExpired).toBe(false);
  });

  test('401 профиля при признаке expired: признак остаётся (баннер на месте)', async () => {
    // Строка «401 на :175 после expired»: после выхода интерцептора (refresh 401) провайдер
    // вызывает logout(true) без причины — признак и sessionExpired он не сбрасывает
    localStorageMock.setItem(HINT, 'expired');
    localStorageMock.setItem('refreshToken', 'expired-token');
    server.use(
      http.get('*/users/profile/', () =>
        HttpResponse.json({ detail: 'Invalid token' }, { status: 401 })
      ),
      http.post('*/auth/refresh/', () =>
        HttpResponse.json({ detail: 'Invalid refresh token' }, { status: 401 })
      )
    );
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    renderProvider();
    await waitForInit();

    await waitFor(() => expect(localStorageMock.getItem('refreshToken')).toBeNull());
    expect(localStorageMock.getItem(HINT)).toBe('expired');
    expect(useAuthStore.getState().sessionExpired).toBe(true);
  });
});

describe('AuthProvider - useAuth Hook', () => {
  test('provides isInitialized and isLoading values', async () => {
    localStorageMock.clear();

    let hookValue: { isInitialized: boolean; isLoading: boolean } | null = null;

    function TestComponent() {
      // Используем useAuth hook из импорта
      hookValue = useAuth();
      return <div data-testid="test-component">Test</div>;
    }

    render(
      <AuthProvider>
        <TestComponent />
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('test-component')).toBeInTheDocument();
      expect(hookValue?.isInitialized).toBe(true);
      expect(hookValue?.isLoading).toBe(false);
    });
  });
});
