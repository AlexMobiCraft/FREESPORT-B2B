/**
 * Axios API Client - централизованная конфигурация для всех API запросов
 *
 * Features:
 * - Автоматическое добавление JWT токенов
 * - Refresh token flow с очередью concurrent requests
 * - Retry logic для network/server errors (кроме запросов, меняющих корзину)
 * - Exponential backoff
 */

import axios, {
  AxiosError,
  AxiosRequestConfig,
  InternalAxiosRequestConfig,
  AxiosResponse,
} from 'axios';
import { useAuthStore } from '@/stores/authStore';
import { waitForAuthReady } from '@/services/authReadyGate';

declare module 'axios' {
  interface AxiosRequestConfig {
    skipAuth?: boolean;
    /** Не ждать восстановления сессии — для запросов самой инициализации (AuthProvider) */
    skipAuthWait?: boolean;
  }

  interface InternalAxiosRequestConfig {
    skipAuth?: boolean;
    skipAuthWait?: boolean;
  }
}

// Конфигурация из environment variables
// Для SSR используем внутренний URL (внутри Docker сети), для браузера - публичный
// INTERNAL_API_URL - серверная переменная (без NEXT_PUBLIC_ префикса), доступна в runtime
// NEXT_PUBLIC_API_URL - клиентская переменная, встраивается при сборке
//
// Последнее звено серверной цепочки — публичный адрес, а не localhost:8001. На этапе
// `next build` INTERNAL_API_URL нет (он задан только в рантайме компоуза, а образ
// собирается в CI, где backend недоступен). С заглушкой localhost:8001 запрос падал, и
// ISR-страницы вмораживали в пререндер пустые данные — блок брендов на /home пропадал
// после каждого релиза до первой ревалидации. Та же цепочка — в sitemap.ts и catalog/page.tsx.
const isServer = typeof window === 'undefined';
export const API_URL_PUBLIC = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8001/api/v1';
const API_URL_INTERNAL = process.env.INTERNAL_API_URL
  ? `${process.env.INTERNAL_API_URL}/api/v1`
  : process.env.NEXT_PUBLIC_API_URL_INTERNAL || API_URL_PUBLIC;
const API_URL = isServer ? API_URL_INTERNAL : API_URL_PUBLIC;
const API_TIMEOUT = parseInt(process.env.NEXT_PUBLIC_API_TIMEOUT || '30000');

// Create axios instance
const apiClient = axios.create({
  baseURL: API_URL,
  timeout: API_TIMEOUT,
  headers: {
    'Content-Type': 'application/json',
  },
  // ВАЖНО: withCredentials включает отправку cookies (sessionid) для гостевых корзин
  withCredentials: true,
});

// State для refresh token handling (предотвращение race conditions)
let isRefreshing = false;
let failedQueue: Array<{ resolve: (value?: unknown) => void; reject: (reason?: unknown) => void }> =
  [];

/**
 * Обрабатывает очередь запросов после refresh token
 */
const processQueue = (error: unknown, token: string | null = null) => {
  failedQueue.forEach(prom => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

/**
 * Retry helper с exponential backoff
 */
const retryRequest = async (config: AxiosRequestConfig, retryCount = 0): Promise<AxiosResponse> => {
  try {
    // Ensure baseURL is preserved for retry requests (fixes ECONNREFUSED in Docker SSR)
    const retryConfig: AxiosRequestConfig = {
      ...config,
      baseURL: config.baseURL || API_URL,
    };
    return await axios(retryConfig);
  } catch (error) {
    const axiosError = error as AxiosError;
    const shouldRetry =
      retryCount < 3 &&
      (axiosError.code === 'ECONNREFUSED' ||
        axiosError.code === 'ETIMEDOUT' ||
        axiosError.code === 'ENOTFOUND' ||
        axiosError.response?.status === 500 ||
        axiosError.response?.status === 503);

    if (shouldRetry) {
      const delay = Math.pow(2, retryCount) * 1000; // 1s, 2s, 4s
      await new Promise(resolve => setTimeout(resolve, delay));
      return retryRequest(config, retryCount + 1);
    }

    throw error;
  }
};

/**
 * Request interceptor - добавляет JWT token в Authorization header
 */
apiClient.interceptors.request.use(
  async (config: InternalAxiosRequestConfig) => {
    if (config.skipAuth) {
      if (config.headers) delete config.headers.Authorization;
      return config;
    }

    // Пока AuthProvider восстанавливает сессию, запрос ждёт токен: иначе он уйдёт
    // анонимно и оптовик получит розничные цены (см. authReadyGate).
    if (!isServer && !config.skipAuthWait) {
      await waitForAuthReady();
    }

    const token = useAuthStore.getState().accessToken;
    // Fix: проверяем на строку "undefined", которая могла попасть из localStorage
    if (token && token !== 'undefined' && config.headers) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  error => Promise.reject(error)
);

/**
 * Response interceptor - обработка 401 ошибки с refresh token flow
 */
apiClient.interceptors.response.use(
  response => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as AxiosRequestConfig & { _retry?: boolean };

    // Handle 401 errors (unauthorized).
    // Только в браузере: на сервере refresh-токена в памяти процесса нет, а глобального
    // localStorage в Node нет вовсе — ветка падала после `isRefreshing = true`, флаг оставался
    // взведённым до перезапуска, и все следующие серверные 401 висели в очереди вместе с SSR.
    // Серверный 401 отдаётся вызывающему: он сам перебирает способы авторизации (server-auth).
    if (
      !isServer &&
      error.response?.status === 401 &&
      originalRequest &&
      !originalRequest.skipAuth &&
      !originalRequest._retry
    ) {
      // Если refresh уже в процессе - добавить в очередь
      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        })
          .then(token => {
            if (originalRequest.headers) {
              originalRequest.headers.Authorization = `Bearer ${token}`;
            }
            return apiClient(originalRequest);
          })
          .catch(err => Promise.reject(err));
      }

      originalRequest._retry = true;
      isRefreshing = true;

      // Флаг снимается в finally при любом исходе: исключение, оставившее его взведённым,
      // навсегда поставило бы все следующие 401 в очередь (так было при недоступном localStorage)
      try {
        let refreshToken: string | null = null;
        try {
          refreshToken = useAuthStore.getState().getRefreshToken();
        } catch (storageError) {
          // Хранилище недоступно: продлевать нечем, дальше — как без refresh token
          console.warn('localStorage недоступен при продлении сессии:', storageError);
        }

        // Fix: явно проверяем на строковое "undefined", которое могло попасть ранее
        if (!refreshToken || refreshToken === 'undefined') {
          // No valid refresh token - logout (skip server logout)
          void useAuthStore.getState().logout(true);
          processQueue(error, null);
          return Promise.reject(error);
        }

        try {
          // Call refresh endpoint (используем apiClient для корректного baseURL)
          // ВАЖНО: используем новый axios instance БЕЗ interceptors для избежания recursion
          const refreshAxios = axios.create({
            baseURL: API_URL,
            timeout: API_TIMEOUT,
          });
          const response = await refreshAxios.post<{ access: string; refresh?: string }>(
            '/auth/refresh/',
            {
              refresh: refreshToken,
            }
          );

          const { access, refresh: newRefreshToken } = response.data;

          // КРИТИЧЕСКОЕ ИСПРАВЛЕНИЕ: Backend использует ROTATE_REFRESH_TOKENS=True
          // Это означает что каждый refresh создаёт НОВЫЙ refresh token,
          // а старый попадает в blacklist. Мы ОБЯЗАНЫ сохранить новый refresh token!
          const tokenToStore = newRefreshToken || refreshToken;

          // Update access token in store
          useAuthStore.getState().setTokens(access, tokenToStore);

          // Process queued requests
          processQueue(null, access);

          // Retry original request
          if (originalRequest.headers) {
            originalRequest.headers.Authorization = `Bearer ${access}`;
          }
          return apiClient(originalRequest);
        } catch (refreshError) {
          // Refresh failed - logout (skip server logout to prevent loop).
          // Причина 'expired' — только если backend отверг токен (401): сетевая ошибка,
          // таймаут и 5xx не значат, что сессия истекла (баннер «Сессия истекла»)
          processQueue(refreshError, null);
          const refreshRejected =
            axios.isAxiosError(refreshError) && refreshError.response?.status === 401;
          void useAuthStore.getState().logout(true, refreshRejected ? 'expired' : undefined);
          return Promise.reject(refreshError);
        }
      } finally {
        isRefreshing = false;
      }
    }

    // Retry logic для network errors и server errors
    const shouldRetry =
      error.code === 'ECONNREFUSED' ||
      error.code === 'ETIMEDOUT' ||
      error.code === 'ENOTFOUND' ||
      error.response?.status === 500 ||
      error.response?.status === 503;

    // Запросы, меняющие корзину, не повторяются: клиент сразу узнаёт об отказе.
    // Сама корзина после этого не перечитывается — это дело вызывающего
    // (`cartStore` делает так для своих правок)
    const isCartMutation =
      originalRequest?.url?.startsWith('/cart/') && originalRequest.method?.toUpperCase() !== 'GET';

    if (shouldRetry && originalRequest && !originalRequest._retry && !isCartMutation) {
      return retryRequest(originalRequest);
    }

    return Promise.reject(error);
  }
);

export default apiClient;
