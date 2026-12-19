/**
 * Счётчик страницы товара ограничен остатком за вычетом своей корзины
 * (spec-cart-add-stock-shortage). Стор корзины настоящий, замокан `cartService`.
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ProductSummary, { type ProductDetailWithVariants } from '../ProductSummary';
import cartService from '@/services/cartService';
import { useAuthStore } from '@/stores/authStore';
import { useCartStore } from '@/stores/cartStore';
import { useFavoritesStore } from '@/stores/favoritesStore';
import type { CartItem } from '@/types/cart';

const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
const mockAuth = vi.hoisted(() => ({ isInitialized: true }));

vi.mock('@/components/ui/Toast', () => ({ useToast: () => mockToast }));
vi.mock('@/providers/AuthProvider', () => ({ useAuth: () => mockAuth }));
vi.mock('@/services/cartService');

const CAPTION = 'Весь остаток уже в вашей корзине';

const variant = (id: number, stock: number, size: string | null = null) => ({
  id,
  sku: `SKU-${id}`,
  size_value: size,
  color_name: null,
  current_price: '100.00',
  stock_quantity: stock,
  is_in_stock: stock > 0,
  // Резерв своей корзины здесь уже вычтен — счётчик на это поле не смотрит
  available_quantity: 0,
});

const productWith = (...variants: ReturnType<typeof variant>[]): ProductDetailWithVariants => ({
  id: 1,
  slug: 'ball',
  name: 'Мяч',
  sku: 'SKU-11',
  brand: 'Brand',
  description: '',
  price: { retail: 100, currency: 'RUB' },
  stock_quantity: 4,
  images: [],
  category: { id: 1, name: 'Мячи', slug: 'balls', breadcrumbs: [] },
  is_in_stock: true,
  can_be_ordered: true,
  variants,
});

const cartItem = (variantId: number, quantity: number): CartItem => ({
  id: variantId * 10,
  variant_id: variantId,
  product: { id: 1, name: 'Мяч', slug: 'ball', image: null },
  variant: { sku: `SKU-${variantId}`, color_name: null, size_value: null },
  quantity,
  unit_price: '100.00',
  total_price: `${quantity * 100}.00`,
  added_at: '2026-12-05T00:00:00Z',
});

const cartOf = (items: CartItem[]) => ({
  id: 1,
  items,
  total_items: 0,
  total_amount: '0',
  created_at: '',
  updated_at: '',
});

const setCart = (...items: CartItem[]) => act(() => useCartStore.getState().setItems(items));

const input = () => screen.getByTestId('quantity-input');
const plus = () => screen.getByTestId('quantity-increment');
const addButton = () => screen.getByTestId('add-to-cart-button');

/** Нажать «+» заведомо больше раз, чем позволяет остаток */
const pressPlus = (times: number) => {
  for (let i = 0; i < times; i++) fireEvent.click(plus());
};

describe('ProductSummary: счётчик и остаток за вычетом корзины', () => {
  beforeEach(() => {
    mockAuth.isInitialized = true;
    useCartStore.setState({ items: [], totalItems: 0, totalPrice: 0, isLoading: false });
    useAuthStore.setState({ isAuthenticated: false, user: null, accessToken: null });
    useFavoritesStore.setState({ fetchFavorites: vi.fn() });
    vi.mocked(cartService.get).mockResolvedValue(cartOf([]));
  });

  afterEach(() => {
    useAuthStore.setState({ isAuthenticated: false, user: null, accessToken: null });
  });

  it('корзина пуста: «+» не поднимает счётчик выше остатка', () => {
    render(<ProductSummary product={productWith(variant(11, 2))} />);

    pressPlus(5);

    expect(input()).toHaveValue('2');
    expect(plus()).toBeDisabled();
    expect(screen.queryByText(CAPTION)).not.toBeInTheDocument();
  });

  it('предел — остаток за вычетом позиции этого варианта, другие варианты не в счёт', () => {
    useCartStore.getState().setItems([cartItem(11, 3), cartItem(12, 4)]);
    render(<ProductSummary product={productWith(variant(11, 4, '36'), variant(12, 4, '38'))} />);

    pressPlus(5);

    expect(input()).toHaveValue('1');
    expect(screen.getByRole('spinbutton')).toHaveAttribute('aria-valuemax', '1');
    expect(addButton()).toBeEnabled();
  });

  it('предел уменьшился — выбранное количество урезается', () => {
    render(<ProductSummary product={productWith(variant(11, 4))} />);
    pressPlus(3);
    expect(input()).toHaveValue('4');

    setCart(cartItem(11, 2));

    expect(input()).toHaveValue('2');
  });

  it('весь остаток в корзине: счётчик и кнопка неактивны, подпись под кнопкой', () => {
    useCartStore.getState().setItems([cartItem(11, 4)]);
    render(<ProductSummary product={productWith(variant(11, 4))} />);

    expect(input()).toBeDisabled();
    expect(input()).toHaveValue('1');
    expect(plus()).toBeDisabled();
    expect(addButton()).toBeDisabled();
    expect(addButton()).toHaveTextContent('Добавить в корзину');
    expect(screen.getByText(CAPTION)).toBeInTheDocument();
  });

  it('вариант без остатка — прежнее «Нет в наличии», без подписи о корзине', () => {
    render(<ProductSummary product={productWith(variant(11, 0))} />);

    expect(addButton()).toHaveTextContent('Нет в наличии');
    expect(screen.queryByTestId('quantity-selector-wrapper')).not.toBeInTheDocument();
    expect(screen.queryByText(CAPTION)).not.toBeInTheDocument();
  });

  it('временная позиция в полёте счётчик не урезает, отказ не теряет выбранное количество', async () => {
    let reject!: (reason: unknown) => void;
    vi.mocked(cartService.add).mockReturnValue(
      new Promise<CartItem>((_resolve, rej) => {
        reject = rej;
      })
    );
    render(<ProductSummary product={productWith(variant(11, 4))} />);
    pressPlus(2);
    expect(input()).toHaveValue('3');

    fireEvent.click(addButton());

    await waitFor(() => expect(useCartStore.getState().items).toHaveLength(1));
    expect(input()).toHaveValue('3');
    expect(screen.queryByText(CAPTION)).not.toBeInTheDocument();

    await act(async () => reject(new Error('network')));

    expect(mockToast.error).toHaveBeenCalledWith(
      'Не удалось добавить товар в корзину. Попробуйте ещё раз'
    );
    expect(input()).toHaveValue('3');
    expect(addButton()).toBeEnabled();
  });

  it('авторизованный: корзина перечитывается при открытии и при смене пользователя', async () => {
    vi.mocked(cartService.get).mockResolvedValue(cartOf([cartItem(11, 4)]));
    useAuthStore.setState({ isAuthenticated: true, user: { id: 1 } as never });

    render(<ProductSummary product={productWith(variant(11, 4))} />);

    expect(await screen.findByText(CAPTION)).toBeInTheDocument();
    expect(cartService.get).toHaveBeenCalledTimes(1);

    await act(async () => {
      useAuthStore.setState({ user: { id: 2 } as never });
    });

    expect(cartService.get).toHaveBeenCalledTimes(2);
  });

  it('гость после перезагрузки: кнопка активна, `GET /cart/` нет, по клику — причина сервера', async () => {
    // Весь остаток лежит в корзине на сервере, локальный список после перезагрузки пуст
    const reason = 'Недостаточно товара на складе. Доступно: 4';
    vi.mocked(cartService.add).mockRejectedValue(
      new AxiosError('Request failed with status code 400', 'ERR', undefined, undefined, {
        status: 400,
        data: { quantity: [reason] },
      } as AxiosResponse)
    );
    render(<ProductSummary product={productWith(variant(11, 4))} />);

    expect(cartService.get).not.toHaveBeenCalled();
    expect(addButton()).toBeEnabled();
    expect(screen.queryByText(CAPTION)).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(addButton());
    });

    expect(cartService.add).toHaveBeenCalledTimes(1);
    expect(mockToast.error).toHaveBeenCalledWith(reason);
  });

  it('пока сессия восстанавливается, корзина не запрашивается', () => {
    mockAuth.isInitialized = false;
    useAuthStore.setState({ isAuthenticated: true });

    render(<ProductSummary product={productWith(variant(11, 4))} />);

    expect(cartService.get).not.toHaveBeenCalled();
  });

  it('выход из аккаунта без перезагрузки: кнопка снова активна, подписи нет', async () => {
    vi.mocked(cartService.get).mockResolvedValue(cartOf([cartItem(11, 4)]));
    useAuthStore.setState({ isAuthenticated: true, user: { id: 1 } as never });
    render(<ProductSummary product={productWith(variant(11, 4))} />);
    expect(await screen.findByText(CAPTION)).toBeInTheDocument();

    await act(async () => {
      await useAuthStore.getState().logout(true, 'expired');
    });

    expect(screen.queryByText(CAPTION)).not.toBeInTheDocument();
    expect(addButton()).toBeEnabled();
    expect(useCartStore.getState().totalItems).toBe(0);
  });
});
