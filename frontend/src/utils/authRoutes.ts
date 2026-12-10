/**
 * Базы auth-маршрутов приложения — один список для `middleware.ts`, `isSafeRedirectUrl`
 * и `SessionExpiredBanner`.
 *
 * Здесь только состав. Сопоставление у каждого потребителя своё: middleware — голым
 * `startsWith`, `isSafeRedirectUrl` и баннер — по границе сегмента (путь равен базе или
 * начинается с `база/`).
 *
 * Модуль исполняется и в edge-runtime `middleware.ts`: без обращений к DOM.
 */
export const AUTH_ROUTE_BASES = [
  '/login',
  '/register',
  '/b2b-register',
  '/password-reset',
] as const;
