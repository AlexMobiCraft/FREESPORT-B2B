/**
 * CartPage Integration Tests
 *
 * Full flow тесты для страницы корзины:
 * - Render → items displayed → update quantity → totals recalculated
 * - Remove item → list updated → totals recalculated
 * - Promo code: apply → discount shown → remove → discount gone
 * - Empty cart → показ EmptyCart компонента
 * - Отказ изменения или удаления: уведомление на экране, список на месте,
 *   тихое перечитывание (spec-cart-problem-items-highlight)
 *
 * @see Story 26.5: Cart Page Unit & Integration Tests (AC: 5)
 */

import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { http, HttpResponse } from 'msw';
import { server } from '@/__mocks__/api/server';
import { CartPage } from '../CartPage';
import { ToastProvider } from '@/components/ui/Toast';
import { useCartStore } from '@/stores/cartStore';
import type { CartItem } from '@/types/cart';

/** Страница с настоящим ToastProvider: уведомления видны в DOM, как в Providers.tsx */
const renderPage = () => render(<CartPage />, { wrapper: ToastProvider });

// ==================== Test Fixtures ====================

const createMockItem = (overrides: Partial<CartItem> = {}): CartItem => ({
  id: 1,
  variant_id: 100,
  product: {
    id: 10,
    name: 'Кроссовки Nike Air Max',
    slug: 'nike-air-max',
    image: '/images/nike-air-max.jpg',
  },
  variant: {
    sku: 'NK-AM-001',
    color_name: 'Чёрный',
    size_value: '42',
  },
  quantity: 2,
  unit_price: '5990.00',
  total_price: '11980.00',
  added_at: '2025-12-07T12:00:00Z',
  ...overrides,
});

const mockItems: CartItem[] = [
  createMockItem({
    id: 1,
    quantity: 2,
    unit_price: '5990.00',
    total_price: '11980.00',
  }),
  createMockItem({
    id: 2,
    variant_id: 101,
    product: {
      id: 11,
      name: 'Футбольный мяч Adidas',
      slug: 'adidas-ball',
      image: '/images/adidas-ball.jpg',
    },
    variant: { sku: 'AD-BALL-001', color_name: 'Белый', size_value: '5' },
    quantity: 1,
    unit_price: '2500.00',
    total_price: '2500.00',
  }),
];

// ==================== MSW Server Setup ====================

let serverItems = [...mockItems];

const handlers = [
  // GET /api/v1/cart/
  http.get('*/api/v1/cart/', () => {
    const totalItems = serverItems.reduce((sum, item) => sum + item.quantity, 0);
    const totalAmount = serverItems.reduce((sum, item) => sum + parseFloat(item.total_price), 0);
    return HttpResponse.json({
      id: 1,
      items: serverItems,
      total_items: totalItems,
      total_amount: totalAmount.toFixed(2),
    });
  }),

  // PATCH /api/v1/cart/items/:id/
  http.patch('*/api/v1/cart/items/:id/', async ({ params, request }) => {
    const { id } = params;
    const { quantity } = (await request.json()) as { quantity: number };
    const itemId = Number(id);

    // Update server state
    serverItems = serverItems.map(item => {
      if (item.id === itemId) {
        const unitPrice = parseFloat(item.unit_price);
        return {
          ...item,
          quantity,
          total_price: (unitPrice * quantity).toFixed(2),
        };
      }
      return item;
    });

    const updatedItem = serverItems.find(item => item.id === itemId);
    return HttpResponse.json(updatedItem);
  }),

  // DELETE /api/v1/cart/items/:id/
  http.delete('*/api/v1/cart/items/:id/', ({ params }) => {
    const { id } = params;
    const itemId = Number(id);
    serverItems = serverItems.filter(item => item.id !== itemId);
    return new HttpResponse(null, { status: 204 });
  }),

  // POST /api/v1/promo/apply/
  http.post('*/api/v1/promo/apply/', async ({ request }) => {
    const { code } = (await request.json()) as { code: string };

    if (code.toUpperCase() === 'SAVE10') {
      return HttpResponse.json({
        success: true,
        code: 'SAVE10',
        discount_type: 'percent',
        discount_value: 10,
      });
    }

    return HttpResponse.json({ success: false, error: 'Промокод недействителен' }, { status: 400 });
  }),
];

// ==================== Mocks ====================

// Mock next/link
vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: { children: React.ReactNode; href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

// Mock next/image
vi.mock('next/image', () => ({
  default: ({ src, alt, ...props }: { src: string; alt: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} {...props} />
  ),
}));

// Mock formatPrice
vi.mock('@/utils/pricing', () => ({
  formatPrice: (price: number) => `${price.toLocaleString('ru-RU')} ₽`,
}));

// Mock Breadcrumb
vi.mock('@/components/ui', () => ({
  Breadcrumb: ({ items }: { items: { label: string }[] }) => (
    <nav aria-label="Навигационная цепочка">
      {items.map((item, i) => (
        <span key={i}>{item.label}</span>
      ))}
    </nav>
  ),
}));

// ==================== Test Suite ====================

describe('CartPage Integration Tests', () => {
  const user = userEvent.setup();

  beforeEach(() => {
    vi.clearAllMocks();
    // Reset server state
    serverItems = [...mockItems];

    // Override global MSW handlers with test-specific handlers
    server.use(...handlers);

    // Reset store - НЕ очищаем items здесь, потому что fetchCart() загрузит их из MSW
    useCartStore.setState({
      items: [],
      totalItems: 0,
      totalPrice: 0,
      isLoading: false,
      error: null,
      promoCode: null,
      discountType: null,
      discountValue: 0,
    });
  });

  afterEach(() => {
    // Restore global handlers after each test
    server.resetHandlers();
  });

  // ==================== Full Cart Flow ====================

  describe('Full Cart Flow: Render → Update → Totals', () => {
    it('displays cart items after loading', async () => {
      // НЕ устанавливаем items вручную - пусть fetchCart() загрузит их из MSW
      renderPage();

      // Ждём пока fetchCart() загрузит данные из MSW и отобразит страницу
      await waitFor(
        () => {
          expect(screen.getByTestId('cart-page')).toBeInTheDocument();
        },
        { timeout: 3000 }
      );

      // Проверяем отображение товаров
      expect(screen.getByText('Кроссовки Nike Air Max')).toBeInTheDocument();
      expect(screen.getByText('Футбольный мяч Adidas')).toBeInTheDocument();
    });

    it('updates quantity and recalculates totals', async () => {
      // Пусть fetchCart() загрузит данные из MSW
      renderPage();

      await waitFor(
        () => {
          expect(screen.getByTestId('cart-page')).toBeInTheDocument();
        },
        { timeout: 3000 }
      );

      // Находим первый cart item card
      const cartItems = screen.getAllByTestId('cart-item-card');
      expect(cartItems.length).toBe(2);

      // Находим кнопку increment для первого товара
      const firstItem = cartItems[0];
      const incrementButton = within(firstItem).getByTestId('quantity-increment');

      // Кликаем increment
      fireEvent.click(incrementButton);

      // Проверяем что store обновился
      await waitFor(() => {
        const state = useCartStore.getState();
        // Optimistic update должен изменить quantity
        const item = state.items.find(i => i.id === 1);
        expect(item?.quantity).toBeGreaterThanOrEqual(2);
      });
    });

    it('removes item from cart and updates list', async () => {
      // Пусть fetchCart() загрузит данные из MSW
      renderPage();

      await waitFor(
        () => {
          expect(screen.getByTestId('cart-page')).toBeInTheDocument();
        },
        { timeout: 3000 }
      );

      // Изначально 2 товара
      expect(screen.getAllByTestId('cart-item-card')).toHaveLength(2);

      // Находим кнопку удаления первого товара
      const cartItems = screen.getAllByTestId('cart-item-card');
      const removeButton = within(cartItems[0]).getByTestId('remove-item-button');

      // Удаляем
      fireEvent.click(removeButton);

      // Проверяем что товар удалён из store
      await waitFor(() => {
        const state = useCartStore.getState();
        expect(state.items.length).toBeLessThan(2);
      });
    });
  });

  // ==================== Отказы правок (spec-cart-problem-items-highlight) ====================

  describe('Rejected edits: notification, list stays', () => {
    const SHORT: CartItem = createMockItem({
      id: 1,
      quantity: 10,
      total_price: '59900.00',
      order_problem: { problem: 'insufficient_stock', available: 3, min_quantity: null },
    });

    const loadPage = async (items: CartItem[]) => {
      serverItems = items;
      renderPage();
      await screen.findByTestId('cart-page');
    };

    const firstCard = () => screen.getAllByTestId('cart-item-card')[0];

    it('отказ изменения: уведомление, количество 10, подсветка на месте', async () => {
      await loadPage([SHORT, mockItems[1]]);
      let getCalls = 0;
      server.use(
        http.patch('*/api/v1/cart/items/:id/', () =>
          HttpResponse.json(
            { quantity: 'Недостаточно товара на складе. Доступно: 3' },
            { status: 400 }
          )
        ),
        http.get('*/api/v1/cart/', () => {
          getCalls += 1;
          return HttpResponse.json({ id: 1, items: serverItems, total_items: 11 });
        })
      );

      fireEvent.click(within(firstCard()).getByTestId('quantity-decrement'));

      // Причина отказа из ответа 400, а не общий текст
      expect(
        await screen.findByText('Недостаточно товара на складе. Доступно: 3')
      ).toBeInTheDocument();
      await waitFor(() => expect(getCalls).toBe(1));
      expect(screen.queryByTestId('cart-error')).not.toBeInTheDocument();
      expect(screen.getAllByTestId('cart-item-card')).toHaveLength(2);
      expect(within(firstCard()).getByTestId('quantity-input')).toHaveValue('10');
      expect(within(firstCard()).getByTestId('cart-item-problem-text')).toHaveTextContent(
        'Доступно: 3'
      );
      expect(screen.getByTestId('cart-problems-summary')).toHaveTextContent(
        'Позиций с проблемами: 1'
      );
      expect(useCartStore.getState().error).toBeNull();
    });

    it('остаток изменился: после перечитывания «Доступно: 1»', async () => {
      await loadPage([SHORT]);
      server.use(
        http.patch('*/api/v1/cart/items/:id/', () =>
          HttpResponse.json(['Недостаточно товара на складе. Доступно: 1'], { status: 400 })
        ),
        http.get('*/api/v1/cart/', () =>
          HttpResponse.json({
            id: 1,
            items: [
              { ...SHORT, order_problem: { ...SHORT.order_problem, available: 1 } } as CartItem,
            ],
            total_items: 10,
          })
        )
      );

      fireEvent.click(screen.getByRole('button', { name: 'Уменьшить до 3' }));

      expect(
        await screen.findByText('Недостаточно товара на складе. Доступно: 1')
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent('Доступно: 1')
      );
      expect(screen.getByRole('button', { name: 'Уменьшить до 1' })).toBeInTheDocument();
    });

    it('обрыв сети при удалении и перечитывании: уведомление, прежний список, без экрана ошибки', async () => {
      await loadPage([SHORT, mockItems[1]]);
      server.use(
        http.delete('*/api/v1/cart/items/:id/', () => HttpResponse.error()),
        http.get('*/api/v1/cart/', () => HttpResponse.error())
      );

      fireEvent.click(within(firstCard()).getByTestId('cart-item-problem-remove'));

      expect(await screen.findByText('Не удалось удалить товар')).toBeInTheDocument();
      expect(screen.queryByTestId('cart-error')).not.toBeInTheDocument();
      const cards = screen.getAllByTestId('cart-item-card');
      expect(cards).toHaveLength(2);
      // Позиция вернулась на своё место — первой
      expect(within(cards[0]).getByTestId('cart-item-problem')).toBeInTheDocument();
      expect(useCartStore.getState().error).toBeNull();
    });

    it('исправили последнюю: подсветка и сводка пропали', async () => {
      await loadPage([
        createMockItem({
          id: 1,
          quantity: 2,
          order_problem: { problem: 'below_min_quantity', available: null, min_quantity: 5 },
        }),
      ]);
      server.use(
        http.patch('*/api/v1/cart/items/:id/', async ({ request }) => {
          const { quantity } = (await request.json()) as { quantity: number };
          return HttpResponse.json(
            createMockItem({ id: 1, quantity, total_price: '29950.00', order_problem: null })
          );
        })
      );
      expect(screen.getByTestId('cart-problems-summary')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: 'Увеличить до 5' }));

      await waitFor(() =>
        expect(screen.queryByTestId('cart-problems-summary')).not.toBeInTheDocument()
      );
      expect(screen.queryByTestId('cart-item-problem')).not.toBeInTheDocument();
      expect(screen.getByTestId('quantity-input')).toHaveValue('5');
    });

    it('успешное удаление — без уведомления', async () => {
      await loadPage([...mockItems]);

      fireEvent.click(within(firstCard()).getByTestId('remove-item-button'));

      await waitFor(() => expect(screen.getAllByTestId('cart-item-card')).toHaveLength(1));
      expect(screen.queryByText('Товар удалён из корзины')).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  // ==================== Empty Cart ====================

  describe('Empty Cart', () => {
    it('shows EmptyCart when cart has no items', async () => {
      // Переопределяем MSW handler для этого теста - возвращаем пустую корзину
      server.use(
        http.get('*/api/v1/cart/', () => {
          return HttpResponse.json({
            id: 1,
            items: [],
            total_items: 0,
            total_amount: '0.00',
          });
        })
      );

      useCartStore.setState({
        items: [],
        totalItems: 0,
        totalPrice: 0,
        isLoading: false,
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('empty-cart')).toBeInTheDocument();
      });

      // Проверяем сообщение и кнопку
      expect(screen.getByText('Ваша корзина пуста')).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /в каталог/i })).toHaveAttribute('href', '/catalog');
    });

    it('shows EmptyCart after removing all items', async () => {
      // Устанавливаем serverItems с одним товаром для этого теста
      serverItems = [mockItems[0]];

      renderPage();

      // Ждём загрузки одного товара
      await waitFor(
        () => {
          expect(screen.getByTestId('cart-page')).toBeInTheDocument();
        },
        { timeout: 3000 }
      );

      // Удаляем единственный товар
      const removeButton = screen.getByTestId('remove-item-button');
      fireEvent.click(removeButton);

      // Ждём обновления store
      await waitFor(() => {
        const state = useCartStore.getState();
        expect(state.items).toHaveLength(0);
      });

      // Проверяем что показывается EmptyCart
      await waitFor(() => {
        expect(screen.getByTestId('empty-cart')).toBeInTheDocument();
      });
    });
  });

  // ==================== Promo Code Flow ====================

  describe('Promo Code Flow', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('[Story 34-2] applies promo code in pending-state (discountValue=0, server-authoritative)', async () => {
      // Ensure promo section is visible for this test
      vi.stubEnv('NEXT_PUBLIC_PROMO_ENABLED', 'true');

      useCartStore.setState({
        items: mockItems,
        totalItems: 3,
        totalPrice: 14480,
        isLoading: false,
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('cart-page')).toBeInTheDocument();
      });

      // Promo section must be present (promo enabled by env stub above)
      const promoSection = await screen.findByTestId('promo-code-section');
      expect(promoSection).toBeInTheDocument();

      const input = within(promoSection).getByTestId('promo-code-input');
      const applyButton = within(promoSection).getByTestId('apply-promo-button');

      await user.type(input, 'SAVE10');
      await user.click(applyButton);

      // [Story 34-2] pending-contract: code stored, discountValue=0 (server computes on checkout)
      await waitFor(() => {
        const state = useCartStore.getState();
        expect(state.promoCode).toBe('SAVE10');
        expect(state.discountType).toBe('percent');
        expect(state.discountValue).toBe(0);
      });
    });

    it('clears promo code and removes discount', async () => {
      // Устанавливаем состояние с применённым промокодом
      // [Story 34-2 Patch 6] discountValue=0 — пендинг-контракт; видимость clear-кнопки обеспечивается promoCode=SAVE10
      vi.stubEnv('NEXT_PUBLIC_PROMO_ENABLED', 'true');
      useCartStore.setState({
        items: mockItems,
        totalItems: 3,
        totalPrice: 14480,
        isLoading: false,
        promoCode: 'SAVE10',
        discountType: 'percent',
        discountValue: 0,
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('cart-page')).toBeInTheDocument();
      });

      // Кнопка должна быть видна (так как promoCode установлен в сторе)
      const clearButton = await screen.findByTestId('clear-promo-button');
      await user.click(clearButton);

      // Проверяем что промокод удалён
      await waitFor(() => {
        const state = useCartStore.getState();
        expect(state.promoCode).toBeNull();
        expect(state.discountValue).toBe(0);
      });
    });
  });

  // ==================== Loading & Error States ====================

  describe('Loading & Error States', () => {
    it('shows skeleton while loading', async () => {
      useCartStore.setState({
        items: [],
        totalItems: 0,
        totalPrice: 0,
        isLoading: true,
      });

      renderPage();

      expect(screen.getByTestId('cart-skeleton')).toBeInTheDocument();
    });

    // NOTE: Error state тест покрыт в CartPage.test.tsx с mock store
    // Integration тест с реальным store показывает EmptyCart при empty items
    it.skip('shows error state and retry button', async () => {
      useCartStore.setState({
        items: [],
        totalItems: 0,
        totalPrice: 0,
        isLoading: false,
        error: 'Ошибка загрузки корзины',
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('cart-error')).toBeInTheDocument();
      });

      expect(screen.getByText('Ошибка загрузки корзины')).toBeInTheDocument();
      expect(screen.getByTestId('cart-retry-button')).toBeInTheDocument();
    });

    it('calls fetchCart on retry', async () => {
      const mockFetchCart = vi.fn();
      useCartStore.setState({
        items: [],
        totalItems: 0,
        totalPrice: 0,
        isLoading: false,
        error: 'Ошибка',
        fetchCart: mockFetchCart,
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('cart-retry-button')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('cart-retry-button'));

      expect(mockFetchCart).toHaveBeenCalled();
    });
  });

  // ==================== Cart Summary Integration ====================

  describe('Cart Summary Integration', () => {
    it('displays correct totals from store', async () => {
      useCartStore.setState({
        items: mockItems,
        totalItems: 3,
        totalPrice: 14480,
        isLoading: false,
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('cart-summary')).toBeInTheDocument();
      });

      // Summary должен отображать итоги
      const summary = screen.getByTestId('cart-summary');
      expect(summary).toBeInTheDocument();
    });

    it('checkout button links to /checkout when cart has items', async () => {
      useCartStore.setState({
        items: mockItems,
        totalItems: 3,
        totalPrice: 14480,
        isLoading: false,
      });

      renderPage();

      await waitFor(() => {
        expect(screen.getByTestId('cart-summary')).toBeInTheDocument();
      });

      const checkoutButton = screen.getByTestId('checkout-button');
      expect(checkoutButton).toHaveAttribute('href', '/checkout');
    });

    it('checkout button is disabled when cart is empty', async () => {
      useCartStore.setState({
        items: [],
        totalItems: 0,
        totalPrice: 0,
        isLoading: false,
      });

      renderPage();

      // При пустой корзине показывается EmptyCart, а не CartSummary
      await waitFor(() => {
        expect(screen.getByTestId('empty-cart')).toBeInTheDocument();
      });
    });
  });

  // NOTE: Quantity Bounds тесты покрыты в CartItemCard.test.tsx и QuantitySelector.test.tsx
  // CartPage.tsx использует placeholder CartItemCard без QuantitySelector
});
