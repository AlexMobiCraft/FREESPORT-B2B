import { cookies } from 'next/headers';
import type { UserRole } from '@/utils/pricing';
import { isGarbageTokenValue, isUsableAccessToken } from '@/utils/accessToken';
import { describeRequestError } from '@/utils/requestErrorSummary';

/** Заголовки одного способа авторизации серверного запроса к backend. */
export type ServerAuthHeaders = Record<string, string>;

export interface ServerAuthCandidates {
  /**
   * Способы авторизации по порядку: Bearer из годного `accessToken`, затем `Cookie: sessionid`.
   * Каждый кандидат — ровно один заголовок: Bearer и sessionid в одном запросе не шлём,
   * DRF первым проверяет JWT и на плохой токен отвечает 401, не глядя на сессию.
   * Анонимный запрос — после всех кандидатов, его вызывающий делает сам.
   */
  candidates: ServerAuthHeaders[];
  /**
   * У браузера есть cookie `refreshToken` (не мусор): клиент восстановит сессию сам,
   * поэтому анонимную серверную выдачу ему показывать рано.
   */
  hasRefreshCookie: boolean;
}

// Проверка годности токена общая с браузером (AuthProvider), см. utils/accessToken
export { isUsableAccessToken };

/**
 * Способы авторизации серверного запроса из cookie браузера: цепочка
 * «непросроченный `accessToken` как Bearer → `sessionid` → аноним».
 *
 * Сессия Django живёт 14 дней с последнего ввода пароля, а JWT продлевается ротацией
 * бесконечно: только по `sessionid` сервер терял B2B-клиента и показывал ему розницу.
 */
export async function getServerAuthCandidates(): Promise<ServerAuthCandidates> {
  const cookieStore = await cookies();
  const accessToken = cookieStore.get('accessToken')?.value;
  const sessionId = cookieStore.get('sessionid')?.value;
  const refreshToken = cookieStore.get('refreshToken')?.value;

  const candidates: ServerAuthHeaders[] = [];
  if (isUsableAccessToken(accessToken)) {
    candidates.push({ Authorization: `Bearer ${accessToken}` });
  }
  if (sessionId) {
    candidates.push({ Cookie: `sessionid=${sessionId}` });
  }

  return { candidates, hasRefreshCookie: !isGarbageTokenValue(refreshToken) };
}

const VALID_ROLES: UserRole[] = [
  'retail',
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
  'unregistered',
  'guest',
];

/**
 * Роль пользователя из профиля backend по одному кандидату из getServerAuthCandidates.
 * Без заголовков, при ошибке ответа (401, 403, 500) и сбое сети — 'guest'.
 */
export async function getUserRole(headers?: ServerAuthHeaders): Promise<UserRole> {
  if (!headers || Object.keys(headers).length === 0) {
    return 'guest';
  }

  try {
    // Для SSR в Docker используем внутренний URL backend
    // INTERNAL_API_URL - для серверных запросов внутри Docker network
    const apiUrl =
      process.env.INTERNAL_API_URL || process.env.NEXT_PUBLIC_API_URL || 'http://backend:8000';
    const response = await fetch(`${apiUrl}/api/v1/users/profile/`, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      cache: 'no-store', // Не кэшируем профиль для актуальности роли
    });

    if (!response.ok) {
      return 'guest';
    }

    const profile = await response.json();
    const role = profile.role as UserRole;

    // Неизвестная роль → retail: каждая новая роль обязана быть в списке
    return VALID_ROLES.includes(role) ? role : 'retail';
  } catch {
    // При любой ошибке сети возвращаем guest (не логируем для чистоты консоли)
    return 'guest';
  }
}

/**
 * Безопасная для серверного лога сводка ошибки запроса к backend: статус, код, метод, путь и
 * сообщение. Сама ошибка Axios в лог не идёт — в её `config.headers` лежат кандидаты
 * авторизации (`Authorization: Bearer …`, `Cookie: sessionid=…`), и `console.error(error)`
 * записал бы действующий JWT или сессию в лог контейнера. Та же сводка, что у браузера
 * (utils/requestErrorSummary).
 */
export const describeServerRequestError = describeRequestError;
