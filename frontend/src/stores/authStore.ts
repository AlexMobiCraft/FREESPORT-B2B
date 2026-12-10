/**
 * Auth Store - управление аутентификацией и пользователем
 *
 * @security
 * - Access token хранится ТОЛЬКО в memory (Zustand store)
 * - Refresh token хранится в localStorage И cookies (для middleware)
 * - Tokens очищаются при logout
 */

import { create } from 'zustand';
import { devtoolsInDev } from './devtoolsInDev';
import type { User } from '@/types/api';
import { clearSessionHint, readSessionHint, writeSessionHint } from '@/utils/sessionHint';

/**
 * Утилита для установки cookie (для синхронизации с middleware)
 */
function setCookie(name: string, value: string, days: number = 30) {
  const expires = new Date();
  expires.setTime(expires.getTime() + days * 24 * 60 * 60 * 1000);
  document.cookie = `${name}=${value};expires=${expires.toUTCString()};path=/;SameSite=Lax`;
}

/**
 * Утилита для удаления cookie
 */
function deleteCookie(name: string) {
  document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/;`;
}

/**
 * Причина выхода. `'expired'` — backend отверг refresh-токен (401 на `/auth/refresh/`):
 * если в браузере работал верифицированный B2B-клиент, показывается баннер «Сессия истекла».
 */
export type LogoutReason = 'expired';

const B2B_ROLES: Array<User['role']> = [
  'wholesale_level1',
  'wholesale_level2',
  'wholesale_level3',
  'wholesale_level4',
  'trainer',
  'federation_rep',
  'vip',
  'special_price',
  'dealer',
  'admin',
];

/**
 * Верифицированный B2B-клиент: роль из B2B_ROLES и `is_verified === true`.
 * Story 29.2: неверифицированные B2B-пользователи считаются розничными.
 */
export function isVerifiedB2B(user: User | null | undefined): boolean {
  return !!user && B2B_ROLES.includes(user.role) && user.is_verified === true;
}

interface AuthState {
  accessToken: string | null;
  user: User | null;
  isAuthenticated: boolean;
  /**
   * Сессию верифицированного B2B-клиента завершил отвергнутый refresh-токен — баннер
   * «Сессия истекла». После перезагрузки то же сообщает признак в localStorage (utils/sessionHint).
   */
  sessionExpired: boolean;

  // Actions
  setTokens: (access: string, refresh: string) => void;
  /**
   * Только access-токен, без refresh: сессия держится, пока он действителен, и не продлевается.
   * Cookie не трогает — токен из неё и взят (AuthProvider).
   */
  setAccessToken: (access: string) => void;
  setUser: (user: User) => void;
  logout: (skipServerLogout?: boolean, reason?: LogoutReason) => Promise<void>;
  /** Закрытие баннера «Сессия истекла»: признак удаляется, баннер больше не появится. */
  dismissSessionExpired: () => void;
  getRefreshToken: () => string | null;
}

export const useAuthStore = create<AuthState>()(
  devtoolsInDev(
    set => ({
      accessToken: null,
      user: null,
      isAuthenticated: false,
      sessionExpired: false,

      setTokens: (access: string, refresh: string) => {
        // Refresh token в localStorage для persistence
        localStorage.setItem('refreshToken', refresh);

        /**
         * Cookie Sync Strategy (Story 28.4)
         *
         * WHY: Next.js Middleware runs on Edge Runtime и НЕ имеет доступа к localStorage.
         * Для проверки аутентификации на protected routes middleware нужен доступ к
         * refresh token через cookies.
         *
         * IMPLEMENTATION:
         * - localStorage: Primary storage для client-side JavaScript
         * - Cookie: Fallback для Edge Runtime middleware (читается через request.cookies)
         * - Оба синхронизируются при login/logout для консистентности
         *
         * SECURITY:
         * - Cookie НЕ HttpOnly (доступен JS), т.к. middleware - это только UX improvement
         * - Реальная валидация токенов происходит на backend при каждом API request
         * - SameSite=Lax для CSRF protection
         */
        setCookie('refreshToken', refresh, 30);
        // Story 16.2: Access token в cookies для SSR
        setCookie('accessToken', access, 30);

        // Access token ТОЛЬКО в memory
        set({
          accessToken: access,
          isAuthenticated: true,
        });
      },

      setAccessToken: (access: string) => {
        set({
          accessToken: access,
          isAuthenticated: true,
        });
      },

      setUser: (user: User) => {
        // Признак сессии — только у верифицированного B2B-клиента; у любого другого он снимается
        if (isVerifiedB2B(user)) {
          writeSessionHint('active');
        } else {
          clearSessionHint();
        }
        set({ user, sessionExpired: false });
      },

      /**
       * Выход из системы с инвалидацией токена на сервере
       * Story 31.2 - AC 5, 6: Async logout с вызовом backend API
       *
       * @param skipServerLogout - Если true, пропускает попытку выхода на сервере.
       * Используется когда известно, что токены уже невалидны (например, при ответе 401),
       * чтобы избежать бесконечного цикла запросов.
       * @param reason - `'expired'`: backend отверг refresh-токен (только с `skipServerLogout`).
       *
       * Признак сессии B2B (utils/sessionHint):
       * - `logout(true, 'expired')` — признак, если был, становится `'expired'`, `sessionExpired = true`.
       *   Синхронно, до первого `await`: при выходе кнопкой вложенный выход из интерцептора
       *   (401 на refresh во время `logoutFromServer`) отрабатывает раньше внешнего;
       * - `logout(true)` без причины — признак и `sessionExpired` не меняются;
       * - `logout()` без skip — признак удаляется всегда, после попытки `logoutFromServer`,
       *   `sessionExpired = false`.
       *
       * Локальный список корзины очищается при любых аргументах: гость не должен видеть
       * позиции прежнего пользователя (страница товара, счётчик шапки).
       *
       * Fail-safe: Локальная очистка ВСЕГДА происходит, даже при ошибке API
       * и при недоступном localStorage: сессия по одному accessToken хранилища не требует,
       * и выход из неё не должен обрываться до удаления cookie и сброса стора
       */
      logout: async (skipServerLogout?: boolean, reason?: LogoutReason) => {
        let sessionExpired: boolean | undefined;
        if (skipServerLogout && reason === 'expired' && readSessionHint() !== null) {
          writeSessionHint('expired');
          sessionExpired = true;
        }

        let refreshToken: string | null = null;
        try {
          refreshToken = localStorage.getItem('refreshToken');
        } catch (storageError) {
          console.warn('localStorage недоступен при выходе:', storageError);
        }

        // Попытка инвалидировать токен на сервере
        if (refreshToken && !skipServerLogout) {
          try {
            // Динамический импорт для избежания circular dependency
            const { default: authService } = await import('../services/authService');
            await authService.logoutFromServer(refreshToken);
          } catch (error) {
            // Fail-safe: логируем ошибку, но продолжаем локальную очистку
            console.error('Server logout failed, proceeding with local cleanup:', error);
          }
        }

        // Выход кнопкой: признак снимается, даже когда refresh-токена нет и запроса не было
        if (!skipServerLogout) {
          clearSessionHint();
          sessionExpired = false;
        }

        // Локальная очистка ВСЕГДА выполняется (fail-safe)
        try {
          localStorage.removeItem('refreshToken');
        } catch {
          // Хранилище недоступно — удалить из него нельзя; cookie и стор чистим всё равно
        }
        deleteCookie('refreshToken');
        deleteCookie('accessToken');
        set({
          accessToken: null,
          user: null,
          isAuthenticated: false,
          ...(sessionExpired === undefined ? {} : { sessionExpired }),
        });

        // Динамический импорт: cartStore через cartService и api-client зависит от этого стора
        try {
          const { useCartStore } = await import('./cartStore');
          useCartStore.getState().clearCartLocal();
        } catch (error) {
          console.error('Не удалось очистить корзину при выходе:', error);
        }

        // Состояние оформления прежнего пользователя (ошибка, список проблемных позиций
        // корзины) не должно достаться следующему, вошедшему в той же вкладке.
        // Динамический импорт — как для authService: orderStore через api-client
        // зависит от этого стора.
        try {
          const { useOrderStore } = await import('./orderStore');
          useOrderStore.getState().clearOrder();
        } catch (error) {
          console.error('Не удалось сбросить состояние оформления при выходе:', error);
        }
      },

      dismissSessionExpired: () => {
        clearSessionHint();
        set({ sessionExpired: false });
      },

      getRefreshToken: () => {
        const token = localStorage.getItem('refreshToken');
        // Fix: фильтруем невалидные значения, которые могли попасть ранее
        if (!token || token === 'undefined' || token === 'null' || token.trim() === '') {
          return null;
        }
        return token;
      },
    }),
    { name: 'AuthStore' }
  )
);

export const authSelectors = {
  /**
   * Возвращает актуальный флаг аутентификации пользователя
   */
  useIsAuthenticated: () => useAuthStore(state => state.isAuthenticated),
  /**
   * Возвращает текущего пользователя из стора
   */
  useUser: () => useAuthStore(state => state.user),
  /**
   * Определяет, относится ли пользователь к B2B сегменту
   */
  useIsB2BUser: () => useAuthStore(state => isVerifiedB2B(state.user)),
};
