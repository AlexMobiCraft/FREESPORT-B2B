/**
 * Orders Service - методы для работы с заказами
 * Story 15.2: Интеграция с Orders API
 *
 * Features:
 * - Создание заказа с маппингом CheckoutFormData -> CreateOrderPayload
 * - Обработка ошибок (400, 401, 500)
 * - Retry логика встроена в apiClient (exponential backoff)
 */

import apiClient from './api-client';
import type { CheckoutFormData } from '@/schemas/checkoutSchema';
import type { CartItem } from '@/types/cart';
import type {
  Order,
  OrderListItem,
  CreateOrderPayload,
  CreateOrderResponse,
  OrderValidationError,
  OrderAuthError,
} from '@/types/order';
import type { PaginatedResponse } from '@/types/api';
import type { components } from '@/types/api.generated';
import { AxiosError, isAxiosError } from 'axios';

/** Позиция, цена которой изменилась к моменту оформления (тело 409 `prices_changed`). */
export type OrderPriceChange = components['schemas']['OrderPriceChange'];

/**
 * Позиция корзины, которую нельзя заказать (тело 400 `cart_items_unavailable`):
 * вариант с цветом, размером и артикулом, вид проблемы и количества.
 */
export type OrderCartItemProblem = components['schemas']['OrderCartItemProblem'];

/** Изменившиеся позиции и новая сумма позиций корзины из тела 409. */
export interface OrderPriceChanges {
  items: OrderPriceChange[];
  items_total: string;
}

/**
 * Ошибка оформления заказа с HTTP-статусом и машинным кодом ответа.
 *
 * `priceChanges` заполнен только для 409 `prices_changed`: заказ не создан,
 * сервер обновил снимки цен корзины. `cartProblems` — только для 400
 * `cart_items_unavailable`: все позиции корзины, которые нельзя заказать.
 * `noResponse` — запрос ушёл, а ответа нет (обрыв связи `ERR_NETWORK`, таймаут
 * `ECONNABORTED` и прочие ошибки axios без `response`).
 */
export class OrderApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly priceChanges?: OrderPriceChanges;
  readonly cartProblems?: OrderCartItemProblem[];
  readonly noResponse: boolean;

  constructor(
    message: string,
    options: {
      status?: number;
      code?: string;
      priceChanges?: OrderPriceChanges;
      cartProblems?: OrderCartItemProblem[];
      noResponse?: boolean;
    } = {}
  ) {
    super(message);
    this.name = 'OrderApiError';
    this.status = options.status;
    this.code = options.code;
    this.priceChanges = options.priceChanges;
    this.cartProblems = options.cartProblems;
    this.noResponse = options.noResponse ?? false;
  }
}

/**
 * Исход оформления неизвестен: сервер мог создать заказ, но покупатель ответа не получил —
 * 5xx или ответа нет вовсе. Тогда к ошибке добавляется просьба проверить раздел «Заказы».
 */
export function isOrderOutcomeUnknown(error: unknown): boolean {
  if (!(error instanceof OrderApiError)) return false;
  return error.noResponse || (error.status !== undefined && error.status >= 500);
}

const PRICES_CHANGED_FALLBACK = 'Цены изменились. Проверьте сумму заказа';

/** 400 с телом не-JSON (HTML или текст прокси): показывать его покупателю нельзя. */
const BAD_REQUEST_FALLBACK = 'Сервер отклонил заказ. Проверьте данные и попробуйте снова.';

/**
 * Тело ответа как объект JSON или `undefined`. Прокси и сервер при сбое отдают HTML или
 * текст: оператор `in` на строке бросает `TypeError`, и вместо `OrderApiError` со статусом
 * наружу ушла бы техническая ошибка — стор не сбросил бы ключ после 400 или 409.
 */
function asRecord(data: unknown): Record<string, unknown> | undefined {
  return data !== null && typeof data === 'object' && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : undefined;
}

/** Код 400: позиции корзины нельзя заказать, заказ не создан, корзина не изменена. */
export const CART_ITEMS_UNAVAILABLE_CODE = 'cart_items_unavailable';

/**
 * Разбор ответа axios в `OrderApiError`: статус, код ответа и, для 409
 * `prices_changed`, изменившиеся позиции с новой суммой; для 400
 * `cart_items_unavailable` — проблемные позиции корзины.
 */
function toOrderApiError(
  error: AxiosError<
    OrderValidationError | OrderAuthError | { error?: string; message?: string; detail?: string }
  >
): OrderApiError {
  if (isAxiosError(error) && !error.response) {
    return new OrderApiError(parseApiError(error), { noResponse: true });
  }

  const status = error.response?.status;
  const data = asRecord(error.response?.data);
  const code = data && typeof data.code === 'string' ? data.code : undefined;

  if (status === 409 && code === 'prices_changed') {
    const items = Array.isArray(data?.items) ? (data.items as OrderPriceChange[]) : [];
    const itemsTotal = typeof data?.items_total === 'string' ? data.items_total : '';
    return new OrderApiError(parseApiError(error), {
      status,
      code,
      priceChanges: { items, items_total: itemsTotal },
    });
  }

  if (status === 400 && code === CART_ITEMS_UNAVAILABLE_CODE) {
    const items = Array.isArray(data?.items) ? (data.items as OrderCartItemProblem[]) : [];
    return new OrderApiError(parseApiError(error), { status, code, cartProblems: items });
  }

  return new OrderApiError(parseApiError(error), { status, code });
}

/**
 * Фильтры для списка заказов
 * Story 16.2: Расширены для поддержки фильтрации по статусу
 */
export interface OrderFilters {
  page?: number;
  page_size?: number;
  status?: string; // pending | processing | at_warehouse | shipped | delivered | cancelled
}

/**
 * Маппинг CheckoutFormData -> CreateOrderPayload (контракт OrderCreateSerializer).
 * Backend строит заказ из server-side корзины; поле items в payload не передаётся.
 * @param discountAmount - @deprecated всегда передавать undefined; сервер выставляет discount=0
 * @param promoCode - промо-код (stub Story 34-2 [Review][Patch]; сервер пока игнорирует)
 */
function mapFormDataToPayload(
  formData: CheckoutFormData,
  _cartItems: CartItem[],
  discountAmount?: number,
  promoCode?: string | null
): CreateOrderPayload {
  const payload: CreateOrderPayload = {
    customer_email: formData.email,
    customer_phone: formData.phone,
    customer_name: `${formData.firstName} ${formData.lastName}`.trim(),
    delivery_address: `${formData.postalCode}, г. ${formData.city}, ул. ${formData.street}, д. ${formData.house}${
      formData.buildingSection ? `, корп. ${formData.buildingSection}` : ''
    }${formData.apartment ? `, кв. ${formData.apartment}` : ''}`,
    delivery_method: formData.deliveryMethod,
    payment_method: formData.paymentMethod,
    notes: formData.comment || undefined,
  };
  if (discountAmount && discountAmount > 0) {
    payload.discount_amount = discountAmount.toFixed(2);
  }
  if (promoCode) {
    payload.promo_code = promoCode;
  }
  return payload;
}

/**
 * Парсинг ошибки API в читаемое сообщение
 */
function parseApiError(
  error: AxiosError<
    OrderValidationError | OrderAuthError | { error?: string; message?: string; detail?: string }
  >
): string {
  const status = error.response?.status;
  const data: unknown = error.response?.data;
  const body = asRecord(data);

  // 409 Conflict - цены позиций изменились, заказ не создан, корзина обновлена
  if (status === 409) {
    if (body && typeof body.detail === 'string') {
      return body.detail;
    }
    return PRICES_CHANGED_FALLBACK;
  }

  // 400 Bad Request - валидационные ошибки
  // (в т.ч. `{code: "price_unavailable" | "cart_items_unavailable", detail}` —
  // сообщение берётся из `detail`)
  if (status === 400) {
    console.error('API Validation Error:', JSON.stringify(data, null, 2));

    // Тело-массив (`ValidationError` со строкой вне сериализатора): первое сообщение как есть
    if (Array.isArray(data)) {
      if (data.length > 0 && typeof data[0] === 'string') {
        return data[0];
      }
      return `Ошибка валидации: ${JSON.stringify(data)}`;
    }

    // Не JSON (HTML или текст) — общее сообщение вместо разметки
    if (!body) {
      return BAD_REQUEST_FALLBACK;
    }

    if (typeof body.error === 'string') {
      return body.error;
    }

    if (typeof body.detail === 'string') {
      return body.detail;
    }

    const firstErrorKey = Object.keys(body)[0];
    if (firstErrorKey) {
      const messages = body[firstErrorKey];
      // Ошибка уровня объекта адресована покупателю, имя ключа ему ни о чём не говорит
      const prefix = firstErrorKey === 'non_field_errors' ? '' : `${firstErrorKey}: `;
      if (Array.isArray(messages) && messages.length > 0 && typeof messages[0] === 'string') {
        return `${prefix}${messages[0]}`;
      }
      if (typeof messages === 'string') {
        return `${prefix}${messages}`;
      }
    }

    return `Ошибка валидации: ${JSON.stringify(data)}`;
  }

  if (status === 401) {
    return 'Сессия истекла. Войдите заново.';
  }

  if (status && status >= 500) {
    return 'Ошибка сервера. Попробуйте позже.';
  }

  if (error.code === 'ECONNREFUSED' || error.code === 'ETIMEDOUT') {
    return 'Ошибка сети. Проверьте подключение к интернету.';
  }

  return 'Ошибка создания заказа. Попробуйте снова.';
}

class OrdersService {
  /**
   * Создать новый заказ
   * @param discountAmount - скидка из cartStore.getPromoDiscount() (AC4 Story 34-2)
   * @param promoCode - промо-код (stub Story 34-2 [Review][Patch]; сервер пока игнорирует)
   * @param idempotencyKey - UUID для заголовка `Idempotency-Key`: повтор с ним вернёт уже
   *   созданный заказ. Заголовок сохраняется во всех автоматических повторах `api-client`
   */
  async createOrder(
    formData: CheckoutFormData,
    cartItems: CartItem[],
    discountAmount?: number,
    promoCode?: string | null,
    idempotencyKey?: string
  ): Promise<Order> {
    if (!cartItems || cartItems.length === 0) {
      throw new Error('Корзина пуста, невозможно оформить заказ');
    }

    const payload = mapFormDataToPayload(formData, cartItems, discountAmount, promoCode);
    return this.postOrder(payload, idempotencyKey);
  }

  /**
   * Повтор оформления с неизвестным исходом, когда корзина уже пуста: заказ мог быть создан
   * прошлой попыткой, и сервер вернёт его по ключу. Локальной проверки корзины нет — её
   * делает сервер: без заказа с этим ключом ответ 400 «Корзина пуста».
   */
  async retryOrder(
    formData: CheckoutFormData,
    idempotencyKey: string,
    promoCode?: string | null
  ): Promise<Order> {
    const payload = mapFormDataToPayload(formData, [], undefined, promoCode);
    return this.postOrder(payload, idempotencyKey);
  }

  private async postOrder(payload: CreateOrderPayload, idempotencyKey?: string): Promise<Order> {
    try {
      const response = await apiClient.post<CreateOrderResponse>(
        '/orders/',
        payload,
        idempotencyKey ? { headers: { 'Idempotency-Key': idempotencyKey } } : undefined
      );
      return response.data;
    } catch (error) {
      throw toOrderApiError(error as AxiosError<OrderValidationError>);
    }
  }

  /**
   * Получить список заказов с пагинацией (контракт OrderListSerializer).
   */
  async getAll(filters?: OrderFilters): Promise<PaginatedResponse<OrderListItem>> {
    const response = await apiClient.get<PaginatedResponse<OrderListItem>>('/orders/', {
      params: filters,
    });
    return response.data;
  }

  /**
   * Получить заказ по ID
   */
  async getById(orderId: string): Promise<Order> {
    const response = await apiClient.get<Order>(`/orders/${orderId}/`);
    return response.data;
  }
}

const ordersService = new OrdersService();
export default ordersService;

export { mapFormDataToPayload, parseApiError, toOrderApiError };
