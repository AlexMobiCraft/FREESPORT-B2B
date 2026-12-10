/**
 * Годность `accessToken` из cookie — общая проверка сервера (server-auth) и браузера
 * (AuthProvider). Подпись не проверяется: это делает backend.
 *
 * Модуль без зависимостей от Node и Next: декодирует через `atob` и `TextDecoder`, которые
 * есть и в браузере, и в Node.
 */

/** Запас до `exp`: токен, который истечёт за время запроса, не отправляем. */
const ACCESS_TOKEN_EXP_MARGIN_MS = 30_000;

/** Три сегмента base64url — форма JWT. Проверяется до декодирования, см. isUsableAccessToken. */
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Мусор, который попадал в cookie из `setCookie(name, undefined)` и подобного. */
export function isGarbageTokenValue(value: string | null | undefined): boolean {
  if (value === undefined || value === null) return true;
  const trimmed = value.trim();
  return trimmed === '' || trimmed === 'undefined' || trimmed === 'null';
}

/**
 * Длина сегмента base64url без выравнивания: остаток 1 от деления на 4 невозможен —
 * один символ несёт 6 бит, меньше байта. Такой токен испорчен (обрезан), backend его не примет.
 */
function hasPossibleBase64UrlLength(segment: string): boolean {
  return segment.length % 4 !== 1;
}

/** base64url → строка UTF-8; на недопустимом UTF-8 бросает. */
function decodeBase64UrlSegment(segment: string): string {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Момент `exp` действующего по форме `accessToken` в миллисекундах эпохи: не мусор, форма JWT,
 * длина каждого сегмента возможна для base64url, payload — JSON с конечным числовым `exp`.
 * Иначе `null`. Запас до `exp` не учитывается — это делает isUsableAccessToken.
 *
 * Форму проверяет регэксп по всей строке: декодеры base64 молча пропускают недопустимые
 * символы, и без регэкспа кириллица в подписи дошла бы до заголовка, а Node бросил бы
 * TypeError на недопустимых символах заголовка — страница ответила бы 404.
 */
export function getAccessTokenExpiresAt(token: string | null | undefined): number | null {
  if (isGarbageTokenValue(token) || !JWT_SHAPE.test(token as string)) return null;

  const segments = (token as string).split('.');
  if (!segments.every(hasPossibleBase64UrlLength)) return null;

  try {
    const payload: unknown = JSON.parse(decodeBase64UrlSegment(segments[1]));
    if (typeof payload !== 'object' || payload === null) return null;
    const exp = (payload as { exp?: unknown }).exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp)) return null;
    return exp * 1000;
  } catch {
    return null;
  }
}

/**
 * Момент, с которого `accessToken` больше не годен (`exp` минус запас 30 с), в миллисекундах
 * эпохи; `null` для нечитаемого токена. По нему AuthProvider завершает сессию без refresh token.
 */
export function getAccessTokenUsableUntil(token: string | null | undefined): number | null {
  const expiresAt = getAccessTokenExpiresAt(token);
  return expiresAt === null ? null : expiresAt - ACCESS_TOKEN_EXP_MARGIN_MS;
}

/**
 * Годен ли `accessToken` для `Authorization: Bearer …`: читается (getAccessTokenExpiresAt)
 * и до `exp` больше 30 с.
 */
export function isUsableAccessToken(
  token: string | null | undefined,
  now: number = Date.now()
): boolean {
  const usableUntil = getAccessTokenUsableUntil(token);
  return usableUntil !== null && usableUntil > now;
}
