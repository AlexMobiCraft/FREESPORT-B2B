/**
 * Order Store - управление состоянием создания заказа
 * Story 15.2: Интеграция с Orders API
 *
 * Features:
 * - Создание заказа через ordersService
 * - Интеграция с cartStore (очистка после успешного заказа)
 * - Обработка состояний загрузки и ошибок
 * - Ключ идемпотентности: повтор отправки после неизвестного исхода находит
 *   уже созданный заказ, а не упирается в пустую корзину
 */

import { create } from 'zustand';
import { devtoolsInDev } from './devtoolsInDev';
import ordersService, {
  CART_ITEMS_UNAVAILABLE_CODE,
  OrderApiError,
  isOrderOutcomeUnknown,
  type OrderCartItemProblem,
  type OrderPriceChanges,
} from '@/services/ordersService';
import { getCartEditRevision, useCartStore } from '@/stores/cartStore';
import { generateUuid } from '@/utils/uuid';
import type { CheckoutFormData } from '@/schemas/checkoutSchema';
import type { Order } from '@/types/order';

/**
 * Состояние orderStore
 */
interface OrderState {
  // State
  currentOrder: Order | null;
  isSubmitting: boolean;
  error: string | null;
  /** Изменившиеся цены из ответа 409 `prices_changed`; сбрасывается при следующей отправке */
  priceChanges: OrderPriceChanges | null;
  /**
   * Позиции корзины, которые нельзя заказать, из ответа 400 `cart_items_unavailable`.
   * Снимок на момент попытки оформления, его показывает чекаут; страница корзины
   * берёт проблемы из `order_problem` позиций. Сбрасывается при отправке, `clearOrder`
   * (новый вход на чекаут) и `setError`.
   */
  cartProblems: OrderCartItemProblem[] | null;
  /**
   * После 409 корзину не удалось перезагрузить: сводка показывает прежние цены.
   * Пока флаг стоит, сумма не выводится как актуальная и оформление запрещено.
   */
  cartRefreshFailed: boolean;
  /**
   * Идёт перезагрузка корзины после 409 или по кнопке «Обновить корзину».
   * Сводка в это время показывает прежние цены, поэтому сумма не выводится.
   */
  cartRefreshing: boolean;
  /**
   * Ключ идемпотентности (`Idempotency-Key`) отправки, исход которой неизвестен.
   * Живёт в памяти, пока заказ мог быть создан: сбрасывается ответами 201, 400 и 409,
   * переживает 5xx, 401/403/404/429 и ошибки без ответа. `clearOrder` его не трогает
   */
  idempotencyKey: string | null;
  /** Счётчик правок корзины (`getCartEditRevision`) на момент создания ключа */
  idempotencyKeyRevision: number | null;
  /** Покупатель последней отправки с этим ключом: повтор на пустом чекауте — только ему */
  idempotencyKeyUserId: number | null;
  /**
   * Отправка с этим ключом уже кончилась неизвестным исходом: заказ под ним мог быть создан.
   * В отличие от `outcomeUnknown` переживает `clearOrder` (вход на чекаут), снимается вместе
   * с ключом. Нужен, чтобы после возврата из «Заказов» на опустевший чекаут предложить повтор
   */
  idempotencyKeyOutcomeUnknown: boolean;
  /** Данные формы последней отправки с этим ключом — тело повтора на пустом чекауте */
  idempotencyKeyFormData: CheckoutFormData | null;
  /**
   * Исход последней отправки неизвестен (5xx или ответа нет): заказ мог быть создан.
   * К ошибке добавляется ссылка на раздел «Заказы». Сбрасывают отправка, `clearOrder` и `setError`
   */
  outcomeUnknown: boolean;

  // Actions
  /** `userId` — покупатель, оформляющий заказ; к нему привязывается ключ для повтора */
  createOrder: (data: CheckoutFormData, userId?: number | null) => Promise<void>;
  /**
   * Повтор отправки с неизвестным исходом, когда корзина уже пуста (см. `canRetryUnknownOrder`):
   * тот же ключ и те же данные формы. Заказ есть — 201 с ним; нет — 400 «Корзина пуста»,
   * ключ сбрасывается, и чекаут возвращается к обычной пустой корзине
   */
  retryUnknownOrder: (userId: number | null | undefined) => Promise<void>;
  /** Повторная перезагрузка корзины после неудачной; снимает `cartRefreshFailed` при успехе */
  refreshCart: () => Promise<void>;
  clearOrder: () => void;
  setError: (error: string | null) => void;
}

/** Перезагружает корзину; `fetchCart` ошибки глотает, исход — по `error` стора корзины. */
async function reloadCart(): Promise<boolean> {
  await useCartStore.getState().fetchCart();
  return useCartStore.getState().error === null;
}

type OrderStoreSet = (partial: Partial<OrderState>) => void;

/**
 * Перезагрузка корзины с пометкой `cartRefreshing` на время запроса:
 * пока она идёт, сводка не выдаёт прежнюю сумму за актуальную.
 */
async function refreshCartPrices(set: OrderStoreSet): Promise<void> {
  set({ cartRefreshing: true });
  try {
    set({ cartRefreshFailed: !(await reloadCart()) });
  } finally {
    set({ cartRefreshing: false });
  }
}

/** Состояние ключа идемпотентности без ключа: заказа под прошлой отправкой точно нет */
const NO_IDEMPOTENCY_KEY = {
  idempotencyKey: null,
  idempotencyKeyRevision: null,
  idempotencyKeyUserId: null,
  idempotencyKeyOutcomeUnknown: false,
  idempotencyKeyFormData: null,
} satisfies Partial<OrderState>;

type IdempotencyKeyState = Pick<
  OrderState,
  | 'idempotencyKey'
  | 'idempotencyKeyRevision'
  | 'idempotencyKeyUserId'
  | 'idempotencyKeyOutcomeUnknown'
  | 'idempotencyKeyFormData'
>;

/**
 * Можно ли повторить отправку с неизвестным исходом на опустевшем чекауте: ключ жив, прошлая
 * отправка с ним не получила ответа или получила 5xx, а покупатель и ревизия корзины с тех пор
 * не сменились. Работает только в той же вкладке: ключ живёт в памяти.
 */
export function canRetryUnknownOrder(
  state: IdempotencyKeyState,
  userId: number | null | undefined
): boolean {
  return (
    state.idempotencyKey !== null &&
    state.idempotencyKeyOutcomeUnknown &&
    state.idempotencyKeyFormData !== null &&
    userId != null &&
    state.idempotencyKeyUserId === userId &&
    state.idempotencyKeyRevision === getCartEditRevision()
  );
}

const STALE_CART_MESSAGE =
  'Не удалось загрузить актуальные цены корзины. Обновите корзину, чтобы продолжить оформление';

/**
 * Заказ создан (или найден по ключу): сохраняем его, ключ израсходован.
 *
 * Корзину и promo-state очищаем локально: backend уже очистил cart в той же транзакции,
 * повторный /cart/clear/ при сбое дал бы rollback-эффект. try-finally гарантирует, что
 * clearPromo() выполнится даже если clearCartLocal() бросит исключение (защита от stale
 * promoCode в localStorage).
 */
function applyOrderCreated(set: OrderStoreSet, order: Order): void {
  set({ currentOrder: order, error: null, ...NO_IDEMPOTENCY_KEY });
  try {
    useCartStore.getState().clearCartLocal();
  } finally {
    useCartStore.getState().clearPromo();
  }
}

/** Разбор отказа отправки: ключ, приписка неизвестного исхода, ошибка и её подробности. */
async function applyOrderError(
  set: OrderStoreSet,
  get: () => OrderState,
  error: unknown
): Promise<void> {
  const errorMessage = error instanceof Error ? error.message : 'Ошибка создания заказа';
  const outcomeUnknown = isOrderOutcomeUnknown(error);
  // 400 и 409: заказа точно нет, ключ не израсходован, но следующая отправка
  // идёт с новым. Прочие ответы и ошибки без ответа ключ сохраняют: заказ мог быть создан
  if (error instanceof OrderApiError && (error.status === 400 || error.status === 409)) {
    set({ ...NO_IDEMPOTENCY_KEY });
  } else if (outcomeUnknown && get().idempotencyKey !== null) {
    set({ idempotencyKeyOutcomeUnknown: true });
  }
  set({ outcomeUnknown });
  if (error instanceof OrderApiError && error.code === 'prices_changed') {
    // Заказа нет, сервер уже обновил снимки корзины. Сообщение и строки
    // «было → стало» из тела 409 показываются сразу: перезагрузка корзины
    // при 5xx идёт с повторами (до ~7 с) и может упасть совсем.
    set({ error: errorMessage, priceChanges: error.priceChanges ?? null });
    await refreshCartPrices(set);
  } else if (error instanceof OrderApiError && error.code === CART_ITEMS_UNAVAILABLE_CODE) {
    // Заказа нет, корзина не изменена: список проблемных позиций виден
    // на чекауте и на странице корзины до следующей отправки или входа на чекаут.
    set({ error: errorMessage, cartProblems: error.cartProblems ?? [] });
  } else {
    set({ error: errorMessage });
  }
}

export const useOrderStore = create<OrderState>()(
  devtoolsInDev(
    (set, get) => ({
      // Initial state
      currentOrder: null,
      isSubmitting: false,
      error: null,
      priceChanges: null,
      cartProblems: null,
      cartRefreshFailed: false,
      cartRefreshing: false,
      ...NO_IDEMPOTENCY_KEY,
      outcomeUnknown: false,

      /**
       * Создание заказа
       *
       * 1. Получает товары из cartStore
       * 2. Вызывает ordersService.createOrder()
       * 3. При успехе: сохраняет заказ, очищает корзину
       * 4. При ошибке: сохраняет ошибку
       */
      createOrder: async (data: CheckoutFormData, userId?: number | null) => {
        // Сводка с прежними ценами не основание для заказа: кнопка в этом
        // состоянии заблокирована, а здесь — защита от отправки в обход неё.
        if (get().cartRefreshFailed) {
          set({ error: STALE_CART_MESSAGE, outcomeUnknown: false });
          throw new Error(STALE_CART_MESSAGE);
        }

        set({
          isSubmitting: true,
          error: null,
          priceChanges: null,
          cartProblems: null,
          outcomeUnknown: false,
        });

        try {
          // Получаем товары из корзины
          const cartState = useCartStore.getState();
          const cartItems = cartState.items;

          // Проверка на пустую корзину
          if (!cartItems || cartItems.length === 0) {
            throw new Error('Корзина пуста, невозможно оформить заказ');
          }

          // promo_code — stub (Story 34-2 [Review][Patch]): передаём для будущей серверной promo-системы.
          // discount_amount НЕ передаётся клиентом: сервер всегда выставляет 0 (promo-система в разработке).
          const promoCode = cartState.promoCode;

          // Ключ прошлой отправки с неизвестным исходом берём, только если корзину с тех
          // пор не правили: тогда повтор найдёт уже созданный заказ. Новая корзина —
          // новый заказ, значит и новый ключ.
          const revision = getCartEditRevision();
          const buyer = userId ?? null;
          let idempotencyKey = get().idempotencyKey;
          if (!idempotencyKey || get().idempotencyKeyRevision !== revision) {
            idempotencyKey = generateUuid();
            set({
              ...NO_IDEMPOTENCY_KEY,
              idempotencyKey,
              idempotencyKeyRevision: revision,
              idempotencyKeyUserId: buyer,
              idempotencyKeyFormData: data,
            });
          } else {
            // Тот же ключ у другого покупателя: заказ прежнего ему не найти, повтор не предлагаем
            set({
              idempotencyKeyFormData: data,
              ...(get().idempotencyKeyUserId !== buyer
                ? { idempotencyKeyUserId: buyer, idempotencyKeyOutcomeUnknown: false }
                : {}),
            });
          }

          // Создаём заказ через API
          const order = await ordersService.createOrder(
            data,
            cartItems,
            undefined,
            promoCode,
            idempotencyKey
          );

          applyOrderCreated(set, order);
        } catch (error: unknown) {
          await applyOrderError(set, get, error);
          throw error; // Re-throw для обработки в компоненте
        } finally {
          set({ isSubmitting: false });
        }
      },

      retryUnknownOrder: async (userId: number | null | undefined) => {
        const state = get();
        if (!canRetryUnknownOrder(state, userId) || state.isSubmitting) return;
        const { idempotencyKey, idempotencyKeyFormData } = state;
        if (!idempotencyKey || !idempotencyKeyFormData) return;

        set({
          isSubmitting: true,
          error: null,
          priceChanges: null,
          cartProblems: null,
          outcomeUnknown: false,
        });

        try {
          // Без заказа по ключу сервер оформил бы текущую серверную корзину. Её могли наполнить
          // в другой вкладке или на другом устройстве: покупатель её не видел, а данные формы
          // старые. Не пуста — запроса нет, страница переключится на форму
          await useCartStore.getState().fetchCart();
          if (useCartStore.getState().items.length > 0) return;

          const order = await ordersService.retryOrder(
            idempotencyKeyFormData,
            idempotencyKey,
            useCartStore.getState().promoCode
          );
          applyOrderCreated(set, order);
        } catch (error: unknown) {
          await applyOrderError(set, get, error);
          throw error;
        } finally {
          set({ isSubmitting: false });
        }
      },

      refreshCart: async () => {
        await refreshCartPrices(set);
      },

      /**
       * Очистка текущего заказа и ошибки
       * Используется при возврате на checkout или новом заказе
       */
      clearOrder: () => {
        // Ключ идемпотентности не сбрасывается: исход прошлой отправки по-прежнему неизвестен
        set({
          currentOrder: null,
          error: null,
          priceChanges: null,
          cartProblems: null,
          cartRefreshFailed: false,
          cartRefreshing: false,
          outcomeUnknown: false,
        });
      },

      /**
       * Установка ошибки вручную
       * Используется для edge cases (пустая корзина и т.д.)
       */
      setError: (error: string | null) => {
        set({ error, cartProblems: null, outcomeUnknown: false });
      },
    }),
    { name: 'OrderStore' }
  )
);
