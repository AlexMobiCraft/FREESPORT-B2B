/**
 * Страница корзины: подсветка позиций, из-за которых заказ нельзя оформить
 * (spec-cart-problem-items-highlight).
 *
 * Проблему каждой позиции присылает сервер (`order_problem`); страница выделяет
 * такие позиции и показывает над списком «Позиций с проблемами: N» с переходом
 * к первой. Статичной панели из последнего отказа оформления на корзине больше нет.
 */

import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CartPage } from '../CartPage';
import { useCartStore } from '@/stores/cartStore';
import { useOrderStore } from '@/stores/orderStore';
import { mockCartItemsUnavailableBody } from '@/__mocks__/handlers/ordersHandlers';
import type { CartItem, CartItemOrderProblem } from '@/types/cart';

vi.mock('@/stores/cartStore', () => ({
  useCartStore: vi.fn(),
}));

vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

vi.mock('next/image', () => ({
  default: ({ src, alt }: { src: string; alt: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} />
  ),
}));

vi.mock('../CartSummary', () => ({
  CartSummary: () => <div data-testid="cart-summary" />,
}));

function size(id: number, value: string, order_problem: CartItemOrderProblem | null): CartItem {
  return {
    id,
    variant_id: 500 + id,
    product: { id: 10, name: 'Защита голени BoyBo, BBS340', slug: 'bbs340', image: null },
    variant: { sku: `BBS340-${value}`, color_name: 'Синий', size_value: value },
    quantity: 2,
    unit_price: '1500.00',
    total_price: '3000.00',
    added_at: '2026-12-03T10:00:00Z',
    order_problem,
  };
}

const OUT_OF_STOCK: CartItemOrderProblem = {
  problem: 'insufficient_stock',
  available: 0,
  min_quantity: null,
};

function mockCart(items: CartItem[]) {
  vi.mocked(useCartStore).mockReturnValue({
    items,
    isLoading: false,
    error: null,
    fetchCart: vi.fn(),
    updateQuantity: vi.fn(),
    removeItem: vi.fn(),
  } as unknown as ReturnType<typeof useCartStore>);
}

describe('CartPage — подсветка проблемных позиций', () => {
  const scrollIntoView = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    useOrderStore.setState({ cartProblems: null, error: null });
    // В jsdom scrollIntoView нет
    Element.prototype.scrollIntoView = scrollIntoView;
  });

  afterEach(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });

  it('три размера одного товара, один без остатка: выделен только он, сводка — 1', () => {
    mockCart([size(1, '36', null), size(2, '38', OUT_OF_STOCK), size(3, '40', null)]);

    render(<CartPage />);

    const cards = screen.getAllByTestId('cart-item-card');
    expect(cards.map(card => card.getAttribute('data-order-problem'))).toEqual([
      null,
      'insufficient_stock',
      null,
    ]);
    expect(within(cards[1]).getByTestId('cart-item-problem-text')).toHaveTextContent(
      'Нет в наличии'
    );
    expect(screen.getAllByTestId('cart-item-problem')).toHaveLength(1);

    const summary = screen.getByTestId('cart-problems-summary');
    expect(summary).toHaveTextContent('Позиций с проблемами: 1');
    // Сводка — над списком позиций
    const list = screen.getByTestId('cart-items-list');
    expect(summary.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('сводка считает все проблемные позиции', () => {
    mockCart([
      size(1, '36', { problem: 'unavailable', available: null, min_quantity: null }),
      size(2, '38', OUT_OF_STOCK),
      size(3, '40', null),
    ]);

    render(<CartPage />);

    expect(screen.getByTestId('cart-problems-summary')).toHaveTextContent(
      'Позиций с проблемами: 2'
    );
  });

  it('без проблем — ни подписей, ни сводки', () => {
    mockCart([size(1, '36', null), size(2, '38', null)]);

    render(<CartPage />);

    expect(screen.queryByTestId('cart-problems-summary')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cart-item-problem')).not.toBeInTheDocument();
    expect(screen.queryByText(/Позиций с проблемами/)).not.toBeInTheDocument();
  });

  it('позиции без поля order_problem (старый ответ) — как без проблем', () => {
    const legacy = size(1, '36', null);
    delete legacy.order_problem;
    mockCart([legacy]);

    render(<CartPage />);

    expect(screen.queryByTestId('cart-problems-summary')).not.toBeInTheDocument();
  });

  it('переход из сводки: первая проблемная карточка прокручивается под шапку и получает фокус', () => {
    mockCart([
      size(1, '36', null),
      size(2, '38', OUT_OF_STOCK),
      size(3, '40', { problem: 'unavailable', available: null, min_quantity: null }),
    ]);

    render(<CartPage />);

    const first = screen.getAllByTestId('cart-item-card')[1];
    // Отступ под липкую шапку 60 px
    expect(first.className).toContain('scroll-mt-[76px]');
    expect(first).toHaveAttribute('tabindex', '-1');

    fireEvent.click(screen.getByRole('button', { name: 'Перейти к первой' }));

    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView.mock.contexts[0]).toBe(first);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' });
    expect(document.activeElement).toBe(first);
  });

  it('после отказа оформления: подсветка и сводка, статичной панели нет', () => {
    mockCart([size(1, '36', null), size(2, '38', OUT_OF_STOCK)]);
    useOrderStore.setState({ cartProblems: mockCartItemsUnavailableBody.items });

    render(<CartPage />);

    expect(screen.queryByTestId('cart-problems')).not.toBeInTheDocument();
    expect(screen.queryByText(/Не удалось заказать/)).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Проблемные позиции' })).not.toBeInTheDocument();
    expect(screen.getByTestId('cart-problems-summary')).toHaveTextContent(
      'Позиций с проблемами: 1'
    );
  });

  it('список из отказа оформления без проблем в корзине — ни панели, ни сводки', () => {
    mockCart([size(1, '36', null)]);
    useOrderStore.setState({ cartProblems: mockCartItemsUnavailableBody.items });

    render(<CartPage />);

    expect(screen.queryByTestId('cart-problems')).not.toBeInTheDocument();
    expect(screen.queryByTestId('cart-problems-summary')).not.toBeInTheDocument();
  });
});
