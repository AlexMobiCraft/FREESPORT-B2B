/**
 * Cart Store Tests
 * Обновлено для async API с variant_id (Story 12.3)
 */
import { AxiosError, type AxiosResponse } from 'axios';
import { useCartStore } from '../cartStore';
import cartService from '@/services/cartService';
import type { CartItem } from '@/types/cart';

// Mock cartService
vi.mock('@/services/cartService');

const mockCartItem: CartItem = {
  id: 1,
  variant_id: 101,
  product: {
    id: 1,
    name: 'Test Product',
    slug: 'test-product',
    image: '/test.jpg',
  },
  variant: {
    sku: 'TEST-SKU-001',
    color_name: 'Красный',
    size_value: 'L',
  },
  quantity: 2,
  unit_price: '100.00',
  total_price: '200.00',
  added_at: new Date().toISOString(),
};

describe('cartStore', () => {
  beforeEach(() => {
    // Очищаем store перед каждым тестом
    useCartStore.setState({
      items: [],
      totalItems: 0,
      totalPrice: 0,
      isLoading: false,
      error: null,
    });

    // Сбрасываем моки
    vi.clearAllMocks();
  });

  describe('addItem (async)', () => {
    test('successfully adds new variant to cart', async () => {
      // Arrange
      vi.mocked(cartService.add).mockResolvedValue(mockCartItem);

      // Act
      const store = useCartStore.getState();
      const result = await store.addItem(101, 2);

      // Assert
      expect(result.success).toBe(true);
      expect(cartService.add).toHaveBeenCalledWith(101, 2);

      const state = useCartStore.getState();
      expect(state.items).toHaveLength(1);
      expect(state.items[0].variant_id).toBe(101);
      expect(state.items[0].quantity).toBe(2);
      expect(state.totalItems).toBe(2);
      expect(state.totalPrice).toBe(200);
    });

    test('handles API error with rollback', async () => {
      // Arrange
      vi.mocked(cartService.add).mockRejectedValue(new Error('Product out of stock'));

      // Act
      const store = useCartStore.getState();
      const result = await store.addItem(101, 1);

      // Assert: технический текст клиенту не показывается, `error` стора не ставится
      expect(result).toEqual({
        success: false,
        error: 'Не удалось добавить товар в корзину. Попробуйте ещё раз',
      });

      const state = useCartStore.getState();
      expect(state.items).toHaveLength(0); // Rollback successful
      expect(state.totalItems).toBe(0);
      expect(state.error).toBeNull();
      expect(state.isLoading).toBe(false);
    });

    test('performs optimistic update before API call', async () => {
      // Arrange
      vi.mocked(cartService.add).mockImplementation(
        () => new Promise(resolve => setTimeout(() => resolve(mockCartItem), 100))
      );

      // Act
      const store = useCartStore.getState();
      const promise = store.addItem(101, 2);

      // Assert - optimistic update должен произойти мгновенно
      const stateBeforeResolve = useCartStore.getState();
      expect(stateBeforeResolve.items.length).toBeGreaterThan(0); // Temporary item added
      expect(stateBeforeResolve.isLoading).toBe(true);

      await promise;

      // После resolve - реальные данные
      const stateFinal = useCartStore.getState();
      expect(stateFinal.items[0].variant_id).toBe(101);
      expect(stateFinal.isLoading).toBe(false);
    });
  });

  // Отказ добавления (spec-cart-add-stock-shortage)
  describe('addItem: отказ', () => {
    const FAILED = 'Не удалось добавить товар в корзину. Попробуйте ещё раз';
    const REASON = 'Недостаточно товара на складе. Доступно: 4';

    const httpError = (status: number, data: unknown) =>
      new AxiosError(
        `Request failed with status code ${status}`,
        'ERR_BAD_REQUEST',
        undefined,
        undefined,
        { status, data } as AxiosResponse
      );

    const cartOf = (items: CartItem[]) => ({
      id: 1,
      items,
      total_items: 0,
      total_amount: '0',
      created_at: '',
      updated_at: '',
    });

    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    /** Добавление в полёте: ответ задаётся тестом */
    const pendingAdd = () => {
      let resolve!: (item: CartItem) => void;
      let reject!: (reason: unknown) => void;
      vi.mocked(cartService.add).mockReturnValueOnce(
        new Promise<CartItem>((res, rej) => {
          resolve = res;
          reject = rej;
        })
      );
      return { resolve, reject };
    };

    test('400: причина сервера, serverReason и тихое перечитывание', async () => {
      vi.mocked(cartService.add).mockRejectedValue(httpError(400, { quantity: [REASON] }));
      vi.mocked(cartService.get).mockResolvedValue(cartOf([{ ...mockCartItem, quantity: 4 }]));

      const result = await useCartStore.getState().addItem(101, 1);

      expect(result).toEqual({ success: false, error: REASON, serverReason: true });
      await flush();
      expect(cartService.get).toHaveBeenCalledTimes(1);
      const state = useCartStore.getState();
      expect(state.items.map(item => item.quantity)).toEqual([4]);
      expect(state.totalItems).toBe(4);
      expect(state.error).toBeNull();
    });

    // Сервер мог добавить товар, а ответ не дошёл (spec-cart-requests-no-retry)
    const failuresWithoutReason: Array<[string, () => AxiosError]> = [
      ['500', () => httpError(500, { detail: 'Internal Server Error' })],
      ['503', () => httpError(503, '')],
      ['сеть', () => new AxiosError('Network Error', 'ERR_NETWORK')],
      ['таймаут', () => new AxiosError('timeout exceeded', 'ECONNABORTED')],
    ];

    test.each(failuresWithoutReason)(
      '%s: русский текст без причины, добавленное сервером видно после перечитывания',
      async (_name, makeError) => {
        vi.mocked(cartService.add).mockRejectedValue(makeError());
        vi.mocked(cartService.get).mockResolvedValue(cartOf([mockCartItem]));

        const result = await useCartStore.getState().addItem(101, 2);

        expect(result).toEqual({ success: false, error: FAILED });
        await flush();
        expect(cartService.get).toHaveBeenCalledTimes(1);
        const state = useCartStore.getState();
        expect(state.items).toEqual([mockCartItem]);
        expect(state.totalItems).toBe(2);
        expect(state.error).toBeNull();
      }
    );

    test('обрыв, перечитывание не удалось — прежний список, `error` не ставится', async () => {
      const previous = { ...mockCartItem, id: 7, variant_id: 107 };
      useCartStore.getState().setItems([previous]);
      vi.mocked(cartService.add).mockRejectedValue(new AxiosError('Network Error', 'ERR_NETWORK'));
      vi.mocked(cartService.get).mockRejectedValue(new Error('network'));

      await useCartStore.getState().addItem(101, 1);
      await flush();

      expect(cartService.get).toHaveBeenCalledTimes(1);
      expect(useCartStore.getState().items).toEqual([previous]);
      expect(useCartStore.getState().error).toBeNull();
    });

    test('временная позиция помечена isPending', async () => {
      const add = pendingAdd();
      const adding = useCartStore.getState().addItem(101, 2);

      expect(useCartStore.getState().items.map(item => item.isPending)).toEqual([true]);

      add.resolve(mockCartItem);
      await adding;
      expect(useCartStore.getState().items.map(item => item.isPending)).toEqual([undefined]);
    });

    test('отказ не затирает перечитанную корзину: снимается только временная позиция', async () => {
      useCartStore.getState().setItems([{ ...mockCartItem, quantity: 1 }]);
      const add = pendingAdd();
      const adding = useCartStore.getState().addItem(102, 1);

      // Пока добавление в полёте, корзина перечитана (например, `fetchCart` страницы корзины)
      const fresh = [
        { ...mockCartItem, quantity: 3 },
        { ...mockCartItem, id: 7, variant_id: 107, quantity: 1 },
      ];
      useCartStore.getState().setItems(fresh);
      // Перечитывание после отказа не удаётся — виден только откат
      vi.mocked(cartService.get).mockRejectedValue(new Error('network'));
      add.reject(new Error('network'));
      await adding;

      expect(useCartStore.getState().items).toEqual(fresh);
      expect(useCartStore.getState().totalItems).toBe(4);
    });

    test('тихое перечитывание отбрасывается, пока добавление в полёте', async () => {
      const add = pendingAdd();
      const adding = useCartStore.getState().addItem(101, 2);
      vi.mocked(cartService.get).mockResolvedValue(cartOf([]));

      await useCartStore.getState().refetchSilently();

      expect(useCartStore.getState().items).toHaveLength(1);
      add.resolve(mockCartItem);
      await adding;
      expect(useCartStore.getState().items).toEqual([mockCartItem]);
    });

    test('перечитывание, начатое до clearCartLocal, не возвращает позиции', async () => {
      let resolve!: (cart: ReturnType<typeof cartOf>) => void;
      vi.mocked(cartService.get).mockReturnValue(
        new Promise(res => {
          resolve = res;
        })
      );

      const refetching = useCartStore.getState().refetchSilently();
      useCartStore.getState().clearCartLocal();
      resolve(cartOf([mockCartItem]));
      await refetching;

      expect(useCartStore.getState().items).toEqual([]);
      expect(useCartStore.getState().totalItems).toBe(0);
    });
  });

  describe('removeItem (async)', () => {
    test('successfully removes item from cart', async () => {
      // Arrange
      useCartStore.setState({
        items: [mockCartItem],
        totalItems: 2,
        totalPrice: 200,
      });
      vi.mocked(cartService.remove).mockResolvedValue();

      // Act
      const store = useCartStore.getState();
      const result = await store.removeItem(1);

      // Assert
      expect(result.success).toBe(true);
      expect(cartService.remove).toHaveBeenCalledWith(1);

      const state = useCartStore.getState();
      expect(state.items).toHaveLength(0);
      expect(state.totalItems).toBe(0);
      expect(state.totalPrice).toBe(0);
    });

    test('handles API error with rollback', async () => {
      // Arrange
      useCartStore.setState({
        items: [mockCartItem],
        totalItems: 2,
        totalPrice: 200,
      });
      vi.mocked(cartService.remove).mockRejectedValue(new Error('Network error'));

      // Act
      const store = useCartStore.getState();
      const result = await store.removeItem(1);

      // Assert
      expect(result.success).toBe(false);

      const state = useCartStore.getState();
      expect(state.items).toHaveLength(1); // Rollback - item still present
      expect(state.items[0].id).toBe(1);
    });
  });

  describe('updateQuantity (async)', () => {
    test('successfully updates item quantity', async () => {
      // Arrange
      useCartStore.setState({
        items: [mockCartItem],
        totalItems: 2,
        totalPrice: 200,
      });

      const updatedItem = { ...mockCartItem, quantity: 5, total_price: '500.00' };
      vi.mocked(cartService.update).mockResolvedValue(updatedItem);

      // Act
      const store = useCartStore.getState();
      const result = await store.updateQuantity(1, 5);

      // Assert
      expect(result.success).toBe(true);
      expect(cartService.update).toHaveBeenCalledWith(1, 5);

      const state = useCartStore.getState();
      expect(state.items[0].quantity).toBe(5);
      expect(state.totalItems).toBe(5);
      expect(state.totalPrice).toBe(500);
    });

    test('handles API error with rollback', async () => {
      // Arrange
      useCartStore.setState({
        items: [mockCartItem],
        totalItems: 2,
        totalPrice: 200,
      });
      vi.mocked(cartService.update).mockRejectedValue(new Error('Invalid quantity'));

      // Act
      const store = useCartStore.getState();
      const result = await store.updateQuantity(1, 10);

      // Assert
      expect(result.success).toBe(false);

      const state = useCartStore.getState();
      expect(state.items[0].quantity).toBe(2); // Rollback - original quantity
      expect(state.totalItems).toBe(2);
    });
  });

  // Отказ изменения или удаления: откат только своей позиции, без `error`,
  // тихое перечитывание (spec-cart-problem-items-highlight)
  describe('rejected edits: own item rollback and silent refetch', () => {
    const itemA: CartItem = { ...mockCartItem, id: 1, quantity: 10, total_price: '1000.00' };
    const itemB: CartItem = { ...mockCartItem, id: 2, variant_id: 102, quantity: 1 };
    const itemC: CartItem = { ...mockCartItem, id: 3, variant_id: 103, quantity: 1 };

    const cartOf = (items: CartItem[]) => ({
      id: 1,
      items,
      total_items: items.reduce((sum, item) => sum + item.quantity, 0),
      total_amount: '0',
      created_at: '',
      updated_at: '',
    });

    function deferred<T>() {
      let resolve!: (value: T) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    /** Дождаться, пока отработают промисы в очереди микрозадач */
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    beforeEach(() => {
      useCartStore.getState().setItems([itemA, itemB, itemC]);
    });

    test('updateQuantity: позиция вернулась, error не ставится, корзина перечитана', async () => {
      vi.mocked(cartService.update).mockRejectedValue(new Error('400'));
      const fresh = { ...itemA, order_problem: null, quantity: 3 };
      vi.mocked(cartService.get).mockResolvedValue(cartOf([fresh, itemB, itemC]));

      const result = await useCartStore.getState().updateQuantity(1, 9);

      expect(result.success).toBe(false);
      expect(useCartStore.getState().error).toBeNull();
      expect(useCartStore.getState().isLoading).toBe(false);
      await flush();
      expect(cartService.get).toHaveBeenCalledTimes(1);
      expect(useCartStore.getState().items.map(item => item.quantity)).toEqual([3, 1, 1]);
    });

    test('updateQuantity: уведомление не ждёт перечитывания', async () => {
      vi.mocked(cartService.update).mockRejectedValue(new Error('400'));
      const get = deferred<ReturnType<typeof cartOf>>();
      vi.mocked(cartService.get).mockReturnValue(get.promise);

      const result = await useCartStore.getState().updateQuantity(1, 9);

      // Ответ уже есть, перечитывание ещё в полёте
      expect(result.success).toBe(false);
      expect(useCartStore.getState().items[0].quantity).toBe(10);
      get.resolve(cartOf([itemA, itemB, itemC]));
      await flush();
    });

    test('removeItem: позиция вернулась на своё место, error не ставится', async () => {
      vi.mocked(cartService.remove).mockRejectedValue(new Error('network'));
      vi.mocked(cartService.get).mockRejectedValue(new Error('network'));

      const result = await useCartStore.getState().removeItem(2);
      await flush();

      expect(result.success).toBe(false);
      const state = useCartStore.getState();
      expect(state.error).toBeNull();
      expect(state.isLoading).toBe(false);
      // Перечитывание не удалось — прежний список
      expect(state.items.map(item => item.id)).toEqual([1, 2, 3]);
      expect(state.totalItems).toBe(12);
    });

    test('откат возвращает только свою позицию: параллельная правка соседней сохраняется', async () => {
      const failA = deferred<CartItem>();
      vi.mocked(cartService.update).mockImplementation(id =>
        id === 1 ? failA.promise : Promise.resolve({ ...itemB, quantity: 4 })
      );
      vi.mocked(cartService.get).mockRejectedValue(new Error('network'));

      const pendingA = useCartStore.getState().updateQuantity(1, 9);
      await useCartStore.getState().updateQuantity(2, 4);
      failA.reject(new Error('400'));
      await pendingA;
      await flush();

      expect(useCartStore.getState().items.map(item => item.quantity)).toEqual([10, 4, 1]);
    });

    test('ответ перечитывания отбрасывается, если во время него идёт правка', async () => {
      vi.mocked(cartService.update).mockRejectedValueOnce(new Error('400'));
      const get = deferred<ReturnType<typeof cartOf>>();
      vi.mocked(cartService.get).mockReturnValue(get.promise);

      await useCartStore.getState().updateQuantity(1, 9);

      // Пока GET в полёте, клиент меняет соседнюю позицию; PATCH ещё не ответил
      const patchB = deferred<CartItem>();
      vi.mocked(cartService.update).mockReturnValueOnce(patchB.promise);
      const pendingB = useCartStore.getState().updateQuantity(2, 5);

      // Устаревший ответ: у B ещё прежнее количество
      get.resolve(cartOf([itemA, itemB, itemC]));
      await flush();
      expect(useCartStore.getState().items[1].quantity).toBe(5);

      patchB.resolve({ ...itemB, quantity: 5 });
      await pendingB;
      expect(useCartStore.getState().items[1].quantity).toBe(5);
    });

    test('removeItem: после отказа корзина перечитывается — позиция, удалённая сервером, пропадает', async () => {
      vi.mocked(cartService.remove).mockRejectedValue(new Error('404'));
      const get = deferred<ReturnType<typeof cartOf>>();
      vi.mocked(cartService.get).mockReturnValue(get.promise);

      const result = await useCartStore.getState().removeItem(2);
      // Сразу после отказа позиция возвращена на место
      expect(result.success).toBe(false);
      expect(useCartStore.getState().items.map(item => item.id)).toEqual([1, 2, 3]);

      get.resolve(cartOf([itemA, itemC]));
      await flush();

      expect(cartService.get).toHaveBeenCalledTimes(1);
      expect(useCartStore.getState().items.map(item => item.id)).toEqual([1, 3]);
      expect(useCartStore.getState().error).toBeNull();
    });

    test('ответ перечитывания отбрасывается, если во время него идёт удаление соседней позиции', async () => {
      vi.mocked(cartService.update).mockRejectedValueOnce(new Error('400'));
      const get = deferred<ReturnType<typeof cartOf>>();
      vi.mocked(cartService.get).mockReturnValue(get.promise);

      await useCartStore.getState().updateQuantity(1, 9);

      // Пока GET в полёте, клиент удаляет соседнюю позицию; DELETE ещё не ответил
      const removeB = deferred<void>();
      vi.mocked(cartService.remove).mockReturnValueOnce(removeB.promise);
      const pendingRemove = useCartStore.getState().removeItem(2);

      // Устаревший ответ: в нём ещё есть B
      get.resolve(cartOf([itemA, itemB, itemC]));
      await flush();
      expect(useCartStore.getState().items.map(item => item.id)).toEqual([1, 3]);

      removeB.resolve();
      expect((await pendingRemove).success).toBe(true);
      expect(useCartStore.getState().items.map(item => item.id)).toEqual([1, 3]);
    });

    test('ответ перечитывания отбрасывается, если за время запроса правка началась и закончилась', async () => {
      vi.mocked(cartService.update).mockRejectedValueOnce(new Error('400'));
      const get = deferred<ReturnType<typeof cartOf>>();
      vi.mocked(cartService.get).mockReturnValue(get.promise);

      await useCartStore.getState().updateQuantity(1, 9);

      vi.mocked(cartService.update).mockResolvedValueOnce({ ...itemB, quantity: 5 });
      await useCartStore.getState().updateQuantity(2, 5);

      get.resolve(cartOf([itemA, itemB, itemC]));
      await flush();

      expect(useCartStore.getState().items[1].quantity).toBe(5);
    });
  });

  // Причина отказа из тела ответа 400 — в `error` с `serverReason`
  describe('rejected edits: server reason', () => {
    const httpError = (status: number, data: unknown) =>
      new AxiosError(
        `Request failed with status code ${status}`,
        'ERR_BAD_REQUEST',
        undefined,
        undefined,
        { status, data } as AxiosResponse
      );

    beforeEach(() => {
      useCartStore.getState().setItems([{ ...mockCartItem, quantity: 10 }]);
      vi.mocked(cartService.get).mockRejectedValue(new Error('network'));
    });

    test.each([
      ['поле ответа', { quantity: 'Недостаточно товара на складе. Доступно: 40' }],
      ['список полей', { non_field_errors: ['Недостаточно товара на складе. Доступно: 40'] }],
      ['список строк', ['Недостаточно товара на складе. Доступно: 40']],
      ['detail', { detail: 'Недостаточно товара на складе. Доступно: 40' }],
    ])('updateQuantity: 400, %s — причина в error', async (_name, body) => {
      vi.mocked(cartService.update).mockRejectedValue(httpError(400, body));

      const result = await useCartStore.getState().updateQuantity(1, 150);

      expect(result).toEqual({
        success: false,
        error: 'Недостаточно товара на складе. Доступно: 40',
        serverReason: true,
      });
    });

    test('removeItem: 400 с detail — причина в error', async () => {
      vi.mocked(cartService.remove).mockRejectedValue(
        httpError(400, { detail: 'Позицию нельзя удалить' })
      );

      const result = await useCartStore.getState().removeItem(1);

      expect(result).toEqual({
        success: false,
        error: 'Позицию нельзя удалить',
        serverReason: true,
      });
    });

    test.each([
      ['500', () => httpError(500, { detail: 'Internal Server Error' })],
      ['сеть', () => new AxiosError('Network Error', 'ERR_NETWORK')],
    ])('updateQuantity: %s — без причины от сервера', async (_name, makeError) => {
      vi.mocked(cartService.update).mockRejectedValue(makeError());

      const result = await useCartStore.getState().updateQuantity(1, 150);

      expect(result.success).toBe(false);
      expect(result.serverReason).toBeUndefined();
    });
  });

  describe('clearCart (async)', () => {
    test('successfully clears all items', async () => {
      // Arrange
      useCartStore.setState({
        items: [mockCartItem],
        totalItems: 2,
        totalPrice: 200,
      });
      vi.mocked(cartService.clear).mockResolvedValue();

      // Act
      const store = useCartStore.getState();
      await store.clearCart();

      // Assert
      expect(cartService.clear).toHaveBeenCalled();

      const state = useCartStore.getState();
      expect(state.items).toHaveLength(0);
      expect(state.totalItems).toBe(0);
      expect(state.totalPrice).toBe(0);
    });

    test('handles API error with rollback', async () => {
      // Arrange
      useCartStore.setState({
        items: [mockCartItem],
        totalItems: 2,
        totalPrice: 200,
      });
      vi.mocked(cartService.clear).mockRejectedValue(new Error('Server error'));

      // Act
      const store = useCartStore.getState();
      await store.clearCart();

      // Assert
      const state = useCartStore.getState();
      expect(state.items).toHaveLength(1); // Rollback - items restored
      expect(state.error).toBeTruthy();
    });

    const cartOf = (items: CartItem[]) => ({
      id: 1,
      items,
      total_items: 0,
      total_amount: '0',
      created_at: '',
      updated_at: '',
    });

    const flush = () => new Promise(resolve => setTimeout(resolve, 0));

    test('отказ: прежний список и ошибка, затем состав с сервера', async () => {
      useCartStore.getState().setItems([mockCartItem]);
      vi.mocked(cartService.clear).mockRejectedValue(new Error('Server error'));
      let resolve!: (cart: ReturnType<typeof cartOf>) => void;
      vi.mocked(cartService.get).mockReturnValue(
        new Promise(res => {
          resolve = res;
        })
      );

      await useCartStore.getState().clearCart();

      expect(useCartStore.getState().items).toEqual([mockCartItem]);
      expect(useCartStore.getState().error).toBe('Server error');
      expect(useCartStore.getState().isLoading).toBe(false);

      resolve(cartOf([]));
      await flush();

      expect(cartService.get).toHaveBeenCalledTimes(1);
      expect(useCartStore.getState().items).toEqual([]);
      expect(useCartStore.getState().totalItems).toBe(0);
      expect(useCartStore.getState().error).toBe('Server error');
    });

    test.each([
      ['удалась', () => vi.mocked(cartService.clear).mockResolvedValue()],
      ['не удалась', () => vi.mocked(cartService.clear).mockRejectedValue(new Error('500'))],
    ])('перечитывание, начатое до очистки, отбрасывается: очистка %s', async (_name, mock) => {
      useCartStore.getState().setItems([mockCartItem]);
      let resolve!: (cart: ReturnType<typeof cartOf>) => void;
      vi.mocked(cartService.get)
        .mockReturnValueOnce(
          new Promise(res => {
            resolve = res;
          })
        )
        // Перечитывание после отказа самой очистки не удаётся
        .mockRejectedValue(new Error('network'));
      mock();

      const refetching = useCartStore.getState().refetchSilently();
      await useCartStore.getState().clearCart();
      const afterClear = useCartStore.getState().items;
      resolve(cartOf([{ ...mockCartItem, id: 9 }]));
      await refetching;

      expect(useCartStore.getState().items).toEqual(afterClear);
    });

    test('перечитывание отбрасывается, пока очистка в полёте, и снова работает после неё', async () => {
      useCartStore.getState().setItems([mockCartItem]);
      let finishClear!: () => void;
      vi.mocked(cartService.clear).mockReturnValue(
        new Promise<void>(res => {
          finishClear = res;
        })
      );
      vi.mocked(cartService.get).mockResolvedValue(cartOf([mockCartItem]));

      const clearing = useCartStore.getState().clearCart();
      await useCartStore.getState().refetchSilently();
      expect(useCartStore.getState().items).toEqual([]);

      finishClear();
      await clearing;
      await useCartStore.getState().refetchSilently();
      expect(useCartStore.getState().items).toEqual([mockCartItem]);
    });
  });

  describe('getTotalItems', () => {
    test('returns correct total items count', () => {
      // Arrange
      useCartStore.setState({
        items: [
          { ...mockCartItem, id: 1, quantity: 2 },
          { ...mockCartItem, id: 2, quantity: 3 },
        ],
        totalItems: 5,
        totalPrice: 500,
      });

      // Act
      const store = useCartStore.getState();
      const total = store.getTotalItems();

      // Assert
      expect(total).toBe(5);
    });
  });
});
