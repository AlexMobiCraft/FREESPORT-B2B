/**
 * Чекаут при ответе 400 `cart_items_unavailable` (spec-cart-stock-problems-visibility).
 *
 * Настоящие orderStore, cartStore и ordersService: POST /orders/ отвечает через MSW.
 * Проверяем, что покупатель видит `detail` абзацем и все проблемные позиции с
 * характеристиками и артикулом, ссылка «Перейти в корзину» сохраняет черновик формы,
 * а при новом входе на чекаут список пропадает. Плюс тексты отказов без префиксов
 * `non_field_errors:` и `0:`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { CheckoutForm } from '../CheckoutForm';
import { cartProblemText } from '../CartProblemsMessage';
import { useCartStore } from '@/stores/cartStore';
import { useOrderStore } from '@/stores/orderStore';
import { server } from '@/__mocks__/api/server';
import {
  mockCartItemsUnavailableBody,
  ordersErrorHandlers,
} from '@/__mocks__/handlers/ordersHandlers';
import { clearCheckoutDraft, readCheckoutDraft } from '@/utils/checkout/checkoutDraft';
import type { OrderCartItemProblem } from '@/services/ordersService';
import type { CartItem } from '@/types/cart';

const mockPush = vi.fn();

vi.mock('@/config/checkout', () => ({
  DELIVERY_METHOD_SELECTION_ENABLED: true,
  DEFAULT_DELIVERY_METHOD: 'by_agreement',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}));
vi.mock('@/services/cartService', () => ({
  default: { get: vi.fn() },
}));
vi.mock('@/services/addressService', () => ({
  addressService: {
    getAddresses: vi.fn().mockResolvedValue([]),
    createAddress: vi.fn().mockResolvedValue({}),
    updateAddress: vi.fn(),
    deleteAddress: vi.fn(),
  },
}));
vi.mock('@/services/deliveryService', () => ({
  default: {
    getDeliveryMethods: vi.fn().mockResolvedValue([
      {
        id: 'pickup',
        name: 'Самовывоз',
        description: 'Из магазина',
        icon: '🏪',
        is_available: true,
      },
    ]),
  },
}));
vi.mock('sonner', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

const guard: CartItem = {
  id: 1,
  variant_id: 501,
  product: { id: 1, name: 'Защита голени BoyBo, BBS340', slug: 'bbs340', image: null },
  variant: { sku: 'BBS340-38', color_name: 'Синий', size_value: '38' },
  quantity: 2,
  unit_price: '1500.00',
  total_price: '3000.00',
  added_at: '2026-12-03T10:00:00Z',
};

function fillForm() {
  fireEvent.change(screen.getByLabelText('Электронная почта'), {
    target: { value: 'buyer@mail.ru' },
  });
  fireEvent.change(screen.getByLabelText('Телефон'), { target: { value: '+79001112233' } });
  fireEvent.change(screen.getByLabelText('Имя'), { target: { value: 'Алексей' } });
  fireEvent.change(screen.getByLabelText('Фамилия'), { target: { value: 'Смирнов' } });
  fireEvent.change(screen.getByLabelText('Город'), { target: { value: 'Тверь' } });
  fireEvent.change(screen.getByLabelText('Улица'), { target: { value: 'Советская' } });
  fireEvent.change(screen.getByLabelText('Дом'), { target: { value: '7' } });
  fireEvent.change(screen.getByLabelText('Почтовый индекс'), { target: { value: '170000' } });
  fireEvent.change(screen.getByLabelText('Комментарий (необязательно)'), {
    target: { value: 'Позвонить заранее' },
  });
}

async function fillAndSubmit() {
  const view = render(<CheckoutForm user={null} />);
  fillForm();
  await waitFor(() => expect(screen.getByLabelText(/Самовывоз/)).toBeInTheDocument());
  fireEvent.click(screen.getByLabelText(/Самовывоз/));

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /оформить заказ/i }));
  });
  return view;
}

async function errorPanel(): Promise<HTMLElement> {
  const title = await screen.findByText('Ошибка оформления заказа');
  return title.closest('[role="alert"]') as HTMLElement;
}

function problem(overrides: Partial<OrderCartItemProblem>): OrderCartItemProblem {
  return {
    variant_id: 1,
    product_name: 'Товар',
    sku: 'SKU',
    color_name: '',
    size_value: '',
    problem: 'insufficient_stock',
    requested: 2,
    available: 0,
    min_quantity: null,
    ...overrides,
  };
}

describe('CheckoutForm — 400 «Позиции корзины нельзя заказать»', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCheckoutDraft();
    useOrderStore.setState({
      currentOrder: null,
      isSubmitting: false,
      error: null,
      priceChanges: null,
      cartProblems: null,
      cartRefreshFailed: false,
      cartRefreshing: false,
    });
    useCartStore.setState({
      items: [guard],
      totalItems: 2,
      totalPrice: 3000,
      isLoading: false,
      error: null,
      promoCode: null,
      discountType: null,
      discountValue: 0,
    });
  });

  it('показывает detail абзацем, все позиции с характеристиками и артикулом и ссылку в корзину', async () => {
    server.use(ordersErrorHandlers.cartItemsUnavailable400);

    await fillAndSubmit();

    const panel = await errorPanel();
    expect(within(panel).getByText(mockCartItemsUnavailableBody.detail).tagName).toBe('P');
    const rows = within(panel).getByRole('list', { name: 'Проблемные позиции' });
    expect(within(rows).getAllByRole('listitem').map(row => row.textContent)).toEqual([
      'Защита голени BoyBo, BBS340 (Синий / 38, арт. BBS340-38): нет в наличии, запрошено 2 шт.',
      'Перчатки BoyBo (10, арт. GLV-10): доступно 1 шт., запрошено 3 шт.',
    ]);
    expect(within(panel).getByRole('link', { name: 'Перейти в корзину' })).toHaveAttribute(
      'href',
      '/cart'
    );
    expect(mockPush).not.toHaveBeenCalled();
    // Форма не заблокирована: покупатель может исправить корзину и повторить
    expect(screen.getByTestId('checkout-submit-button')).toBeEnabled();
  });

  it('выводит все варианты текста строки, в том числе позицию без характеристик', async () => {
    server.use(
      http.post('*/orders/', () =>
        HttpResponse.json(
          {
            ...mockCartItemsUnavailableBody,
            items: [
              problem({
                variant_id: 1,
                product_name: 'Мяч',
                sku: 'BALL-1',
                problem: 'unavailable',
                available: null,
              }),
              problem({
                variant_id: 2,
                product_name: 'Скакалка',
                sku: 'ROPE-1',
                color_name: 'Красный',
                available: 0,
                min_quantity: 5,
              }),
              problem({
                variant_id: 3,
                product_name: 'Конус',
                sku: 'CONE-1',
                size_value: 'S',
                available: 3,
                min_quantity: 5,
              }),
              problem({
                variant_id: 4,
                product_name: 'Фишка',
                sku: 'CHIP-1',
                requested: 4,
                available: 2,
              }),
              problem({
                variant_id: 5,
                product_name: 'Лента',
                sku: 'TAPE-1',
                problem: 'below_min_quantity',
                requested: 2,
                available: null,
                min_quantity: 10,
              }),
              // У товара не заполнен артикул — «арт.» опускается
              problem({ variant_id: 6, product_name: 'Шлем', sku: '', color_name: 'Синий' }),
              problem({ variant_id: 7, product_name: 'Груша', sku: '' }),
            ],
          },
          { status: 400 }
        )
      )
    );

    await fillAndSubmit();

    const rows = within(await errorPanel()).getByRole('list', { name: 'Проблемные позиции' });
    expect(within(rows).getAllByRole('listitem').map(row => row.textContent)).toEqual([
      'Мяч (арт. BALL-1): товар больше недоступен',
      'Скакалка (Красный, арт. ROPE-1): нет в наличии, запрошено 2 шт.',
      'Конус (S, арт. CONE-1): доступно 3 шт. при минимуме 5 шт. — позицию не заказать, удалите её',
      'Фишка (арт. CHIP-1): доступно 2 шт., запрошено 4 шт.',
      'Лента (арт. TAPE-1): минимум 10 шт., в корзине 2 шт.',
      'Шлем (Синий): нет в наличии, запрошено 2 шт.',
      'Груша: нет в наличии, запрошено 2 шт.',
    ]);
  });

  it('переход в корзину сохраняет черновик; при новом входе на чекаут поля на месте, а списка нет', async () => {
    server.use(ordersErrorHandlers.cartItemsUnavailable400);

    const first = await fillAndSubmit();
    const panel = await errorPanel();

    fireEvent.click(within(panel).getByRole('link', { name: 'Перейти в корзину' }));
    const draft = readCheckoutDraft(null);
    expect(draft?.values.email).toBe('buyer@mail.ru');
    expect(draft?.values.city).toBe('Тверь');
    expect(draft?.values.comment).toBe('Позвонить заранее');
    // Список живёт в orderStore до нового входа на чекаут — его покажет страница корзины
    expect(useOrderStore.getState().cartProblems).toEqual(mockCartItemsUnavailableBody.items);
    first.unmount();

    render(<CheckoutForm user={null} />);

    expect(screen.getByLabelText('Электронная почта')).toHaveValue('buyer@mail.ru');
    expect(screen.getByLabelText('Город')).toHaveValue('Тверь');
    expect(screen.getByLabelText('Улица')).toHaveValue('Советская');
    expect(screen.getByLabelText('Комментарий (необязательно)')).toHaveValue('Позвонить заранее');
    await waitFor(() => expect(useOrderStore.getState().cartProblems).toBeNull());
    expect(screen.queryByText('Ошибка оформления заказа')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Проблемные позиции' })).not.toBeInTheDocument();
  });

  it('после исправления корзины повторная отправка оформляет заказ, а старый список пропадает', async () => {
    server.use(ordersErrorHandlers.cartItemsUnavailable400);
    await fillAndSubmit();
    await errorPanel();

    server.resetHandlers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /оформить заказ/i }));
    });

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith(expect.stringMatching(/^\/checkout\/success\//)));
    expect(useOrderStore.getState().cartProblems).toBeNull();
  });

  it('отказ под non_field_errors выводится без имени ключа', async () => {
    server.use(
      http.post('*/orders/', () =>
        HttpResponse.json({ non_field_errors: ['Корзина пуста'] }, { status: 400 })
      )
    );

    await fillAndSubmit();

    const panel = await errorPanel();
    expect(within(panel).getByText('Корзина пуста')).toBeInTheDocument();
    expect(panel.textContent).not.toContain('non_field_errors');
  });

  it('тело-массив выводится без префикса «0:»', async () => {
    const message =
      'Корзина пуста или уже используется для создания заказа. Обновите корзину и попробуйте снова.';
    server.use(http.post('*/orders/', () => HttpResponse.json([message], { status: 400 })));

    await fillAndSubmit();

    const panel = await errorPanel();
    expect(within(panel).getByText(message)).toBeInTheDocument();
    expect(panel.textContent).not.toContain('0:');
  });
});

describe('cartProblemText', () => {
  it('нет в наличии важнее минимума больше остатка', () => {
    expect(cartProblemText(problem({ available: 0, min_quantity: 5, requested: 2 }))).toBe(
      'нет в наличии, запрошено 2 шт.'
    );
  });
});
