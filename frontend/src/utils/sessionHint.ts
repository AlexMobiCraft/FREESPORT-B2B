/**
 * Признак сессии верифицированного B2B-клиента в этом браузере (`localStorage`).
 *
 * `'active'` пишет `setUser` для верифицированного B2B-клиента, `'expired'` — выход по
 * отвергнутому refresh-токену (401 на `/auth/refresh/`). По `'expired'` баннер
 * `SessionExpiredBanner` предлагает войти снова.
 *
 * Признак живёт в `localStorage`, а не в store: клиент, вернувшийся после истечения
 * refresh-токена, разлогинивается раньше, чем профиль сообщит роль, — признак записан
 * ещё в прошлом визите.
 *
 * Заблокированное хранилище бросает на любом обращении: каждое обращение в `try/catch`,
 * чтение тогда даёт `null` (баннера нет), запись и удаление молча пропускаются.
 */

export const SESSION_HINT_KEY = 'fs_b2b_session_hint';

export type SessionHint = 'active' | 'expired';

/** Признак или `null`: нет признака, чужое значение, сервер или недоступное хранилище. */
export function readSessionHint(): SessionHint | null {
  if (typeof window === 'undefined') return null;
  try {
    const value = window.localStorage.getItem(SESSION_HINT_KEY);
    return value === 'active' || value === 'expired' ? value : null;
  } catch {
    return null;
  }
}

export function writeSessionHint(value: SessionHint): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SESSION_HINT_KEY, value);
  } catch {
    // Хранилище недоступно — признака не будет, баннер не покажется
  }
}

export function clearSessionHint(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(SESSION_HINT_KEY);
  } catch {
    // Хранилище недоступно — удалять нечего
  }
}
