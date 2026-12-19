'use client';

/**
 * Баннер «Сессия истекла» для верифицированного B2B-клиента, которого разлогинил
 * отвергнутый refresh-токен (401 на `/auth/refresh/`).
 *
 * Виден, когда: компонент смонтирован, пользователя в store нет, маршрут не скрытый и
 * либо в store `sessionExpired`, либо признак в localStorage — `'expired'` (utils/sessionHint).
 * Признак читается только после монтирования: сервер его не знает, и разметка до гидрации
 * одинакова у всех. Держится до входа или закрытия, перезагрузка его не снимает.
 *
 * Полоса в потоке страницы над шапкой, не `fixed`: внизу уже есть баннер cookie.
 * Подключается только в `(blue)/layout.tsx` — фиксированная шапка `(electric)` её накрыла бы.
 *
 * «Войти» ведёт на `/login` без query: точку возврата пишет cookie (стори 41.18, решение D3).
 * Адрес берётся из `window.location` в момент клика — `useSearchParams` в layout без
 * `<Suspense>` сломал бы ISR.
 */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { X } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { AUTH_ROUTE_BASES } from '@/utils/authRoutes';
import { writeLoginReturnCookie } from '@/utils/loginReturn';
import { readSessionHint, type SessionHint } from '@/utils/sessionHint';

const LOGIN_HREF = '/login';

/** Маршруты без баннера: вход и регистрация, привязка к порталу, оформление заказа. */
const HIDDEN_ROUTE_BASES: readonly string[] = [...AUTH_ROUTE_BASES, '/portal-link', '/checkout'];

/**
 * Скрыт ли баннер на маршруте. Сопоставление по границе сегмента, как в `isSafeRedirectUrl`:
 * `/checkout/success` скрыт, а CMS-страница `/registration-rules` — нет.
 */
export function isSessionBannerHiddenRoute(pathname: string | null): boolean {
  if (!pathname) return false;
  return HIDDEN_ROUTE_BASES.some(base => pathname === base || pathname.startsWith(`${base}/`));
}

export default function SessionExpiredBanner() {
  const pathname = usePathname();
  const user = useAuthStore(state => state.user);
  const sessionExpired = useAuthStore(state => state.sessionExpired);
  const dismissSessionExpired = useAuthStore(state => state.dismissSessionExpired);

  const [mounted, setMounted] = useState(false);
  const [hint, setHint] = useState<SessionHint | null>(null);

  // Признак меняют вход, выход и закрытие — перечитываем его вместе со store
  useEffect(() => {
    setHint(readSessionHint());
    setMounted(true);
  }, [user, sessionExpired]);

  const visible =
    mounted &&
    !user &&
    !isSessionBannerHiddenRoute(pathname) &&
    (sessionExpired || hint === 'expired');

  if (!visible) return null;

  const handleClose = () => {
    dismissSessionExpired();
    setHint(null);
  };

  return (
    <div role="status" className="border-b border-amber-200 bg-amber-50">
      <div className="container mx-auto flex items-center gap-3 px-4 py-2">
        <p className="flex-1 text-sm text-gray-900">
          Сессия истекла. Войдите снова, чтобы видеть ваши цены и условия.
        </p>
        <Link
          href={LOGIN_HREF}
          onClick={() => writeLoginReturnCookie(window.location.pathname + window.location.search)}
          className="shrink-0 rounded-[var(--radius-sm)] bg-primary px-4 py-1.5 text-sm font-medium text-text-inverse transition-colors hover:bg-primary-hover"
        >
          Войти
        </Link>
        <button
          type="button"
          onClick={handleClose}
          aria-label="Закрыть"
          className="shrink-0 rounded p-1 text-gray-500 transition-colors hover:bg-amber-100 hover:text-gray-900"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
