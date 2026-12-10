/**
 * Баннер «Сессия истекла»: видимость, скрытые маршруты, точка возврата, закрытие,
 * недоступный localStorage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { User } from '@/types/api';
import { useAuthStore } from '@/stores/authStore';
import SessionExpiredBanner, { isSessionBannerHiddenRoute } from '../SessionExpiredBanner';

const navigation = vi.hoisted(() => ({ pathname: '/' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => navigation.pathname,
  useSearchParams: () => new URLSearchParams(),
}));

const writeLoginReturnCookie = vi.hoisted(() => vi.fn());
vi.mock('@/utils/loginReturn', async importOriginal => ({
  ...(await importOriginal<typeof import('@/utils/loginReturn')>()),
  writeLoginReturnCookie,
}));

const HINT = 'fs_b2b_session_hint';
const TEXT = 'Сессия истекла. Войдите снова, чтобы видеть ваши цены и условия.';

const VIP: User = {
  id: 1,
  email: 'vip@example.com',
  first_name: 'Vip',
  last_name: 'Client',
  phone: '+79001234567',
  role: 'vip',
  is_verified: true,
};

function resetStore() {
  useAuthStore.setState({
    accessToken: null,
    user: null,
    isAuthenticated: false,
    sessionExpired: false,
  });
}

describe('SessionExpiredBanner', () => {
  beforeEach(() => {
    navigation.pathname = '/product/mjach-espado';
    localStorage.clear();
    resetStore();
    writeLoginReturnCookie.mockReset();
  });

  afterEach(() => {
    // Сначала размонтировать: сброс store при смонтированном баннере — обновление вне act
    cleanup();
    localStorage.clear();
    resetStore();
    window.history.replaceState({}, '', '/');
  });

  describe('видимость', () => {
    it('признак expired, гость — баннер с текстом, кнопками и role="status"', () => {
      localStorage.setItem(HINT, 'expired');

      render(<SessionExpiredBanner />);

      const banner = screen.getByRole('status');
      expect(banner).toHaveTextContent(TEXT);
      expect(screen.getByRole('link', { name: 'Войти' })).toHaveAttribute('href', '/login');
      expect(screen.getByRole('button', { name: 'Закрыть' })).toBeInTheDocument();
    });

    it('sessionExpired в store без признака — баннер есть', () => {
      useAuthStore.setState({ sessionExpired: true });

      render(<SessionExpiredBanner />);

      expect(screen.getByText(TEXT)).toBeInTheDocument();
    });

    it('признак active (сессия жива или сетевая ошибка) — баннера нет', () => {
      localStorage.setItem(HINT, 'active');

      const { container } = render(<SessionExpiredBanner />);

      expect(container).toBeEmptyDOMElement();
    });

    it('гость без признака (розница, неверифицированный B2B) — баннера нет', () => {
      const { container } = render(<SessionExpiredBanner />);

      expect(container).toBeEmptyDOMElement();
    });

    it('пользователь в store — баннера нет', () => {
      localStorage.setItem(HINT, 'expired');
      useAuthStore.setState({ user: VIP, sessionExpired: true });

      const { container } = render(<SessionExpiredBanner />);

      expect(container).toBeEmptyDOMElement();
    });

    it('появляется при выходе по отвергнутому refresh после монтирования', async () => {
      localStorage.setItem(HINT, 'active');
      render(<SessionExpiredBanner />);
      expect(screen.queryByText(TEXT)).not.toBeInTheDocument();

      await act(() => useAuthStore.getState().logout(true, 'expired'));

      expect(screen.getByText(TEXT)).toBeInTheDocument();
    });

    it('исчезает после входа (setUser)', () => {
      localStorage.setItem(HINT, 'expired');
      render(<SessionExpiredBanner />);
      expect(screen.getByText(TEXT)).toBeInTheDocument();

      act(() => useAuthStore.getState().setUser(VIP));

      expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
      expect(localStorage.getItem(HINT)).toBe('active');
    });
  });

  describe('скрытые маршруты', () => {
    it.each([
      '/login',
      '/register',
      '/b2b-register',
      '/password-reset',
      '/password-reset/confirm/abc/def',
      '/portal-link/confirm/token',
      '/checkout',
      '/checkout/success',
    ])('%s — баннер скрыт', pathname => {
      localStorage.setItem(HINT, 'expired');
      navigation.pathname = pathname;

      const { container } = render(<SessionExpiredBanner />);

      expect(container).toBeEmptyDOMElement();
    });

    it.each(['/registration-rules', '/checkout-info', '/catalog', '/profile', '/'])(
      '%s — баннер виден (граница сегмента)',
      pathname => {
        localStorage.setItem(HINT, 'expired');
        navigation.pathname = pathname;

        render(<SessionExpiredBanner />);

        expect(screen.getByText(TEXT)).toBeInTheDocument();
      }
    );

    it('isSessionBannerHiddenRoute: граница сегмента, null — не скрыт', () => {
      expect(isSessionBannerHiddenRoute('/checkout/success')).toBe(true);
      expect(isSessionBannerHiddenRoute('/registration-rules')).toBe(false);
      expect(isSessionBannerHiddenRoute('/login-foo')).toBe(false);
      expect(isSessionBannerHiddenRoute(null)).toBe(false);
    });
  });

  it('«Войти» пишет точку возврата: путь страницы с query', () => {
    localStorage.setItem(HINT, 'expired');
    window.history.replaceState({}, '', '/product/mjach-espado?size=42&color=red');

    render(<SessionExpiredBanner />);
    const link = screen.getByRole('link', { name: 'Войти' });
    // Переход не нужен — проверяем только запись точки возврата
    link.addEventListener('click', event => event.preventDefault());
    fireEvent.click(link);

    expect(writeLoginReturnCookie).toHaveBeenCalledWith('/product/mjach-espado?size=42&color=red');
  });

  it('закрытие крестиком удаляет признак, баннер не появляется снова', () => {
    localStorage.setItem(HINT, 'expired');
    useAuthStore.setState({ sessionExpired: true });

    const { unmount } = render(<SessionExpiredBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));

    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
    expect(localStorage.getItem(HINT)).toBeNull();
    expect(useAuthStore.getState().sessionExpired).toBe(false);

    // Перезагрузка: баннера нет
    unmount();
    const { container } = render(<SessionExpiredBanner />);
    expect(container).toBeEmptyDOMElement();
  });

  it('закрытие при баннере только по признаку (sessionExpired уже false)', () => {
    localStorage.setItem(HINT, 'expired');

    render(<SessionExpiredBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Закрыть' }));

    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
    expect(localStorage.getItem(HINT)).toBeNull();
  });

  it('localStorage бросает исключение — баннера нет, рендер без ошибок', () => {
    // mockRestore явно: vi.restoreAllMocks не снимает spyOn с localStorage
    const spy = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    });

    try {
      const { container } = render(<SessionExpiredBanner />);
      expect(container).toBeEmptyDOMElement();
    } finally {
      spy.mockRestore();
    }
  });
});
