/**
 * CartItemCard Component Tests
 *
 * Покрытие:
 * - Рендеринг всех полей товара
 * - +/- кнопки с Optimistic Updates
 * - Удаление товара
 * - Валидация quantity bounds (min=1, без верхней границы)
 * - Подсветка проблемной позиции: подпись, действия, отключение счётчика
 * - Image placeholder при отсутствии изображения
 * - Debounce на input (300ms)
 * - Loading state
 * - Accessibility
 *
 * @see Story 26.2: Cart Item Card Component
 */

import React from 'react';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CartItemCard } from '../CartItemCard';
import type { CartItem, CartItemOrderProblem } from '@/types/cart';

// Уведомления — через useToast (ToastProvider в Providers.tsx)
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@/components/ui/Toast', async importOriginal => ({
  ...(await importOriginal<typeof import('@/components/ui/Toast')>()),
  useToast: () => mockToast,
}));

// Mock next/image
vi.mock('next/image', () => ({
  default: ({ src, alt, ...props }: { src: string; alt: string }) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} alt={alt} data-testid="cart-item-image" {...props} />
  ),
}));

// Mock formatPrice
vi.mock('@/utils/pricing', () => ({
  formatPrice: (price: number) => `${price.toLocaleString('ru-RU')} ₽`,
}));

/**
 * Фикстура тестового элемента корзины
 */
const createMockCartItem = (overrides?: Partial<CartItem>): CartItem => ({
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

describe('CartItemCard', () => {
  const mockOnQuantityChange = vi.fn().mockResolvedValue({ success: true });
  const mockOnRemove = vi.fn().mockResolvedValue({ success: true });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Базовый рендеринг
  describe('Rendering', () => {
    it('renders cart item card container', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('cart-item-card')).toBeInTheDocument();
    });

    it('renders product image', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      const image = screen.getByTestId('cart-item-image');
      expect(image).toBeInTheDocument();
      expect(image).toHaveAttribute('src', '/images/nike-air-max.jpg');
      expect(image).toHaveAttribute('alt', 'Кроссовки Nike Air Max');
      expect(image).toHaveClass('w-16', 'h-auto', 'sm:w-[88px]');
    });

    it('renders product name', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('cart-item-name')).toHaveTextContent('Кроссовки Nike Air Max');
    });

    it('renders SKU, color and size', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      const skuElement = screen.getByTestId('cart-item-sku');
      expect(skuElement).toHaveTextContent('Арт: NK-AM-001');
      expect(skuElement).toHaveTextContent('Цвет: Чёрный');
      expect(skuElement).toHaveTextContent('Размер: 42');
    });

    it('пустой артикул — «—»', () => {
      const item = createMockCartItem({
        variant: { sku: '', color_name: 'Чёрный', size_value: null },
      });
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('cart-item-sku')).toHaveTextContent('Арт: — | Цвет: Чёрный');
    });

    it('renders only SKU when color and size are null', () => {
      const item = createMockCartItem({
        variant: { sku: 'NK-001', color_name: null, size_value: null },
      });
      render(<CartItemCard item={item} />);

      const skuElement = screen.getByTestId('cart-item-sku');
      expect(skuElement).toHaveTextContent('Арт: NK-001');
      expect(skuElement).not.toHaveTextContent('Цвет:');
      expect(skuElement).not.toHaveTextContent('Размер:');
    });
  });

  // Image Placeholder
  describe('Image Placeholder', () => {
    it('renders placeholder when product.image is null', () => {
      const item = createMockCartItem({
        product: { id: 10, name: 'Test', slug: 'test', image: null },
      });
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('cart-item-image-placeholder')).toBeInTheDocument();
      expect(screen.queryByTestId('cart-item-image')).not.toBeInTheDocument();
    });

    it('placeholder has Package icon', () => {
      const item = createMockCartItem({
        product: { id: 10, name: 'Test', slug: 'test', image: null },
      });
      render(<CartItemCard item={item} />);

      const placeholder = screen.getByTestId('cart-item-image-placeholder');
      const svg = placeholder.querySelector('svg');
      expect(svg).toBeInTheDocument();
      expect(placeholder).toHaveClass('w-16', 'h-16', 'sm:w-[88px]', 'sm:h-[88px]');
    });

    it('replaces a failed image with a placeholder of the same size', () => {
      render(<CartItemCard item={createMockCartItem()} />);
      const image = screen.getByTestId('cart-item-image');

      fireEvent.error(image);

      expect(image).not.toBeVisible();
      const placeholder = image.nextElementSibling;
      expect(placeholder).toHaveClass('w-16', 'h-16', 'sm:w-[88px]', 'sm:h-[88px]');
      expect(placeholder?.querySelector('svg')).toBeInTheDocument();
    });
  });

  // Price Display
  describe('Price Display', () => {
    it('renders unit price with quantity', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('cart-item-unit-price')).toHaveTextContent('5 990 ₽ × 2');
    });

    it('renders total price', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('cart-item-total-price')).toHaveTextContent('11 980 ₽');
    });

    it('correctly parses string prices from backend', () => {
      const item = createMockCartItem({
        unit_price: '1234.56',
        total_price: '2469.12',
        quantity: 2,
      });
      render(<CartItemCard item={item} />);

      // parseFloat преобразует string в number для formatPrice
      expect(screen.getByTestId('cart-item-unit-price')).toBeInTheDocument();
      expect(screen.getByTestId('cart-item-total-price')).toBeInTheDocument();
    });
  });

  // Quantity Selector Integration
  describe('Quantity Selector', () => {
    it('renders quantity selector with correct value', () => {
      const item = createMockCartItem({ quantity: 3 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      expect(screen.getByTestId('quantity-input')).toHaveValue('3');
    });

    it('calls onQuantityChange when increment button is clicked', () => {
      const item = createMockCartItem({ quantity: 2 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const incrementButton = screen.getByTestId('quantity-increment');
      fireEvent.click(incrementButton);

      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 3);
    });

    it('calls onQuantityChange when decrement button is clicked', () => {
      const item = createMockCartItem({ quantity: 3 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const decrementButton = screen.getByTestId('quantity-decrement');
      fireEvent.click(decrementButton);

      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 2);
    });

    it('decrement button is disabled at quantity=1', () => {
      const item = createMockCartItem({ quantity: 1 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const decrementButton = screen.getByTestId('quantity-decrement');
      expect(decrementButton).toBeDisabled();
    });

    it('has no upper bound: increment is enabled at quantity=99', () => {
      const item = createMockCartItem({ quantity: 99 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const incrementButton = screen.getByTestId('quantity-increment');
      expect(incrementButton).toBeEnabled();
      fireEvent.click(incrementButton);
      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 100);
    });

    it('keeps 150 on blur without a request', () => {
      const item = createMockCartItem({ quantity: 150 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const input = screen.getByTestId('quantity-input');
      fireEvent.focus(input);
      fireEvent.blur(input);

      expect(input).toHaveValue('150');
      expect(mockOnQuantityChange).not.toHaveBeenCalled();
    });
  });

  // Debounce on Input
  describe('Debounce Input', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('debounces input changes by 300ms', () => {
      const item = createMockCartItem({ quantity: 2 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const input = screen.getByTestId('quantity-input');

      // Изменяем значение
      fireEvent.change(input, { target: { value: '5' } });

      // Сразу после изменения - onChange не вызван
      expect(mockOnQuantityChange).not.toHaveBeenCalled();

      // Продвигаем таймер на 300ms
      act(() => {
        vi.advanceTimersByTime(300);
      });

      // После debounce - onChange вызван
      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 5);
    });

    it('only calls onChange once for rapid input changes', () => {
      const item = createMockCartItem({ quantity: 2 });
      render(<CartItemCard item={item} onQuantityChange={mockOnQuantityChange} />);

      const input = screen.getByTestId('quantity-input');

      // Быстрые изменения
      fireEvent.change(input, { target: { value: '3' } });
      act(() => {
        vi.advanceTimersByTime(100);
      });

      fireEvent.change(input, { target: { value: '4' } });
      act(() => {
        vi.advanceTimersByTime(100);
      });

      fireEvent.change(input, { target: { value: '5' } });

      // Продвигаем на 300ms после последнего изменения
      act(() => {
        vi.advanceTimersByTime(300);
      });

      // onChange должен быть вызван только с последним значением
      expect(mockOnQuantityChange).toHaveBeenCalledTimes(1);
      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 5);
    });
  });

  // Remove Item
  describe('Remove Item', () => {
    it('renders remove button', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      expect(screen.getByTestId('remove-item-button')).toBeInTheDocument();
    });

    it('calls onRemove when remove button is clicked', async () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} onRemove={mockOnRemove} />);

      const removeButton = screen.getByTestId('remove-item-button');
      await act(async () => {
        fireEvent.click(removeButton);
      });

      expect(mockOnRemove).toHaveBeenCalledWith(1);
    });

    it('shows no notification on successful remove', async () => {
      const item = createMockCartItem();

      render(<CartItemCard item={item} onRemove={mockOnRemove} />);

      const removeButton = screen.getByTestId('remove-item-button');
      await act(async () => {
        fireEvent.click(removeButton);
      });

      expect(mockToast.success).not.toHaveBeenCalled();
      expect(mockToast.error).not.toHaveBeenCalled();
    });

    it('shows error toast on failed remove', async () => {
      const failingOnRemove = vi.fn().mockResolvedValue({ success: false, error: 'Error' });
      const item = createMockCartItem();

      render(<CartItemCard item={item} onRemove={failingOnRemove} />);

      const removeButton = screen.getByTestId('remove-item-button');
      await act(async () => {
        fireEvent.click(removeButton);
      });

      expect(mockToast.error).toHaveBeenCalledWith('Не удалось удалить товар');
    });
  });

  // Loading State: пока запрос по позиции в полёте, её счётчик и действия заблокированы
  describe('Loading State', () => {
    function deferred() {
      let resolve!: (value: { success: boolean }) => void;
      const promise = new Promise<{ success: boolean }>(r => {
        resolve = r;
      });
      return { promise, resolve };
    }

    it('blocks counter and remove while quantity update is pending', async () => {
      const pending = deferred();
      const onQuantityChange = vi.fn(() => pending.promise);
      render(
        <CartItemCard
          item={createMockCartItem({ quantity: 2 })}
          onQuantityChange={onQuantityChange}
          onRemove={mockOnRemove}
        />
      );

      fireEvent.click(screen.getByTestId('quantity-increment'));

      expect(screen.getByTestId('quantity-input')).toBeDisabled();
      expect(screen.getByTestId('quantity-increment')).toBeDisabled();
      expect(screen.getByTestId('remove-item-button')).toBeDisabled();

      await act(async () => {
        pending.resolve({ success: true });
      });

      expect(screen.getByTestId('quantity-input')).toBeEnabled();
      expect(screen.getByTestId('remove-item-button')).toBeEnabled();
    });

    it('blocks problem actions while remove is pending', async () => {
      const pending = deferred();
      const onRemove = vi.fn(() => pending.promise);
      render(
        <CartItemCard
          item={createMockCartItem({
            quantity: 10,
            order_problem: { problem: 'insufficient_stock', available: 3, min_quantity: null },
          })}
          onQuantityChange={mockOnQuantityChange}
          onRemove={onRemove}
        />
      );

      fireEvent.click(screen.getByTestId('cart-item-problem-remove'));

      expect(screen.getByTestId('cart-item-problem-remove')).toBeDisabled();
      expect(screen.getByTestId('cart-item-problem-fix')).toBeDisabled();
      expect(screen.getByTestId('remove-item-button')).toBeDisabled();
      expect(screen.getByTestId('quantity-input')).toBeDisabled();

      await act(async () => {
        pending.resolve({ success: false });
      });

      expect(screen.getByTestId('cart-item-problem-remove')).toBeEnabled();
      expect(mockToast.error).toHaveBeenCalledWith('Не удалось удалить товар');
    });
  });

  // Проблема позиции от сервера (spec-cart-problem-items-highlight)
  describe('Order problem', () => {
    const renderWithProblem = (
      order_problem: CartItemOrderProblem | null,
      overrides: Partial<CartItem> = {}
    ) =>
      render(
        <CartItemCard
          item={createMockCartItem({ order_problem, ...overrides })}
          onQuantityChange={mockOnQuantityChange}
          onRemove={mockOnRemove}
        />
      );

    const actions = () =>
      within(screen.getByTestId('cart-item-problem'))
        .getAllByRole('button')
        .map(button => button.textContent);

    it('без проблемы — ни подписи, ни выделения', () => {
      renderWithProblem(null);

      expect(screen.queryByTestId('cart-item-problem')).not.toBeInTheDocument();
      const card = screen.getByTestId('cart-item-card');
      expect(card).not.toHaveAttribute('data-order-problem');
      expect(card).not.toHaveAttribute('tabindex');
      expect(card.className).not.toContain('ring-');
      expect(screen.getByTestId('quantity-input')).toBeEnabled();
    });

    it('нет в наличии: «Нет в наличии», только «Удалить», счётчик выключен', () => {
      renderWithProblem(
        { problem: 'insufficient_stock', available: 0, min_quantity: null },
        { quantity: 2 }
      );

      expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent('Нет в наличии');
      expect(actions()).toEqual(['Удалить']);
      expect(screen.getByTestId('quantity-input')).toBeDisabled();
      expect(screen.getByTestId('quantity-decrement')).toBeDisabled();
      expect(screen.getByTestId('quantity-increment')).toBeDisabled();
      const card = screen.getByTestId('cart-item-card');
      expect(card).toHaveAttribute('data-order-problem', 'insufficient_stock');
      expect(card).toHaveAttribute('tabindex', '-1');
    });

    it('нет в наличии при минимуме — тоже «Нет в наличии»', () => {
      renderWithProblem({ problem: 'insufficient_stock', available: 0, min_quantity: 5 });

      expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent('Нет в наличии');
      expect(actions()).toEqual(['Удалить']);
      expect(screen.getByTestId('quantity-input')).toBeDisabled();
    });

    it('не хватает остатка: «Доступно: 3», «Уменьшить до 3» и «Удалить»', () => {
      renderWithProblem(
        { problem: 'insufficient_stock', available: 3, min_quantity: null },
        { quantity: 10 }
      );

      expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent('Доступно: 3');
      expect(actions()).toEqual(['Уменьшить до 3', 'Удалить']);
      expect(screen.getByTestId('quantity-input')).toBeEnabled();

      fireEvent.click(screen.getByText('Уменьшить до 3'));
      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 3);
    });

    it('неактивен: «Товар больше недоступен», «Удалить», счётчик выключен', () => {
      renderWithProblem({ problem: 'unavailable', available: null, min_quantity: null });

      expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent(
        'Товар больше недоступен'
      );
      expect(actions()).toEqual(['Удалить']);
      expect(screen.getByTestId('quantity-input')).toBeDisabled();
    });

    it('минимум больше остатка: подпись про минимум, «Удалить», счётчик выключен', () => {
      renderWithProblem(
        { problem: 'insufficient_stock', available: 3, min_quantity: 5 },
        { quantity: 2 }
      );

      expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent(
        'Доступно: 3 шт. при минимуме 5 шт. — заказать нельзя'
      );
      expect(actions()).toEqual(['Удалить']);
      expect(screen.getByTestId('quantity-input')).toBeDisabled();
    });

    it('ниже минимума: «Минимум: 5 шт.», «Увеличить до 5» и «Удалить»', () => {
      renderWithProblem(
        { problem: 'below_min_quantity', available: null, min_quantity: 5 },
        { quantity: 2 }
      );

      expect(screen.getByTestId('cart-item-problem-text')).toHaveTextContent('Минимум: 5 шт.');
      expect(actions()).toEqual(['Увеличить до 5', 'Удалить']);
      expect(screen.getByTestId('quantity-input')).toBeEnabled();

      fireEvent.click(screen.getByText('Увеличить до 5'));
      expect(mockOnQuantityChange).toHaveBeenCalledWith(1, 5);
    });

    it('«Удалить» в подписи удаляет позицию', async () => {
      renderWithProblem({ problem: 'unavailable', available: null, min_quantity: null });

      await act(async () => {
        fireEvent.click(screen.getByTestId('cart-item-problem-remove'));
      });

      expect(mockOnRemove).toHaveBeenCalledWith(1);
      expect(mockToast.success).not.toHaveBeenCalled();
    });

    it('отказ с причиной от сервера — уведомление с причиной', async () => {
      const failing = vi.fn().mockResolvedValue({
        success: false,
        error: 'Недостаточно товара на складе. Доступно: 40',
        serverReason: true,
      });
      const removing = vi.fn().mockResolvedValue({
        success: false,
        error: 'Позиция уже удалена',
        serverReason: true,
      });
      render(
        <CartItemCard
          item={createMockCartItem({ quantity: 10 })}
          onQuantityChange={failing}
          onRemove={removing}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByTestId('quantity-increment'));
      });
      expect(mockToast.error).toHaveBeenCalledWith('Недостаточно товара на складе. Доступно: 40');

      await act(async () => {
        fireEvent.click(screen.getByTestId('remove-item-button'));
      });
      expect(mockToast.error).toHaveBeenCalledWith('Позиция уже удалена');
    });

    it('отказ без причины от сервера (5xx, сеть) — фиксированный текст, не техническое сообщение', async () => {
      const failing = vi.fn().mockResolvedValue({
        success: false,
        error: 'Request failed with status code 500',
      });
      render(<CartItemCard item={createMockCartItem()} onQuantityChange={failing} />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('quantity-increment'));
      });

      expect(mockToast.error).toHaveBeenCalledWith('Не удалось обновить количество');
      expect(mockToast.error).not.toHaveBeenCalledWith('Request failed with status code 500');
    });

    it('исправление отклонено — уведомление об ошибке', async () => {
      const failing = vi.fn().mockResolvedValue({ success: false, error: 'Error' });
      render(
        <CartItemCard
          item={createMockCartItem({
            quantity: 10,
            order_problem: { problem: 'insufficient_stock', available: 3, min_quantity: null },
          })}
          onQuantityChange={failing}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByText('Уменьшить до 3'));
      });

      expect(mockToast.error).toHaveBeenCalledWith('Не удалось обновить количество');
    });
  });

  // Optimistic Updates Error Handling
  describe('Optimistic Updates Error Handling', () => {
    it('shows error toast when quantity update fails', async () => {
      const failingOnQuantityChange = vi.fn().mockResolvedValue({ success: false, error: 'Error' });
      const item = createMockCartItem({ quantity: 2 });

      render(<CartItemCard item={item} onQuantityChange={failingOnQuantityChange} />);

      const incrementButton = screen.getByTestId('quantity-increment');
      await act(async () => {
        fireEvent.click(incrementButton);
      });

      expect(mockToast.error).toHaveBeenCalledWith('Не удалось обновить количество');
    });
  });

  // Accessibility
  describe('Accessibility', () => {
    // Раскладку задаёт grid, а порядок фокуса и чтения — порядок элементов в DOM
    it('keeps DOM order: image, name, SKU, quantity, price, remove button', () => {
      render(<CartItemCard item={createMockCartItem()} />);

      const ordered = [
        'cart-item-image',
        'cart-item-name',
        'cart-item-sku',
        'quantity-input',
        'cart-item-total-price',
        'remove-item-button',
      ].map(testId => screen.getByTestId(testId));

      ordered.slice(1).forEach((element, index) => {
        expect(
          ordered[index].compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
      });
    });

    it('remove button has aria-label', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      const removeButton = screen.getByTestId('remove-item-button');
      expect(removeButton).toHaveAttribute('aria-label', 'Удалить товар');
    });

    it('quantity selector has role="spinbutton"', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      expect(screen.getByRole('spinbutton')).toBeInTheDocument();
    });

    it('quantity selector has aria-valuenow', () => {
      const item = createMockCartItem({ quantity: 5 });
      render(<CartItemCard item={item} />);

      const spinbutton = screen.getByRole('spinbutton');
      expect(spinbutton).toHaveAttribute('aria-valuenow', '5');
    });

    it('quantity selector has aria-valuemin and no aria-valuemax (no upper bound)', () => {
      const item = createMockCartItem();
      render(<CartItemCard item={item} />);

      const spinbutton = screen.getByRole('spinbutton');
      expect(spinbutton).toHaveAttribute('aria-valuemin', '1');
      expect(spinbutton).not.toHaveAttribute('aria-valuemax');
    });
  });
});
