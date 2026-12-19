/**
 * Ключ идемпотентности POST /orders/ (spec-order-idempotency-key).
 *
 * Транспорт подменён адаптером axios: он попадает в конфиг запроса, и `retryRequest`
 * (голый `axios` с тем же конфигом) идёт через него же. Так видны заголовки каждой
 * попытки, а паузы 1+2+4 с между повторами проматываются фейковыми таймерами.
 */

import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import apiClient from '../api-client';
import ordersService, { OrderApiError, isOrderOutcomeUnknown } from '../ordersService';
import { mockSuccessOrder } from '../../__mocks__/handlers/ordersHandlers';
import type { CheckoutFormData } from '@/schemas/checkoutSchema';
import type { CartItem } from '@/types/cart';

const KEY = '0b7c6f8e-3d1a-4c2b-9e5f-1a2b3c4d5e6f';

const formData: CheckoutFormData = {
  email: 'test@example.com',
  phone: '+79001234567',
  firstName: 'Иван',
  lastName: 'Петров',
  city: 'Москва',
  street: 'Ленина',
  house: '10',
  postalCode: '123456',
  deliveryMethod: 'courier',
  paymentMethod: 'card',
  comment: '',
};

const cartItems: CartItem[] = [
  {
    id: 1,
    variant_id: 123,
    product: { id: 1, name: 'Мяч', slug: 'ball', image: null },
    variant: { sku: 'BALL-1', color_name: null, size_value: null },
    quantity: 1,
    unit_price: '100.00',
    total_price: '100.00',
    added_at: '2026-12-04T10:00:00Z',
  },
];

function headerOf(config: InternalAxiosRequestConfig, name: string): unknown {
  const headers = config.headers as unknown as {
    get?: (header: string) => unknown;
    [key: string]: unknown;
  };
  return typeof headers.get === 'function' ? headers.get(name) : headers[name];
}

function httpError(config: InternalAxiosRequestConfig, status: number, data: unknown = {}) {
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_RESPONSE', config, {}, {
    status,
    statusText: '',
    data,
    headers: {},
    config,
  });
}

const originalAdapter = apiClient.defaults.adapter;

function useAdapter(adapter: AxiosAdapter) {
  apiClient.defaults.adapter = adapter;
}

describe('ordersService.createOrder — Idempotency-Key', () => {
  afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('передаёт ключ заголовком, в теле его нет', async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    useAdapter(async config => {
      seen.push(config);
      return { data: mockSuccessOrder, status: 201, statusText: '', headers: {}, config };
    });

    await ordersService.createOrder(formData, cartItems, undefined, null, KEY);

    expect(seen).toHaveLength(1);
    expect(headerOf(seen[0], 'Idempotency-Key')).toBe(KEY);
    expect(String(seen[0].data)).not.toContain(KEY);
  });

  it('без ключа заголовка нет', async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    useAdapter(async config => {
      seen.push(config);
      return { data: mockSuccessOrder, status: 201, statusText: '', headers: {}, config };
    });

    await ordersService.createOrder(formData, cartItems);

    expect(headerOf(seen[0], 'Idempotency-Key')).toBeFalsy();
  });

  it('заголовок есть во всех попытках retryRequest', async () => {
    vi.useFakeTimers();
    const keys: unknown[] = [];
    useAdapter(async config => {
      keys.push(headerOf(config, 'Idempotency-Key'));
      if (keys.length < 5) throw httpError(config, keys.length % 2 ? 500 : 503);
      return { data: mockSuccessOrder, status: 201, statusText: '', headers: {}, config };
    });

    const pending = ordersService.createOrder(formData, cartItems, undefined, null, KEY);
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000);
    const order = await pending;

    expect(order.id).toBe(mockSuccessOrder.id);
    // Исходная попытка, повтор сразу и три повтора после 1, 2 и 4 с
    expect(keys).toEqual([KEY, KEY, KEY, KEY, KEY]);
  });

  it('5xx после всех повторов — исход неизвестен', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    useAdapter(async config => {
      attempts += 1;
      throw httpError(config, 500);
    });

    const pending = ordersService.createOrder(formData, cartItems, undefined, null, KEY);
    const caught = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(7000);
    const error = await caught;

    expect(attempts).toBe(5);
    expect(error).toBeInstanceOf(OrderApiError);
    expect((error as OrderApiError).status).toBe(500);
    expect((error as OrderApiError).noResponse).toBe(false);
    expect(isOrderOutcomeUnknown(error)).toBe(true);
  });

  it.each([502, 504])('%s — исход неизвестен', async status => {
    useAdapter(async config => {
      throw httpError(config, status);
    });

    const error = await ordersService
      .createOrder(formData, cartItems, undefined, null, KEY)
      .catch((e: unknown) => e);

    expect(isOrderOutcomeUnknown(error)).toBe(true);
    expect((error as OrderApiError).message).toBe('Ошибка сервера. Попробуйте позже.');
  });

  it.each(['ERR_NETWORK', 'ECONNABORTED'])(
    '%s без ответа — noResponse и исход неизвестен',
    async code => {
      useAdapter(async config => {
        throw new AxiosError('no response', code, config, {});
      });

      const error = await ordersService
        .createOrder(formData, cartItems, undefined, null, KEY)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(OrderApiError);
      expect((error as OrderApiError).noResponse).toBe(true);
      expect((error as OrderApiError).status).toBeUndefined();
      expect(isOrderOutcomeUnknown(error)).toBe(true);
    }
  );

  it.each([400, 409])('%s — исход известен', async status => {
    useAdapter(async config => {
      throw httpError(config, status, { code: 'prices_changed', detail: 'Отказ', items: [] });
    });

    const error = await ordersService
      .createOrder(formData, cartItems, undefined, null, KEY)
      .catch((e: unknown) => e);

    expect((error as OrderApiError).noResponse).toBe(false);
    expect(isOrderOutcomeUnknown(error)).toBe(false);
  });

  it.each([
    [400, '<html><body><h1>400 Bad Request</h1></body></html>'],
    [400, 'Bad Request'],
    [400, ''],
    [400, null],
    [409, '<html><body><h1>409 Conflict</h1></body></html>'],
    [409, 'Conflict'],
  ])('%s с телом не-JSON (%j) — OrderApiError со статусом, без разметки', async (status, body) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useAdapter(async config => {
      throw httpError(config, status, body);
    });

    const error = await ordersService
      .createOrder(formData, cartItems, undefined, null, KEY)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OrderApiError);
    expect((error as OrderApiError).status).toBe(status);
    expect((error as OrderApiError).code).toBeUndefined();
    expect((error as OrderApiError).message).not.toContain('<');
    expect(isOrderOutcomeUnknown(error)).toBe(false);
  });
});

describe('ordersService.retryOrder', () => {
  afterEach(() => {
    apiClient.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('шлёт ключ и данные формы без локальной проверки корзины', async () => {
    const seen: InternalAxiosRequestConfig[] = [];
    useAdapter(async config => {
      seen.push(config);
      return { data: mockSuccessOrder, status: 201, statusText: '', headers: {}, config };
    });

    const order = await ordersService.retryOrder(formData, KEY, null);

    expect(order.id).toBe(mockSuccessOrder.id);
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe('post');
    expect(headerOf(seen[0], 'Idempotency-Key')).toBe(KEY);
    const payload = JSON.parse(String(seen[0].data)) as Record<string, unknown>;
    expect(payload.customer_email).toBe(formData.email);
    expect(payload).not.toHaveProperty('items');
  });

  it('400 «Корзина пуста» — OrderApiError со статусом 400', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useAdapter(async config => {
      throw httpError(config, 400, { non_field_errors: ['Корзина пуста'] });
    });

    const error = await ordersService.retryOrder(formData, KEY).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(OrderApiError);
    expect((error as OrderApiError).status).toBe(400);
    expect((error as OrderApiError).message).toBe('Корзина пуста');
  });
});

describe('isOrderOutcomeUnknown', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it.each([401, 403, 404, 429])('%s — исход известен', status => {
    expect(isOrderOutcomeUnknown(new OrderApiError('x', { status }))).toBe(false);
  });

  it('не OrderApiError — исход известен', () => {
    expect(isOrderOutcomeUnknown(new Error('Корзина пуста'))).toBe(false);
  });
});
