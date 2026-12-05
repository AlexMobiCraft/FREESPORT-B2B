/**
 * Подключение баннера «Сессия истекла» в layout тем.
 *
 * Баннер стоит в `(blue)/layout.tsx` над шапкой. В `(electric)/layout.tsx` его нет:
 * фиксированная шапка ElectricHeader накрыла бы полосу в потоке страницы.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BlueLayout from '../layout';
import ElectricLayout from '../../(electric)/layout';
import { useAuthStore } from '@/stores/authStore';

vi.mock('@/components/layout/Header', () => ({ default: () => <header>Шапка</header> }));
vi.mock('@/components/layout/Footer', () => ({ default: () => <footer>Подвал</footer> }));
vi.mock('@/components/layout/ElectricHeader', () => ({ default: () => <header>Шапка</header> }));
vi.mock('@/components/layout/ElectricFooter', () => ({ default: () => <footer>Подвал</footer> }));

vi.mock('@/providers/AuthProvider', () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

// Не главная: на `/` LayoutWrapper рендерит страницу без шапки
vi.mock('next/navigation', async importOriginal => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  usePathname: () => '/catalog',
}));

const HINT = 'fs_b2b_session_hint';
const TEXT = 'Сессия истекла. Войдите снова, чтобы видеть ваши цены и условия.';

describe('Баннер «Сессия истекла» в layout тем', () => {
  beforeEach(() => {
    localStorage.setItem(HINT, 'expired');
    useAuthStore.setState({
      accessToken: null,
      user: null,
      isAuthenticated: false,
      sessionExpired: false,
    });
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('BlueLayout: баннер с role="status" перед шапкой', () => {
    render(
      <BlueLayout>
        <div>Страница</div>
      </BlueLayout>
    );

    const banner = screen.getByRole('status');
    expect(banner).toHaveTextContent(TEXT);
    const header = screen.getByRole('banner');
    expect(banner.compareDocumentPosition(header) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('ElectricLayout: баннера нет при том же признаке', () => {
    render(
      <ElectricLayout>
        <div>Страница</div>
      </ElectricLayout>
    );

    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.queryByText(TEXT)).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
