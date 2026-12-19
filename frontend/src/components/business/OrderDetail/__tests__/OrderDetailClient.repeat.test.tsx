/**
 * «Повторить заказ»: позиция с отказом пропускается и называется в уведомлении
 * (spec-cart-add-stock-shortage). Стор корзины настоящий, замокан `cartService`.
 */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError, type AxiosResponse } from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OrderDetailClient } from '../OrderDetailClient';
import cartService from '@/services/cartService';
import { useCartStore } from '@/stores/cartStore';
import type { CartItem } from '@/types/cart';
import type { Order, OrderItem } from '@/types/order';

const mockToast = vi.hoisted(() => ({
  toast: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('@/components/ui', () => ({ useToast: () => mockToast }));
vi.mock('@/services/cartService');
// Разметка заказа здесь не проверяется — нужна только кнопка повтора
vi.mock('../OrderDetail', () => ({
  OrderDetail: ({ onRepeatOrder }: { onRepeatOrder: () => void }) => (
    <button type="button" onClick={onRepeatOrder}>
      Повторить заказ
    </button>
  ),
}));

const STOCK_REASON = 'Недостаточно товара на складе. Доступно: 4';
const TITLES = { partial: 'Частично добавлено', none: 'Ошибка' };

const orderItem = (variantId: number, name: string, extra: Partial<OrderItem> = {}): OrderItem => ({
  id: variantId,
  product: { id: variantId, name },
  variant: { id: variantId, is_active: true } as OrderItem['variant'],
  product_name: name,
  product_sku: `SKU-${variantId}`,
  variant_info: '',
  variant_size: '',
  variant_color: '',
  quantity: 1,
  unit_price: '100.00',
  total_price: '100.00',
  ...extra,
});

const cartItem = (variantId: number): CartItem => ({
  id: variantId,
  variant_id: variantId,
  product: { id: variantId, name: 'Мяч', slug: 'ball', image: null },
  variant: { sku: `SKU-${variantId}`, color_name: null, size_value: null },
  quantity: 1,
  unit_price: '100.00',
  total_price: '100.00',
  added_at: '2026-12-05T00:00:00Z',
});

const httpError = (status: number, data: unknown) =>
  new AxiosError(`Request failed with status code ${status}`, 'ERR', undefined, undefined, {
    status,
    data,
  } as AxiosResponse);

const refusal = () => httpError(400, { quantity: [STOCK_REASON] });
const outage = () => httpError(500, { detail: 'Internal Server Error' });

/** Варианты из `failures` отвечают ошибкой, остальные добавляются */
const mockAdd = (failures: Record<number, () => unknown> = {}) => {
  vi.mocked(cartService.add).mockImplementation(async variantId => {
    const failure = failures[variantId];
    if (failure) throw failure();
    return cartItem(variantId);
  });
};

const repeat = async (items: OrderItem[]) => {
  render(<OrderDetailClient order={{ id: 1, order_number: '1', items } as Order} />);
  fireEvent.click(screen.getByRole('button', { name: 'Повторить заказ' }));
  await waitFor(() =>
    expect(mockToast.toast.mock.calls.length + mockToast.success.mock.calls.length).toBe(1)
  );
};

const shownToast = () => mockToast.toast.mock.calls[0][0];

describe('OrderDetailClient: «Повторить заказ»', () => {
  beforeEach(() => {
    useCartStore.setState({ items: [], totalItems: 0, totalPrice: 0, isLoading: false });
    vi.mocked(cartService.get).mockRejectedValue(new Error('network'));
    mockAdd();
  });

  it('400: остальные позиции добавлены, отказ назван с причиной, размером и цветом', async () => {
    mockAdd({ 2: refusal });

    await repeat([
      orderItem(1, 'Мяч'),
      orderItem(2, 'Защита голени', { variant_size: '38', variant_color: 'Синий' }),
      orderItem(3, 'Капа', { variant_color: 'Белый' }),
    ]);

    expect(cartService.add).toHaveBeenCalledTimes(3);
    expect(shownToast()).toEqual({
      variant: 'warning',
      title: TITLES.partial,
      message: [
        'Добавлено 2 из 3 товаров',
        'Не добавлены:',
        `Защита голени (38, Синий) — ${STOCK_REASON}`,
      ].join('\n'),
      duration: 10000,
    });
  });

  it('500: строка «Не удалось добавить», технический текст не показан', async () => {
    mockAdd({ 2: outage, 3: refusal });

    await repeat([
      orderItem(1, 'Мяч'),
      orderItem(2, 'Капа', { variant_size: 'M' }),
      orderItem(3, 'Бинт'),
    ]);

    expect(shownToast().message).toBe(
      [
        'Добавлено 1 из 3 товаров',
        'Не добавлены:',
        `Бинт — ${STOCK_REASON}`,
        'Не удалось добавить: Капа (M). Попробуйте ещё раз',
      ].join('\n')
    );
  });

  it('больше трёх отказов каждого вида — «и ещё K»', async () => {
    mockAdd({
      1: refusal,
      2: refusal,
      3: refusal,
      4: refusal,
      5: refusal,
      6: outage,
      7: outage,
      8: outage,
      9: outage,
    });

    await repeat(Array.from({ length: 21 }, (_, i) => orderItem(i + 1, `Товар${i + 1}`)));

    expect(shownToast().message).toBe(
      [
        'Добавлено 12 из 21 товара',
        'Не добавлены:',
        `Товар1 — ${STOCK_REASON}`,
        `Товар2 — ${STOCK_REASON}`,
        `Товар3 — ${STOCK_REASON}`,
        'и ещё 2',
        'Не удалось добавить: Товар6, Товар7, Товар8 и ещё 1. Попробуйте ещё раз',
      ].join('\n')
    );
  });

  it('позиции без варианта или с неактивным вариантом — «Товар больше недоступен» без запроса', async () => {
    await repeat([
      orderItem(1, 'Мяч'),
      orderItem(2, 'Капа', { variant: null }),
      orderItem(3, 'Бинт', { variant: { id: 3, is_active: false } as OrderItem['variant'] }),
    ]);

    expect(cartService.add).toHaveBeenCalledTimes(1);
    expect(shownToast().message).toBe(
      [
        'Добавлено 1 из 3 товаров',
        'Не добавлены:',
        'Капа — Товар больше недоступен',
        'Бинт — Товар больше недоступен',
      ].join('\n')
    );
    // Запросов добавления с отказом не было — перечитывать нечего
    expect(cartService.get).not.toHaveBeenCalled();
  });

  // spec-cart-requests-no-retry: перечитывание внутри `addItem` отбрасывает следующее добавление
  it.each([
    ['без причины', outage, ['Не удалось добавить: Мяч. Попробуйте ещё раз']],
    ['с причиной', refusal, ['Не добавлены:', `Мяч — ${STOCK_REASON}`]],
  ])('отказ %s, дальше успех: после цикла корзина показывает состав сервера', async (_name, failure, refusalText) => {
    mockAdd({ 1: failure });
    // Ответ приходит позже, чем заканчивается цикл. Позиция 1 на сервере в корзине есть
    vi.mocked(cartService.get).mockImplementation(
      () =>
        new Promise(resolve =>
          setTimeout(
            () =>
              resolve({
                id: 1,
                items: [cartItem(1), cartItem(2)],
                total_items: 2,
                total_amount: '200.00',
                created_at: '',
                updated_at: '',
              }),
            0
          )
        )
    );

    await repeat([orderItem(1, 'Мяч'), orderItem(2, 'Капа')]);

    await waitFor(() =>
      expect(useCartStore.getState().items.map(item => item.variant_id)).toEqual([1, 2])
    );
    // Первое — из `addItem`, второе — после цикла
    expect(cartService.get).toHaveBeenCalledTimes(2);
    expect(shownToast().message).toBe(['Добавлено 1 из 2 товаров', ...refusalText].join('\n'));
  });

  it('не добавилось ничего: те же строки без счёта', async () => {
    mockAdd({ 1: refusal, 2: outage });

    await repeat([orderItem(1, 'Мяч'), orderItem(2, 'Капа')]);

    expect(shownToast()).toEqual({
      variant: 'error',
      title: TITLES.none,
      message: [
        'Не добавлены:',
        `Мяч — ${STOCK_REASON}`,
        'Не удалось добавить: Капа. Попробуйте ещё раз',
      ].join('\n'),
      duration: 10000,
    });
  });

  it.each([
    [1, 'Товар добавлен в корзину'],
    [2, 'Все 2 товара добавлены в корзину'],
    [5, 'Все 5 товаров добавлены в корзину'],
  ])('всё добавлено, позиций %i — «%s»', async (count, message) => {
    await repeat(Array.from({ length: count }, (_, i) => orderItem(i + 1, `Товар${i + 1}`)));

    expect(mockToast.success).toHaveBeenCalledWith(message, 'Товары добавлены');
    expect(mockToast.toast).not.toHaveBeenCalled();
    expect(cartService.get).not.toHaveBeenCalled();
  });
});
