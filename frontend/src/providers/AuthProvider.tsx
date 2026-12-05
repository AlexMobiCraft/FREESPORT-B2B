/**
 * AuthProvider - Provider для инициализации сессии
 * Story 28.4 - Защищенные маршруты и управление сессиями
 *
 * Функциональность:
 * - Проверяет refresh token при загрузке приложения
 * - Без refresh token — действующий accessToken из cookie: сессия держится до его `exp`
 *   и не продлевается (сервер узнаёт клиента по тому же Bearer, см. utils/server-auth).
 *   За 30 с до `exp` — выход; после выхода по таймеру или по 401 — router.refresh(), чтобы
 *   страница, отрисованная сервером по Bearer, перерисовалась гостем. Токен, переставший быть
 *   годным уже к гидрации, завершает сессию сразу — тоже с router.refresh()
 * - Вызывает /auth/me/ для получения данных пользователя
 * - Гидрирует authStore из localStorage
 * - Публикует isInitialized/isLoading через контекст
 *
 * AC 2: Session initialization при монтировании
 *
 * Дети рендерятся сразу, без ожидания инициализации: иначе сервер, где эффекты
 * не выполняются, отдавал бы вместо содержимого любой страницы спиннер. Запросы
 * детей, начатые до восстановления сессии, придерживает apiClient
 * (см. services/authReadyGate). Кому нужен готовый store для отрисовки, ждут
 * isInitialized сами: шапка, AuthGate на /profile/*, checkout.
 */

'use client';

import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  createContext,
  useContext,
} from 'react';
import axios from 'axios';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/stores/authStore';
import apiClient, { API_URL_PUBLIC } from '@/services/api-client';
import { holdUntilAuthReady } from '@/services/authReadyGate';
import {
  getAccessTokenExpiresAt,
  getAccessTokenUsableUntil,
  isGarbageTokenValue,
  isUsableAccessToken,
} from '@/utils/accessToken';
import type { User } from '@/types/api';

/** Предел задержки setTimeout (2^31 − 1 мс): больше — таймер срабатывает сразу. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * Читает значение cookie по имени (только в браузере).
 */
function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.match(new RegExp('(^|; )' + name + '=([^;]+)'));
  return match ? decodeURIComponent(match[2]) : null;
}

interface AuthContextValue {
  /** Флаг завершения инициализации */
  isInitialized: boolean;
  /** Флаг загрузки */
  isLoading: boolean;
}

const AuthContext = createContext<AuthContextValue>({
  isInitialized: false,
  isLoading: true,
});

interface AuthProviderProps {
  children: React.ReactNode;
}

/**
 * AuthProvider - гидрирует auth state при загрузке приложения
 */
export function AuthProvider({ children }: AuthProviderProps) {
  const [isInitialized, setIsInitialized] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const { setUser, setTokens, setAccessToken, logout, getRefreshToken } = useAuthStore();
  const router = useRouter();
  // Инициализация выполняется один раз и роутер в зависимости не берёт: в тестах мок отдаёт
  // новый объект на каждый рендер, и эффект перезапускал бы восстановление сессии
  const routerRef = useRef(router);
  routerRef.current = router;
  /**
   * accessToken сессии без refresh token (access-only), пока она длится; иначе `null`.
   * Сессию по нему завершает эффект ниже: по `exp` или при выходе по 401.
   */
  const [accessOnlyToken, setAccessOnlyToken] = useState<string | null>(null);

  // useLayoutEffect, а не useEffect: все layout-эффекты коммита выполняются раньше
  // passive-эффектов, а дети грузят данные в useEffect. Так ожидание в apiClient
  // включается до их первых запросов, хотя эффекты детей идут раньше родительских.
  useLayoutEffect(() => {
    let release: (() => void) | null = null;

    /**
     * Refresh token из localStorage, а при его отсутствии — из cookie.
     *
     * Источник истины — localStorage; но при первой инициализации после
     * обновления кэша браузера он может быть пуст, тогда как middleware
     * и backend всё ещё видят cookie. В этом случае читаем cookie и
     * зеркалируем его в localStorage, иначе AuthProvider выйдет рано
     * и store останется пустым → Header показывает кнопки входа,
     * а middleware блокирует переход на /login (бесконечный цикл).
     *
     * Заблокированное хранилище бросает на любом обращении — тогда работаем
     * по cookie, а если его нет, как гость.
     */
    function readRefreshToken(): string | null {
      try {
        const stored = getRefreshToken();
        if (stored) return stored;
      } catch (storageError) {
        console.warn('localStorage недоступен при инициализации сессии:', storageError);
      }

      // Мусор (`refreshToken=undefined`, `null`, пусто) — не refresh token: иначе сессия по одному
      // accessToken приняла бы его за продлеваемую и осталась без таймера до `exp`, а мусор
      // попал бы в localStorage. Фильтр тот же, что у сервера (server-auth)
      // Сам мусорный cookie удаляем (атрибуты те же, что у deleteCookie в authStore): middleware
      // считает сессией любое значение refreshToken. accessToken не трогаем — сессия по нему живёт
      const cookieRefreshToken = readCookie('refreshToken');
      if (isGarbageTokenValue(cookieRefreshToken)) {
        if (cookieRefreshToken !== null) {
          document.cookie = 'refreshToken=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/;';
        }
        return null;
      }
      try {
        localStorage.setItem('refreshToken', cookieRefreshToken as string);
      } catch {
        // Уже предупредили выше: хранилище недоступно, живём на cookie.
      }
      return cookieRefreshToken;
    }

    /**
     * Восстановление сессии с retry logic.
     *
     * Без refresh token (`null`) сессия держится только на действующем accessToken из cookie:
     * профиль и остальные запросы идут с Bearer, продления нет — на 401 api-client разлогинит,
     * не вызывая /auth/refresh/.
     */
    async function restoreSession(refreshToken: string | null, retries = 3) {
      // Гидрируем accessToken из cookie ДО запроса профиля, чтобы axios
      // мог отправить Authorization-заголовок и не зависеть от Django session.
      // Если cookie нет, явный refresh ниже синхронизирует store.
      const cookieAccessToken = readCookie('accessToken');
      if (cookieAccessToken && refreshToken) {
        setTokens(cookieAccessToken, refreshToken);
      } else if (cookieAccessToken) {
        setAccessToken(cookieAccessToken);
        setAccessOnlyToken(cookieAccessToken);
      }

      // Сессия, начавшая восстановление, кончилась, пока шёл запрос: выход по таймеру `exp`
      // или по 401 обнулил accessToken. Поздний ответ профиля не должен вернуть в стор
      // пользователя уже вышедшей сессии. Ротация в интерцепторе токен не обнуляет
      const startedWithAccessToken = useAuthStore.getState().accessToken !== null;
      const sessionEnded = () =>
        startedWithAccessToken && useAuthStore.getState().accessToken === null;

      // Попытка восстановить сессию
      for (let attempt = 0; attempt < retries; attempt++) {
        if (sessionEnded()) return;
        try {
          // AC 2.2: Вызов /auth/me/ для получения user данных.
          // skipAuthWait: запросы детей ждут именно этой инициализации.
          const response = await apiClient.get<User>('/users/profile/', { skipAuthWait: true });

          if (sessionEnded()) {
            console.warn('Профиль пришёл после выхода из сессии и не применён');
            return;
          }

          // AC 2.3: Обновляем authStore при успехе
          setUser(response.data);

          // Если accessToken cookie не было (сценарий когда профиль ответил
          // через Django SessionAuthentication), store всё ещё с
          // isAuthenticated=false. Делаем явный refresh, чтобы получить
          // свежий access token и установить isAuthenticated=true.
          //
          // Профиль мог ответить и после refresh в интерцепторе api-client (сессии Django нет,
          // первый ответ 401): тогда токены в store уже новые, а прежний refresh token после
          // ротации в blacklist — повторный refresh с ним разлогинил бы покупателя.
          if (refreshToken && !useAuthStore.getState().accessToken) {
            const currentRefreshToken = readRefreshToken() ?? refreshToken;
            try {
              // Используем raw axios (без interceptors), чтобы не словить
              // рекурсивный 401 → refresh → retry того же /auth/refresh/.
              const { data } = await axios.post<{ access: string; refresh?: string }>(
                `${API_URL_PUBLIC}/auth/refresh/`,
                { refresh: currentRefreshToken },
                { withCredentials: true }
              );
              const newRefresh = data.refresh || currentRefreshToken;
              setTokens(data.access, newRefresh);
            } catch (refreshErr) {
              // Если refresh упал — выходим, чтобы показать гостевой UI вместо
              // зависшего состояния "залогинен по cookie, но store пустой".
              // Причина 'expired' — только если backend отверг токен (401), не при сбое сети и 5xx
              console.warn('Failed to refresh tokens during init:', refreshErr);
              const refreshRejected =
                axios.isAxiosError(refreshErr) && refreshErr.response?.status === 401;
              logout(true, refreshRejected ? 'expired' : undefined);
              return;
            }
          }

          // Сессия успешно восстановлена
          return;
        } catch (error: unknown) {
          const err = error as { response?: { status?: number } };

          // AC 2.4: Logout при 401/403 (токен истек)
          if (err.response?.status === 401 || err.response?.status === 403) {
            console.warn('Session expired:', error);
            // 401 пришёл уже после попытки refresh в api-client: токены невалидны (или
            // пользователя больше нет), серверный logout получил бы тот же 401.
            logout(err.response?.status === 401);
            return;
          }

          // Network error - retry с exponential backoff
          if (attempt < retries - 1) {
            const delay = Math.pow(2, attempt) * 1000; // 1s, 2s, 4s
            console.warn(
              `Auth initialization failed (attempt ${attempt + 1}/${retries}), retrying in ${delay}ms...`
            );
            await new Promise(resolve => setTimeout(resolve, delay));
          } else {
            // Все попытки исчерпаны (сетевая ошибка, не 401/403)
            // НЕ вызываем logout() - сохраняем токены для повторных попыток,
            // чтобы временная недоступность бэкенда не приводила к потере сессии
            console.warn('Auth initialization failed after retries (network error):', error);
          }
        }
      }
    }

    async function initializeAuth() {
      try {
        const refreshToken = readRefreshToken();
        const cookieAccessToken = readCookie('accessToken');

        // Нет ни refresh token, ни действующего accessToken — пользователь не залогинен,
        // запросам ждать нечего. Просроченный или нечитаемый accessToken без refresh token
        // не продлить: профиль по нему ответил бы 401
        if (!refreshToken && !isUsableAccessToken(cookieAccessToken)) {
          // Читаемый, но уже негодный accessToken: сессия по нему могла кончиться между
          // серверным рендером и гидрацией (токен пересёк `exp` − 30 с). Сервер тогда отрисовал
          // страницу по Bearer — с ценой роли, а корзина уже анонимна. Таймера до `exp` не будет,
          // поэтому выходим сразу: cookie удаляется (повторного обновления не случится), и
          // страница перерисовывается гостем. Мусор сервер не отправлял — перерисовывать нечего
          if (getAccessTokenExpiresAt(cookieAccessToken) !== null) {
            await logout(true);
            routerRef.current.refresh();
          }
          return;
        }

        // Синхронно, до первых запросов детей (см. комментарий к useLayoutEffect)
        release = holdUntilAuthReady();
        // Сессия кончилась, пока шло восстановление (выход по `exp` при ещё идущем профиле, 401):
        // запросы детей уходят гостем сразу, не дожидаясь запоздалого профиля, — restoreSession
        // его не применит (sessionEnded). Ротация в интерцепторе accessToken не обнуляет
        const unsubscribe = useAuthStore.subscribe((state, prev) => {
          if (prev.accessToken === null || state.accessToken !== null) return;
          release?.();
          setIsInitialized(true);
          setIsLoading(false);
        });
        try {
          await restoreSession(refreshToken);
        } finally {
          unsubscribe();
        }
      } catch (error) {
        // Любое исключение (например, заблокированное хранилище в setTokens)
        // не должно оставить приложение в вечной инициализации — работаем как гость.
        console.warn('Auth initialization failed:', error);
      } finally {
        release?.();
        setIsInitialized(true);
        setIsLoading(false);
      }
    }

    void initializeAuth();
  }, [setUser, setTokens, setAccessToken, logout, getRefreshToken]);

  // Конец сессии access-only: продлить её нечем, поэтому за 30 с до `exp` — выход (тот же запас,
  // с которым токен перестаёт быть годным для сервера). Выход по таймеру, по 401 в api-client или
  // по кнопке — router.refresh(): серверные компоненты, отрисованные по Bearer (цена роли),
  // перерисуются гостем, иначе на странице осталась бы цена роли при анонимной корзине.
  // Сессия перестаёт быть access-only и при новых токенах (вход): тогда таймера больше нет.
  useEffect(() => {
    if (!accessOnlyToken) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleExpiry = () => {
      const usableUntil = getAccessTokenUsableUntil(accessOnlyToken);
      if (usableUntil === null || usableUntil <= Date.now()) {
        void logout(true);
        return;
      }
      // exp дальше предела setTimeout — перепланируем, когда предел истечёт
      timer = setTimeout(scheduleExpiry, Math.min(usableUntil - Date.now(), MAX_TIMER_DELAY_MS));
    };

    const unsubscribe = useAuthStore.subscribe((state, prev) => {
      if (state.accessToken === accessOnlyToken) return;
      setAccessOnlyToken(null);
      if (prev.isAuthenticated && !state.isAuthenticated) {
        router.refresh();
      }
    });

    // Сессия могла кончиться раньше подписки (401 профиля до коммита эффекта)
    if (useAuthStore.getState().accessToken !== accessOnlyToken) {
      unsubscribe();
      setAccessOnlyToken(null);
      if (!useAuthStore.getState().isAuthenticated) router.refresh();
      return;
    }

    scheduleExpiry();

    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [accessOnlyToken, logout, router]);

  const value = useMemo(() => ({ isInitialized, isLoading }), [isInitialized, isLoading]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * useAuth hook - доступ к auth context
 */
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
};
