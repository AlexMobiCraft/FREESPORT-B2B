import { useAuthStore } from '@/stores/authStore';
import { isGarbageTokenValue, isUsableAccessToken } from '@/utils/accessToken';

/**
 * Значение cookie по имени без декодирования: токены JWT кодирования не требуют; `null`, если
 * cookie нет. Cookie разбирается по парам `имя=значение`, а не регэкспом: так значение берётся
 * целиком и проверяется тем же фильтром мусора, что и у сервера.
 */
function readCookieValue(name: string): string | null {
  for (const pair of document.cookie.split(';')) {
    const separator = pair.indexOf('=');
    if (separator === -1) continue;
    if (pair.slice(0, separator).trim() === name) return pair.slice(separator + 1).trim();
  }
  return null;
}

/** Что из сессии сохранено в браузере: refresh-токен и cookie `accessToken` как есть. */
export interface StoredSessionState {
  /**
   * Refresh-токен в localStorage или в cookie. Мусор (`undefined`, `null`, пустая строка) —
   * не refresh-токен: тот же фильтр, что у AuthProvider, который такую cookie удаляет и ведёт
   * сессию по одному accessToken
   */
  hasRefreshToken: boolean;
  /** Значение cookie `accessToken` без проверки годности; `null`, если cookie нет */
  accessToken: string | null;
}

/**
 * Снимок сохранённой сессии браузера. Только для клиента.
 */
export function readStoredSessionState(): StoredSessionState {
  let hasRefreshToken = false;
  try {
    hasRefreshToken = !isGarbageTokenValue(useAuthStore.getState().getRefreshToken());
  } catch {
    // Заблокированное хранилище — остаётся cookie
  }
  if (!hasRefreshToken) {
    hasRefreshToken = !isGarbageTokenValue(readCookieValue('refreshToken'));
  }
  return { hasRefreshToken, accessToken: readCookieValue('accessToken') };
}

/**
 * Есть ли у браузера сохранённая сессия: refresh-токен в localStorage или в cookie либо
 * действующий cookie `accessToken` (сессия без refresh-токена держится до его `exp`).
 * Признак тот же, по которому AuthProvider начинает восстановление сессии.
 *
 * Только для клиента. Серверные выдачи каталога и страницы товара получены анонимно:
 * пользователю с сессией нужны цены его роли, поэтому их перезапрашивают.
 */
export const hasStoredSession = (): boolean => {
  const { hasRefreshToken, accessToken } = readStoredSessionState();
  return hasRefreshToken || isUsableAccessToken(accessToken);
};
