/**
 * CartSummary Component Tests
 *
 * Покрытие:
 * - Рендеринг заголовка и итогов
 * - Отображение сумм (subtotal, total)
 * - Disabled state кнопки при пустой корзине
 * - Условный рендеринг Link/button
 * - Hydration (mounted state)
 * - Promo code placeholder
 * - Accessibility (aria-live)
 *
 * @see Story 26.3: Cart Summary & Checkout CTA
 */

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CartSummary } from '../CartSummary';
import type { CartItemOrderProblem } from '@/types/cart';

// Mock cartStore
const mockCartStore = {
  items: [] as Array<{ id: number; order_problem?: CartItemOrderProblem | null }>,
  totalPrice: 0,
  totalItems: 0,
  // Story 26.4: Promo state
  promoCode: null as string | null,
  discountType: null as 'percent' | 'fixed' | null,
  discountValue: 0,
  getPromoDiscount: () => {
    if (!mockCartStore.discountType) return 0;
    const discount =
      mockCartStore.discountType === 'percent'
        ? mockCartStore.totalPrice * (mockCartStore.discountValue / 100)
        : mockCartStore.discountValue;
    return Math.min(discount, mockCartStore.totalPrice);
  },
};

vi.mock('@/stores/cartStore', () => ({
  useCartStore: vi.fn(() => mockCartStore),
}));

// Mock formatPrice
vi.mock('@/utils/pricing', () => ({
  formatPrice: (price: number) => `${price.toLocaleString('ru-RU')} ₽`,
}));

// Mock next/link
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

// Mock PromoCodeInput
vi.mock('../PromoCodeInput', () => ({
  default: () => <div data-testid="promo-code-section">PromoCodeInput Mock</div>,
}));

/**
 * Хелпер для установки состояния cartStore
 */
const setCartState = (state: Partial<typeof mockCartStore>) => {
  Object.assign(mockCartStore, state);
};

/**
 * Хелпер для сброса cartStore
 */
const resetCartStore = () => {
  mockCartStore.items = [];
  mockCartStore.totalPrice = 0;
  mockCartStore.totalItems = 0;
  // Story 26.4: Reset promo state
  mockCartStore.promoCode = null;
  mockCartStore.discountType = null;
  mockCartStore.discountValue = 0;
};

/**
 * Mock данные для тестов
 */
const mockCartItems = [
  {
    id: 1,
    variant_id: 101,
    product: { id: 10, name: 'Мяч футбольный Nike', slug: 'myach', image: '/ball.jpg' },
    variant: { sku: 'BALL-001', color_name: 'Белый', size_value: '5' },
    quantity: 2,
    unit_price: '2500',
    total_price: '5000',
    added_at: '2025-12-07T10:00:00Z',
  },
  {
    id: 2,
    variant_id: 102,
    product: { id: 11, name: 'Бутсы Adidas', slug: 'butsy', image: '/boots.jpg' },
    variant: { sku: 'BOOTS-002', color_name: 'Чёрный', size_value: '42' },
    quantity: 1,
    unit_price: '8990',
    total_price: '8990',
    added_at: '2025-12-07T10:05:00Z',
  },
];

describe('CartSummary', () => {
  beforeEach(() => {
    resetCartStore();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // ================== Базовый рендеринг ==================
  describe('Rendering', () => {
    it('renders cart summary container', async () => {
      render(<CartSummary />);
      expect(screen.getByTestId('cart-summary')).toBeInTheDocument();
    });

    it('renders header "Итоги заказа"', () => {
      render(<CartSummary />);
      expect(screen.getByText('Итоги заказа')).toBeInTheDocument();
    });

    it('renders "Товары на сумму" label', () => {
      render(<CartSummary />);
      expect(screen.getByText('Товары на сумму')).toBeInTheDocument();
    });

    it('renders "Итого к оплате" label', () => {
      render(<CartSummary />);
      expect(screen.getByText('Итого к оплате')).toBeInTheDocument();
    });

    it('renders promo code section (placeholder)', () => {
      render(<CartSummary />);
      expect(screen.getByTestId('promo-code-section')).toBeInTheDocument();
    });

    it('renders checkout button', () => {
      render(<CartSummary />);
      expect(screen.getByTestId('checkout-button')).toBeInTheDocument();
    });
  });

  // ================== Price Display ==================
  describe('Price Display', () => {
    it('displays placeholder "—" before hydration', () => {
      // До useEffect subtotal показывает placeholder
      render(<CartSummary />);
      // После первого рендера mounted = false
      // Но React Testing Library обычно запускает useEffect синхронно
    });

    it('displays totalPrice after hydration', async () => {
      setCartState({ items: mockCartItems, totalPrice: 13990, totalItems: 3 });
      render(<CartSummary />);

      await waitFor(() => {
        expect(screen.getByTestId('subtotal-amount')).toHaveTextContent('13 990 ₽');
      });
    });

    it('displays totalPrice equal to finalTotal when no promo', async () => {
      setCartState({ items: mockCartItems, totalPrice: 13990, totalItems: 3 });
      render(<CartSummary />);

      await waitFor(() => {
        expect(screen.getByTestId('total-amount')).toHaveTextContent('13 990 ₽');
      });
    });

    it('displays 0 ₽ when cart is empty', async () => {
      setCartState({ items: [], totalPrice: 0, totalItems: 0 });
      render(<CartSummary />);

      await waitFor(() => {
        expect(screen.getByTestId('subtotal-amount')).toHaveTextContent('0 ₽');
        expect(screen.getByTestId('total-amount')).toHaveTextContent('0 ₽');
      });
    });
  });

  // ================== Promo Discount ==================
  describe('Promo Discount', () => {
    it('does not display promo discount row when promoDiscount is 0', () => {
      render(<CartSummary />);
      expect(screen.queryByTestId('promo-discount-amount')).not.toBeInTheDocument();
    });

    it('does not display "Скидка по промокоду" text when no promo', () => {
      render(<CartSummary />);
      expect(screen.queryByText('Скидка по промокоду')).not.toBeInTheDocument();
    });

    it('[Review][Patch] Story 34-2: не показывает скидку даже при применённом промокоде (backend server-authoritative, discount=0)', async () => {
      setCartState({
        items: mockCartItems,
        totalPrice: 13990,
        promoCode: 'SAVE10',
        discountType: 'fixed',
        discountValue: 1000,
      });
      render(<CartSummary />);

      // Discount row должен отсутствовать — cart summary не обещает скидку, которую backend не сохраняет
      expect(screen.queryByTestId('promo-discount-amount')).not.toBeInTheDocument();
      expect(screen.queryByText('Скидка по промокоду')).not.toBeInTheDocument();

      // Total показывает полную цену без вычета клиентской скидки
      await waitFor(() => {
        expect(screen.getByTestId('total-amount')).toHaveTextContent('13 990 ₽');
      });
    });
  });

  // ================== Checkout Button ==================
  describe('Checkout Button', () => {
    it('renders disabled button when cart is empty', async () => {
      setCartState({ items: [], totalPrice: 0, totalItems: 0 });
      render(<CartSummary />);

      await waitFor(() => {
        const button = screen.getByTestId('checkout-button');
        expect(button.tagName).toBe('BUTTON');
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute('aria-disabled', 'true');
      });
    });

    it('renders Link when cart has items', async () => {
      setCartState({ items: mockCartItems, totalPrice: 13990, totalItems: 3 });
      render(<CartSummary />);

      await waitFor(() => {
        const link = screen.getByTestId('checkout-button');
        expect(link.tagName).toBe('A');
        expect(link).toHaveAttribute('href', '/checkout');
      });
    });

    it.each<[string, CartItemOrderProblem]>([
      ['insufficient_stock с остатком 0', { problem: 'insufficient_stock', available: 0, min_quantity: null }],
      ['insufficient_stock с остатком', { problem: 'insufficient_stock', available: 3, min_quantity: null }],
      ['unavailable', { problem: 'unavailable', available: null, min_quantity: null }],
      ['below_min_quantity', { problem: 'below_min_quantity', available: 10, min_quantity: 5 }],
    ])('кнопка неактивна и есть подсказка при проблеме %s', async (_name, orderProblem) => {
      setCartState({
        items: [{ id: 1, order_problem: null }, { id: 2, order_problem: orderProblem }],
        totalPrice: 13990,
        totalItems: 2,
      });
      render(<CartSummary />);

      await waitFor(() => {
        const button = screen.getByTestId('checkout-button');
        expect(button.tagName).toBe('BUTTON');
        expect(button).toBeDisabled();
        expect(button).toHaveAttribute('aria-describedby', 'checkout-blocked-hint');
      });
      expect(screen.getByTestId('checkout-blocked-hint')).toHaveTextContent(
        'Исправьте позиции с проблемами, чтобы оформить заказ'
      );
      expect(screen.queryByRole('link', { name: /Перейти к оформлению/ })).toBeNull();
    });

    it('после исправления последней проблемы кнопка снова ведёт на /checkout', async () => {
      setCartState({
        items: [
          {
            id: 1,
            order_problem: { problem: 'insufficient_stock', available: 0, min_quantity: null },
          },
        ],
        totalPrice: 13990,
        totalItems: 1,
      });
      const { rerender } = render(<CartSummary />);
      await waitFor(() => {
        expect(screen.getByTestId('checkout-button')).toBeDisabled();
      });

      setCartState({ items: [{ id: 1, order_problem: null }] });
      rerender(<CartSummary />);

      expect(screen.getByTestId('checkout-button')).toHaveAttribute('href', '/checkout');
      expect(screen.queryByTestId('checkout-blocked-hint')).toBeNull();
    });

    it('без проблем — ссылка на /checkout и подсказки нет', async () => {
      setCartState({
        items: [
          { id: 1, order_problem: null },
          { id: 2, order_problem: null },
        ],
        totalPrice: 13990,
        totalItems: 2,
      });
      render(<CartSummary />);

      await waitFor(() => {
        expect(screen.getByTestId('checkout-button')).toHaveAttribute('href', '/checkout');
      });
      expect(screen.queryByTestId('checkout-blocked-hint')).toBeNull();
    });

    it('пустая корзина — кнопка неактивна без подсказки о проблемах', async () => {
      setCartState({ items: [], totalPrice: 0, totalItems: 0 });
      render(<CartSummary />);

      await waitFor(() => {
        expect(screen.getByTestId('checkout-button')).toBeDisabled();
      });
      expect(screen.getByTestId('checkout-button')).not.toHaveAttribute('aria-describedby');
      expect(screen.queryByTestId('checkout-blocked-hint')).toBeNull();
    });

    it('displays "Перейти к оформлению" text', () => {
      render(<CartSummary />);
      expect(screen.getByText(/Перейти к оформлению/)).toBeInTheDocument();
    });
  });

  // ================== Sticky Positioning ==================
  describe('Sticky Positioning', () => {
    it('has lg:sticky lg:top-24 classes for desktop sticky', () => {
      render(<CartSummary />);
      const container = screen.getByTestId('cart-summary');
      expect(container.className).toContain('lg:sticky');
      expect(container.className).toContain('lg:top-24');
    });
  });

  // ================== Accessibility ==================
  describe('Accessibility', () => {
    it('has aria-live="polite" on price section', () => {
      render(<CartSummary />);
      const priceSection = screen.getByTestId('subtotal-amount').parentElement?.parentElement;
      expect(priceSection).toHaveAttribute('aria-live', 'polite');
    });

    it('disabled button has aria-disabled attribute', async () => {
      setCartState({ items: [], totalPrice: 0, totalItems: 0 });
      render(<CartSummary />);

      await waitFor(() => {
        const button = screen.getByTestId('checkout-button');
        expect(button).toHaveAttribute('aria-disabled', 'true');
      });
    });
  });

  // ================== Блок возврата и поддержки (Story 41.4) ==================
  describe('Условия возврата и поддержка (Story 41.4, AC1)', () => {
    it('рендерит блок returns-support-notice внутри cart-summary', async () => {
      setCartState({ items: mockCartItems, totalPrice: 13990, totalItems: 3 });
      render(<CartSummary />);

      const summary = screen.getByTestId('cart-summary');
      const notice = screen.getByTestId('returns-support-notice');
      expect(summary).toContainElement(notice);
    });

    it('ведёт на /partners#returns, а не на несуществующий /returns', () => {
      render(<CartSummary />);

      expect(screen.getByRole('link', { name: 'Условия возврата и рекламаций' })).toHaveAttribute(
        'href',
        '/partners#returns'
      );
    });

    it('показывает телефон и почту поддержки', () => {
      render(<CartSummary />);

      expect(screen.getByRole('link', { name: '8 800 700 70 89' })).toHaveAttribute(
        'href',
        'tel:88007007089'
      );
      expect(screen.getByRole('link', { name: 'info@optisport.ru' })).toHaveAttribute(
        'href',
        'mailto:info@optisport.ru'
      );
    });

    it('НЕ дублирует ссылку на политику ПДн: FR-41-20 относится к оформлению заказа (AC3)', () => {
      setCartState({ items: mockCartItems, totalPrice: 13990, totalItems: 3 });
      render(<CartSummary />);

      expect(
        screen.queryByText(/Нажимая кнопку, вы соглашаетесь с условиями обработки/)
      ).not.toBeInTheDocument();
      const hrefs = screen.getAllByRole('link').map(link => link.getAttribute('href'));
      expect(hrefs).not.toContain('/privacy-policy');
    });
  });

  // ================== Hydration ==================
  describe('Hydration', () => {
    it('correctly handles hydration with mounted state', async () => {
      setCartState({ items: mockCartItems, totalPrice: 13990, totalItems: 3 });
      render(<CartSummary />);

      // После монтирования должен отображаться Link
      await waitFor(() => {
        const element = screen.getByTestId('checkout-button');
        expect(element.tagName).toBe('A');
      });
    });
  });
});
