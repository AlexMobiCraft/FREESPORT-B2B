/**
 * Cart Store - управление корзиной покупок
 *
 * Features:
 * - Optimistic Updates для мгновенного отклика UI
 * - Rollback при ошибках API: у добавления, изменения и удаления — только своей
 *   позиции, экран ошибки они не вызывают; очистка возвращает прежний список и ставит
 *   `error`. Затем после любого отказа — тихое перечитывание корзины: сервер мог
 *   выполнить запрос, а ответ не дойти (запросы изменения корзины не повторяются)
 * - Работа с ProductVariant (variant_id)
 * - Автоматический расчет total
 */

import { isAxiosError } from 'axios';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { devtoolsInDev } from './devtoolsInDev';
import cartService from '@/services/cartService';
import type { CartItem, CartState as CartStateType } from '@/types/cart';
import {
  getFirstValidationMessage,
  getValidationMessage,
  type ApiErrorData,
  type ApiValidationValue,
} from '@/utils/validationErrorParser';

/**
 * Итог правки позиции. `serverReason` — в `error` причина отказа из тела ответа 400
 * (её можно показать клиенту); иначе `error` — техническое сообщение
 */
export interface CartEditResult {
  success: boolean;
  error?: string;
  serverReason?: boolean;
}

interface CartStore extends CartStateType {
  // Promo state (Story 26.4)
  promoCode: string | null;
  discountType: 'percent' | 'fixed' | null;
  discountValue: number;

  // Actions
  addItem: (variantId: number, quantity: number) => Promise<CartEditResult>;
  removeItem: (itemId: number) => Promise<CartEditResult>;
  updateQuantity: (itemId: number, quantity: number) => Promise<CartEditResult>;
  clearCart: () => Promise<void>;
  clearCartLocal: () => void;
  fetchCart: () => Promise<void>;
  /** Перечитать корзину без `error` и `isLoading`; устаревший ответ отбрасывается */
  refetchSilently: () => Promise<void>;

  // Promo actions (Story 26.4)
  applyPromo: (code: string, discountType: 'percent' | 'fixed', discountValue: number) => void;
  clearPromo: () => void;
  getPromoDiscount: () => number;

  // Getters
  getTotalItems: () => number;
  setItems: (items: CartItem[]) => void;
  setError: (error: string | null) => void;
  setLoading: (loading: boolean) => void;
}

/**
 * Расчет totalItems и totalPrice
 */
const calculateTotals = (items: CartItem[]) => {
  const totalItems = items.reduce((sum, item) => sum + item.quantity, 0);
  const totalPrice = items.reduce((sum, item) => sum + parseFloat(item.total_price), 0);
  return { totalItems, totalPrice };
};

/**
 * Вернуть удалённую позицию на её прежнее место: перед первой позицией,
 * которая шла за ней в списке до удаления
 */
const reinsertItem = (items: CartItem[], restored: CartItem, previousItems: CartItem[]) => {
  if (items.some(item => item.id === restored.id)) return items;
  const index = previousItems.findIndex(item => item.id === restored.id);
  const followers = new Set(previousItems.slice(index + 1).map(item => item.id));
  const insertAt = items.findIndex(item => followers.has(item.id));
  if (insertAt < 0) return [...items, restored];
  return [...items.slice(0, insertAt), restored, ...items.slice(insertAt)];
};

/** Отказ добавления без причины от сервера (сеть, 5xx): технический текст не показываем */
const ADD_FAILED_MESSAGE = 'Не удалось добавить товар в корзину. Попробуйте ещё раз';

/**
 * Счётчик правок (добавление, изменение количества, удаление, очистка): растёт при начале
 * и при конце каждой, а также при локальной очистке корзины.
 * Тихое перечитывание применяет ответ, только если счётчик за время запроса не сдвинулся
 * и ни одна правка не в полёте. Не часть состояния стора: это не данные корзины
 */
let mutationSeq = 0;
/** Сколько правок сейчас в полёте */
let pendingMutations = 0;

const beginMutation = () => {
  mutationSeq += 1;
  pendingMutations += 1;
};

const endMutation = () => {
  mutationSeq += 1;
  pendingMutations = Math.max(0, pendingMutations - 1);
};

/**
 * Счётчик правок корзины покупателем: добавление, изменение количества, удаление, очистка.
 * Растёт при каждой правке при любом её исходе; загрузка корзины с сервера и локальная
 * очистка после заказа его не трогают. По нему `orderStore` понимает, что после отправки
 * с неизвестным исходом собрана новая корзина и нужен новый ключ идемпотентности.
 * Вне состояния стора: откат `set(previousState)` вернул бы старое значение
 */
let cartEditRevision = 0;

const bumpCartEditRevision = () => {
  cartEditRevision += 1;
};

/** Текущее значение счётчика правок корзины */
export const getCartEditRevision = (): number => cartEditRevision;

/** Сброс счётчика правок — только для тестов */
export const resetCartEditRevisionForTests = (): void => {
  cartEditRevision = 0;
};

/**
 * Причина отказа из тела ответа 400: первая строка из полей ответа, затем `detail`;
 * тело может быть и строкой или списком строк. 5xx и сетевые ошибки — `undefined`
 */
const serverReason = (error: unknown): string | undefined => {
  if (!isAxiosError(error) || error.response?.status !== 400) return undefined;
  const data: unknown = error.response.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return getFirstValidationMessage(data as ApiErrorData);
  }
  return getValidationMessage(data as ApiValidationValue);
};

/** Отказ правки: причина от сервера, если есть, иначе прежний дефолт */
const editFailure = (error: unknown, fallback: string): CartEditResult => {
  const reason = serverReason(error);
  if (reason) return { success: false, error: reason, serverReason: true };
  return { success: false, error: error instanceof Error ? error.message : fallback };
};

/**
 * Тихое перечитывание после отказа правки: без `error` и `isLoading`.
 * Ответ применяется, только если за время запроса ни одна правка не началась
 * и не закончилась и сейчас ни одна не в полёте — иначе он устарел.
 * Не удалось — остаётся прежний список.
 */
const refetchSilently = async () => {
  const seqAtStart = mutationSeq;
  try {
    const cart = await cartService.get();
    if (mutationSeq !== seqAtStart || pendingMutations > 0) return;
    useCartStore.getState().setItems(cart.items);
  } catch {
    // Остаётся прежний список
  }
};

export const useCartStore = create<CartStore>()(
  devtoolsInDev(
    persist(
      (set, get) => ({
        items: [],
        totalItems: 0,
        totalPrice: 0,
        isLoading: false,
        error: null,

        // Promo state (Story 26.4)
        promoCode: null,
        discountType: null,
        discountValue: 0,

        // Setters
        setItems: (items: CartItem[]) => {
          const { totalItems, totalPrice } = calculateTotals(items);
          set({ items, totalItems, totalPrice });
        },

        setError: (error: string | null) => set({ error }),

        setLoading: (isLoading: boolean) => set({ isLoading }),

        // Getters
        getTotalItems: () => get().totalItems,

        /**
         * Динамический расчёт скидки по промокоду
         * Пересчитывается при каждом изменении корзины
         */
        getPromoDiscount: () => {
          const { totalPrice, discountType, discountValue } = get();
          if (!discountType) return 0;
          const discount =
            discountType === 'percent' ? totalPrice * (discountValue / 100) : discountValue;
          // Скидка не может превышать сумму корзины
          return Math.min(discount, totalPrice);
        },

        /**
         * Применить промокод
         */
        applyPromo: (code: string, discountType: 'percent' | 'fixed', discountValue: number) => {
          set({ promoCode: code, discountType, discountValue });
        },

        /**
         * Очистить промокод
         */
        clearPromo: () => {
          set({ promoCode: null, discountType: null, discountValue: 0 });
        },

        // Загрузить корзину с backend
        fetchCart: async () => {
          set({ isLoading: true, error: null });
          try {
            const cart = await cartService.get();
            get().setItems(cart.items);
          } catch (error) {
            const errorMsg = error instanceof Error ? error.message : 'Ошибка загрузки корзины';
            set({ error: errorMsg });
          } finally {
            set({ isLoading: false });
          }
        },

        refetchSilently: () => refetchSilently(),

        // Добавить товар в корзину (Optimistic Update)
        // При отказе снимается только своя временная позиция, `error` не ставится
        addItem: async (variantId: number, quantity: number) => {
          bumpCartEditRevision();
          beginMutation();
          set({ isLoading: true, error: null });

          // Временная позиция помечена `isPending`: сервер её ещё не подтвердил
          const tempItem: CartItem = {
            id: Date.now(), // Временный ID
            variant_id: variantId,
            product: {
              id: 0,
              name: 'Загрузка...',
              slug: '',
              image: null,
            },
            variant: {
              sku: '',
              color_name: null,
              size_value: null,
            },
            quantity,
            unit_price: '0',
            total_price: '0',
            added_at: new Date().toISOString(),
            isPending: true,
          };

          try {
            // Optimistic update - мгновенно обновляем UI
            set(state => {
              const { totalItems, totalPrice } = calculateTotals([...state.items, tempItem]);
              return {
                items: [...state.items, tempItem],
                totalItems,
                totalPrice,
              };
            });

            // Отправляем запрос на backend
            const realItem = await cartService.add(variantId, quantity);

            // Заменяем временный item на реальный
            // ВАЖНО: backend объединяет товары с одинаковым variant_id,
            // поэтому realItem может иметь id отличный от tempItem.id
            set(state => {
              // 1. Удаляем временный item
              const items = state.items.filter(item => item.id !== tempItem.id);

              // 2. Проверяем, есть ли уже item с таким id (backend вернул существующий)
              const existingIndex = items.findIndex(item => item.id === realItem.id);
              if (existingIndex >= 0) {
                // Заменяем существующий item на обновлённый
                items[existingIndex] = realItem;
              } else {
                // Добавляем новый item
                items.push(realItem);
              }

              const { totalItems, totalPrice } = calculateTotals(items);
              return { items, totalItems, totalPrice, isLoading: false };
            });

            endMutation();
            return { success: true };
          } catch (error) {
            // ROLLBACK: только своя временная позиция
            get().setItems(get().items.filter(item => item.id !== tempItem.id));
            set({ isLoading: false });
            endMutation();
            // Корзина на клиенте может расходиться с сервером при любом отказе
            void refetchSilently();

            const reason = serverReason(error);
            if (!reason) return { success: false, error: ADD_FAILED_MESSAGE };
            return { success: false, error: reason, serverReason: true };
          }
        },

        // Удалить товар из корзины (Optimistic Update)
        // При отказе возвращается только эта позиция, `error` не ставится —
        // страница корзины остаётся на месте; затем корзина тихо перечитывается
        removeItem: async (itemId: number) => {
          const previousItems = get().items;
          const previousItem = previousItems.find(item => item.id === itemId);

          bumpCartEditRevision();
          beginMutation();
          set({ isLoading: true, error: null });

          try {
            // Optimistic update
            const items = get().items.filter(item => item.id !== itemId);
            get().setItems(items);

            // Отправляем запрос на backend
            await cartService.remove(itemId);

            set({ isLoading: false });
            endMutation();
            return { success: true };
          } catch (error) {
            // ROLLBACK: только своя позиция, на прежнее место
            if (previousItem) {
              get().setItems(reinsertItem(get().items, previousItem, previousItems));
            }
            set({ isLoading: false });
            endMutation();
            void refetchSilently();

            return editFailure(error, 'Ошибка удаления из корзины');
          }
        },

        // Обновить количество (Optimistic Update)
        // При отказе возвращается только эта позиция, `error` не ставится —
        // страница корзины остаётся на месте; затем корзина тихо перечитывается
        updateQuantity: async (itemId: number, quantity: number) => {
          const previousItem = get().items.find(item => item.id === itemId);

          bumpCartEditRevision();
          beginMutation();
          set({ isLoading: true, error: null });

          try {
            // Optimistic update
            const items = get().items.map(item =>
              item.id === itemId ? { ...item, quantity } : item
            );
            get().setItems(items);

            // Отправляем запрос на backend
            const updatedItem = await cartService.update(itemId, quantity);

            // Обновляем реальными данными
            const finalItems = get().items.map(item => (item.id === itemId ? updatedItem : item));
            get().setItems(finalItems);

            set({ isLoading: false });
            endMutation();
            return { success: true };
          } catch (error) {
            // ROLLBACK: только своя позиция
            if (previousItem) {
              get().setItems(get().items.map(item => (item.id === itemId ? previousItem : item)));
            }
            set({ isLoading: false });
            endMutation();
            void refetchSilently();

            return editFailure(error, 'Ошибка обновления количества');
          }
        },

        // Очистить корзину локально (без API-вызова) — использовать после checkout,
        // где backend уже очистил cart в той же транзакции.
        clearCartLocal: () => {
          // Перечитывание, начатое до очистки, не должно вернуть прежние позиции
          mutationSeq += 1;
          set({ items: [], totalItems: 0, totalPrice: 0, isLoading: false, error: null });
        },

        // Очистить корзину
        // При отказе возвращается прежний список и ставится `error`,
        // затем корзина тихо перечитывается
        clearCart: async () => {
          const previousState = { ...get() };

          bumpCartEditRevision();
          beginMutation();
          set({ isLoading: true, error: null });

          try {
            // Optimistic update
            set({ items: [], totalItems: 0, totalPrice: 0 });

            // Отправляем запрос на backend
            await cartService.clear();

            set({ isLoading: false });
            endMutation();
          } catch (error) {
            // ROLLBACK
            set(previousState);

            const errorMsg = error instanceof Error ? error.message : 'Ошибка очистки корзины';
            set({ error: errorMsg, isLoading: false });
            endMutation();
            void refetchSilently();
          }
        },
      }),
      {
        name: 'cart-storage-v3', // v3: убрали items из localStorage, загружаем только с сервера
        partialize: state => ({
          // Сохраняем только promo state (Story 26.4)
          // ВАЖНО: items НЕ сохраняем в localStorage, т.к. они загружаются с сервера
          // Это предотвращает дублирование и рассинхронизацию с backend
          promoCode: state.promoCode,
          discountType: state.discountType,
          discountValue: state.discountValue,
        }),
      }
    ),
    { name: 'CartStore' }
  )
);
