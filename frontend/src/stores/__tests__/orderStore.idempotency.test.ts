/**
 * Жизненный цикл ключа идемпотентности в orderStore (spec-order-idempotency-key).
 *
 * Ключ живёт, пока исход прошлой отправки неизвестен: 201, 400 и 409 его сбрасывают,
 * прочие ответы и ошибки без ответа сохраняют. Правка корзины между отправками даёт
 * новый ключ. `outcomeUnknown` — только при 5xx и отсутствии ответа.
 */

import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { canRetryUnknownOrder, useOrderStore } from '../orderStore';
import { getCartEditRevision, resetCartEditRevisionForTests, useCartStore } from '../cartStore';
import ordersService, { OrderApiError } from '@/services/ordersService';
import cartService from '@/services/cartService';
import { mockSuccessOrder } from '../../__mocks__/handlers/ordersHandlers';
import type { CheckoutFormData } from '@/schemas/checkoutSchema';
import type { CartItem } from '@/types/cart';
import type { Order } from '@/types/order';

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

const item: CartItem = {
  id: 1,
  variant_id: 123,
  product: { id: 1, name: 'Мяч', slug: 'ball', image: null },
  variant: { sku: 'BALL-1', color_name: null, size_value: null },
  quantity: 1,
  unit_price: '100.00',
  total_price: '100.00',
  added_at: '2026-12-04T10:00:00Z',
};

const cartResponse = {
  id: 1,
  items: [item],
  total_items: 1,
  total_amount: '100.00',
  created_at: '2026-12-04T10:00:00Z',
  updated_at: '2026-12-04T10:00:00Z',
} as unknown as Awaited<ReturnType<typeof cartService.get>>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const serverError = () => new OrderApiError('Ошибка сервера. Попробуйте позже.', { status: 500 });
const noResponse = () =>
  new OrderApiError('Ошибка создания заказа. Попробуйте снова.', { noResponse: true });

let createOrderSpy: MockInstance<typeof ordersService.createOrder>;

/** Ключ, с которым ушла n-я отправка (5-й аргумент `ordersService.createOrder`). */
const sentKey = (call: number) => createOrderSpy.mock.calls[call][4];

const USER_ID = 7;

async function submit(userId: number | null = USER_ID, data = formData): Promise<unknown> {
  let thrown: unknown = null;
  await act(async () => {
    try {
      await useOrderStore.getState().createOrder(data, userId);
    } catch (error) {
      thrown = error;
    }
  });
  return thrown;
}

async function retry(userId: number | null = USER_ID): Promise<unknown> {
  let thrown: unknown = null;
  await act(async () => {
    try {
      await useOrderStore.getState().retryUnknownOrder(userId);
    } catch (error) {
      thrown = error;
    }
  });
  return thrown;
}

const canRetry = (userId: number | null = USER_ID) =>
  canRetryUnknownOrder(useOrderStore.getState(), userId);

function resetCart() {
  useCartStore.setState({
    items: [item],
    totalItems: 1,
    totalPrice: 100,
    isLoading: false,
    error: null,
    promoCode: null,
    discountType: null,
    discountValue: 0,
  });
}

describe('orderStore — ключ идемпотентности', () => {
  beforeEach(() => {
    resetCartEditRevisionForTests();
    useOrderStore.setState({
      currentOrder: null,
      isSubmitting: false,
      error: null,
      priceChanges: null,
      cartProblems: null,
      cartRefreshFailed: false,
      cartRefreshing: false,
      idempotencyKey: null,
      idempotencyKeyRevision: null,
      idempotencyKeyUserId: null,
      idempotencyKeyOutcomeUnknown: false,
      idempotencyKeyFormData: null,
      outcomeUnknown: false,
    });
    resetCart();
    createOrderSpy = vi.spyOn(ordersService, 'createOrder');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('первая отправка создаёт UUID v4 и передаёт его сервису', async () => {
    createOrderSpy.mockResolvedValueOnce(mockSuccessOrder as unknown as Order);

    await submit();

    expect(sentKey(0)).toMatch(UUID_RE);
  });

  it('201 сбрасывает ключ: следующий заказ — с новым', async () => {
    createOrderSpy.mockResolvedValue(mockSuccessOrder as unknown as Order);

    await submit();
    expect(useOrderStore.getState().idempotencyKey).toBeNull();
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);

    resetCart();
    await submit();
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it.each([
    ['400', () => new OrderApiError('Корзина пуста', { status: 400 })],
    [
      '409',
      () =>
        new OrderApiError('Цены изменились', {
          status: 409,
          code: 'prices_changed',
          priceChanges: { items: [], items_total: '100.00' },
        }),
    ],
  ])('%s сбрасывает ключ, приписки нет', async (_status, makeError) => {
    vi.spyOn(cartService, 'get').mockResolvedValue(cartResponse);
    createOrderSpy.mockRejectedValueOnce(makeError()).mockRejectedValueOnce(makeError());

    await submit();
    expect(useOrderStore.getState().idempotencyKey).toBeNull();
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);

    await submit();
    expect(sentKey(1)).toMatch(UUID_RE);
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it.each([401, 403, 404, 429])('%s сохраняет ключ, приписки нет', async status => {
    createOrderSpy
      .mockRejectedValueOnce(new OrderApiError('Отказ', { status }))
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);

    await submit();
    expect(useOrderStore.getState().idempotencyKey).toBe(sentKey(0));
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);

    await submit();
    expect(sentKey(1)).toBe(sentKey(0));
  });

  it.each([
    ['500', serverError],
    ['ERR_NETWORK', noResponse],
    ['ECONNABORTED', noResponse],
  ])('%s: ключ сохранён, исход неизвестен, повтор — с тем же ключом', async (_case, makeError) => {
    createOrderSpy
      .mockRejectedValueOnce(makeError())
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);

    await submit();
    const state = useOrderStore.getState();
    expect(state.idempotencyKey).toBe(sentKey(0));
    expect(state.outcomeUnknown).toBe(true);
    expect(state.error).toBeTruthy();

    await submit();
    expect(sentKey(1)).toBe(sentKey(0));
    expect(useOrderStore.getState().currentOrder?.id).toBe(mockSuccessOrder.id);
    expect(useOrderStore.getState().idempotencyKey).toBeNull();
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
  });

  it('новая отправка снимает приписку', async () => {
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockRejectedValueOnce(new OrderApiError('Корзина пуста', { status: 400 }));

    await submit();
    expect(useOrderStore.getState().outcomeUnknown).toBe(true);

    await submit();
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
  });

  it('локальная «Корзина пуста» до запроса ключ не трогает', async () => {
    createOrderSpy.mockRejectedValueOnce(serverError());
    await submit();
    const key = useOrderStore.getState().idempotencyKey;

    useCartStore.setState({ items: [], totalItems: 0, totalPrice: 0 });
    const error = await submit();

    expect((error as Error).message).toBe('Корзина пуста, невозможно оформить заказ');
    expect(createOrderSpy).toHaveBeenCalledTimes(1);
    expect(useOrderStore.getState().idempotencyKey).toBe(key);
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
  });

  it('устаревшие цены (STALE_CART_MESSAGE) ключ не трогают и снимают приписку', async () => {
    createOrderSpy.mockRejectedValueOnce(serverError());
    await submit();
    const key = useOrderStore.getState().idempotencyKey;

    useOrderStore.setState({ cartRefreshFailed: true });
    await submit();

    expect(createOrderSpy).toHaveBeenCalledTimes(1);
    expect(useOrderStore.getState().idempotencyKey).toBe(key);
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
  });

  it('clearOrder ключ не сбрасывает, но снимает приписку', async () => {
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);
    await submit();

    act(() => useOrderStore.getState().clearOrder());

    expect(useOrderStore.getState().idempotencyKey).toBe(sentKey(0));
    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
    await submit();
    expect(sentKey(1)).toBe(sentKey(0));
  });

  it('setError снимает приписку', async () => {
    createOrderSpy.mockRejectedValueOnce(serverError());
    await submit();

    act(() => useOrderStore.getState().setError('Корзина пуста, невозможно оформить заказ'));

    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
    expect(useOrderStore.getState().idempotencyKey).toBe(sentKey(0));
  });

  it.each([
    [
      'добавление',
      async () => {
        vi.spyOn(cartService, 'add').mockResolvedValueOnce({ ...item, id: 2, variant_id: 456 });
        await useCartStore.getState().addItem(456, 1);
      },
    ],
    [
      'изменение количества',
      async () => {
        vi.spyOn(cartService, 'update').mockResolvedValueOnce({ ...item, quantity: 2 });
        await useCartStore.getState().updateQuantity(item.id, 2);
      },
    ],
    [
      'удаление',
      async () => {
        vi.spyOn(cartService, 'remove').mockResolvedValueOnce(undefined);
        await useCartStore.getState().removeItem(item.id);
        resetCart();
      },
    ],
    [
      'очистка',
      async () => {
        vi.spyOn(cartService, 'clear').mockResolvedValueOnce(undefined);
        await useCartStore.getState().clearCart();
        resetCart();
      },
    ],
  ])('правка корзины (%s) после неизвестного исхода — новый ключ', async (_edit, edit) => {
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);
    await submit();

    await act(async () => {
      await edit();
    });
    await submit();

    expect(sentKey(1)).toMatch(UUID_RE);
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it.each([
    [
      'изменение количества',
      async () => {
        vi.spyOn(cartService, 'update').mockRejectedValueOnce(new Error('Сеть недоступна'));
        return useCartStore.getState().updateQuantity(item.id, 2);
      },
    ],
    [
      'удаление',
      async () => {
        vi.spyOn(cartService, 'remove').mockRejectedValueOnce(new Error('Сеть недоступна'));
        return useCartStore.getState().removeItem(item.id);
      },
    ],
  ])('неудачная правка корзины (%s) тоже даёт новый ключ', async (_edit, edit) => {
    // Отказ правки перечитывает корзину тихо — ответ подменён, сети нет
    vi.spyOn(cartService, 'get').mockResolvedValue(cartResponse);
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);
    await submit();
    const revisionBefore = getCartEditRevision();

    await act(async () => {
      const result = await edit();
      expect(result.success).toBe(false);
    });
    // Позиция вернулась на место — отправка не упирается в локальную пустую корзину
    resetCart();

    expect(getCartEditRevision()).toBe(revisionBefore + 1);
    await submit();
    expect(sentKey(1)).toMatch(UUID_RE);
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it('неудачный addItem параллельно с успешной правкой не откатывает счётчик', async () => {
    // Отказ добавления перечитывает корзину тихо — ответ подменён, сети нет
    vi.spyOn(cartService, 'get').mockResolvedValue(cartResponse);
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);
    await submit();
    const revisionBefore = getCartEditRevision();

    let rejectAdd: (error: Error) => void = () => {};
    vi.spyOn(cartService, 'add').mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectAdd = reject;
      })
    );
    vi.spyOn(cartService, 'update').mockResolvedValueOnce({ ...item, quantity: 3 });

    await act(async () => {
      const adding = useCartStore.getState().addItem(456, 1);
      await useCartStore.getState().updateQuantity(item.id, 3);
      rejectAdd(new Error('Сеть недоступна'));
      const result = await adding;
      expect(result.success).toBe(false);
    });

    expect(getCartEditRevision()).toBe(revisionBefore + 2);
    await submit();
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it('загрузка корзины с сервера, setItems и clearCartLocal ключ не меняют', async () => {
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce(mockSuccessOrder as unknown as Order);
    await submit();
    vi.spyOn(cartService, 'get').mockResolvedValueOnce(cartResponse);

    await act(async () => {
      await useCartStore.getState().fetchCart();
      useCartStore.getState().setItems([item]);
      useCartStore.getState().clearCartLocal();
    });
    resetCart();
    await submit();

    expect(getCartEditRevision()).toBe(0);
    expect(sentKey(1)).toBe(sentKey(0));
  });
});

describe('orderStore — повтор на опустевшем чекауте', () => {
  let retryOrderSpy: MockInstance<typeof ordersService.retryOrder>;

  beforeEach(() => {
    resetCartEditRevisionForTests();
    useOrderStore.setState({
      currentOrder: null,
      isSubmitting: false,
      error: null,
      priceChanges: null,
      cartProblems: null,
      cartRefreshFailed: false,
      cartRefreshing: false,
      idempotencyKey: null,
      idempotencyKeyRevision: null,
      idempotencyKeyUserId: null,
      idempotencyKeyOutcomeUnknown: false,
      idempotencyKeyFormData: null,
      outcomeUnknown: false,
    });
    resetCart();
    createOrderSpy = vi.spyOn(ordersService, 'createOrder');
    retryOrderSpy = vi.spyOn(ordersService, 'retryOrder');
    // Повтор сверяется с серверной корзиной: по умолчанию она пуста — заказ ушёл с ней
    vi.spyOn(cartService, 'get').mockResolvedValue({
      ...cartResponse,
      items: [],
      total_items: 0,
      total_amount: '0.00',
    } as unknown as Awaited<ReturnType<typeof cartService.get>>);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Отправка с неизвестным исходом, после которой сервер очистил корзину. */
  async function unknownOutcome(makeError = serverError) {
    createOrderSpy.mockRejectedValueOnce(makeError());
    await submit();
    act(() => useOrderStore.getState().clearOrder());
    useCartStore.setState({ items: [], totalItems: 0, totalPrice: 0 });
  }

  it.each([
    ['500', serverError],
    ['ERR_NETWORK', noResponse],
  ])('после %s повтор доступен и переживает clearOrder', async (_case, makeError) => {
    await unknownOutcome(makeError);

    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
    expect(canRetry()).toBe(true);
  });

  it('повтор шлёт тот же ключ и прежние данные формы; 201 — заказ, ключ израсходован', async () => {
    await unknownOutcome();
    retryOrderSpy.mockResolvedValueOnce(mockSuccessOrder as unknown as Order);

    await retry();

    expect(retryOrderSpy).toHaveBeenCalledTimes(1);
    expect(retryOrderSpy.mock.calls[0][0]).toEqual(formData);
    expect(retryOrderSpy.mock.calls[0][1]).toBe(sentKey(0));
    const state = useOrderStore.getState();
    expect(state.currentOrder?.id).toBe(mockSuccessOrder.id);
    expect(state.idempotencyKey).toBeNull();
    expect(canRetry()).toBe(false);
  });

  it('серверная корзина не пуста (наполнили в другой вкладке) — запроса нет', async () => {
    await unknownOutcome();
    vi.mocked(cartService.get).mockResolvedValue(cartResponse);

    const error = await retry();

    expect(error).toBeNull();
    expect(retryOrderSpy).not.toHaveBeenCalled();
    expect(useCartStore.getState().items).toHaveLength(1);
    const state = useOrderStore.getState();
    expect(state.isSubmitting).toBe(false);
    expect(state.currentOrder).toBeNull();
    expect(state.idempotencyKey).toBe(sentKey(0));
  });

  it('400 «Корзина пуста» на повторе — заказа нет, ключ сброшен, повтора больше нет', async () => {
    await unknownOutcome();
    retryOrderSpy.mockRejectedValueOnce(new OrderApiError('Корзина пуста', { status: 400 }));

    const error = await retry();

    expect(error).toBeInstanceOf(OrderApiError);
    expect(useOrderStore.getState().idempotencyKey).toBeNull();
    expect(canRetry()).toBe(false);
  });

  it('неизвестный исход повтора — ключ и повтор сохраняются, приписка есть', async () => {
    await unknownOutcome();
    retryOrderSpy.mockRejectedValueOnce(noResponse());

    await retry();

    const state = useOrderStore.getState();
    expect(state.idempotencyKey).toBe(sentKey(0));
    expect(state.outcomeUnknown).toBe(true);
    expect(state.error).toBeTruthy();
    expect(canRetry()).toBe(true);
  });

  it('401 на повторе не отменяет прежний неизвестный исход', async () => {
    await unknownOutcome();
    retryOrderSpy.mockRejectedValueOnce(new OrderApiError('Сессия истекла', { status: 401 }));

    await retry();

    expect(useOrderStore.getState().outcomeUnknown).toBe(false);
    expect(canRetry()).toBe(true);
  });

  it.each([401, 403, 404, 429])('%s без неизвестного исхода — повтора нет', async status => {
    createOrderSpy.mockRejectedValueOnce(new OrderApiError('Отказ', { status }));
    await submit();

    expect(useOrderStore.getState().idempotencyKey).toBe(sentKey(0));
    expect(canRetry()).toBe(false);
  });

  it('другой покупатель повтора не получает', async () => {
    await unknownOutcome();

    expect(canRetry(USER_ID + 1)).toBe(false);
    expect(canRetry(null)).toBe(false);
    await retry(USER_ID + 1);
    expect(retryOrderSpy).not.toHaveBeenCalled();
  });

  it('правка корзины после неизвестного исхода снимает повтор', async () => {
    await unknownOutcome();
    vi.spyOn(cartService, 'add').mockResolvedValueOnce({ ...item, id: 2, variant_id: 456 });

    await act(async () => {
      await useCartStore.getState().addItem(456, 1);
    });

    expect(canRetry()).toBe(false);
    await retry();
    expect(retryOrderSpy).not.toHaveBeenCalled();
  });

  it('тот же ключ у другого покупателя снимает признак неизвестного исхода прежнего', async () => {
    createOrderSpy
      .mockRejectedValueOnce(serverError())
      .mockRejectedValueOnce(new OrderApiError('Сессия истекла', { status: 401 }));
    await submit(USER_ID);
    await submit(USER_ID + 1);

    expect(sentKey(1)).toBe(sentKey(0));
    expect(canRetry(USER_ID)).toBe(false);
    expect(canRetry(USER_ID + 1)).toBe(false);
  });

  it('без покупателя (createOrder без userId) повтора нет', async () => {
    createOrderSpy.mockRejectedValueOnce(serverError());
    await act(async () => {
      await useOrderStore
        .getState()
        .createOrder(formData)
        .catch(() => {});
    });

    expect(useOrderStore.getState().idempotencyKeyOutcomeUnknown).toBe(true);
    expect(canRetry(null)).toBe(false);
  });
});
