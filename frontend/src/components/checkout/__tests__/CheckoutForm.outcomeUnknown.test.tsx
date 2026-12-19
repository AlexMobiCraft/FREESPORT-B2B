/**
 * Чекаут при неизвестном исходе оформления (spec-order-idempotency-key).
 *
 * Настоящие orderStore, cartStore и ordersService: POST /orders/ отвечает через MSW.
 * 502 и обрыв связи не повторяются `api-client`, поэтому тест идёт без пауз.
 * При неизвестном исходе под ошибкой — приписка со ссылкой на «Заказы» и в панели,
 * и у кнопки; при 400 её нет. Повторное нажатие уходит с тем же ключом.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { CheckoutForm } from '../CheckoutForm';
import { resetCartEditRevisionForTests, useCartStore } from '@/stores/cartStore';
import { useOrderStore } from '@/stores/orderStore';
import { server } from '@/__mocks__/api/server';
import { mockSuccessOrder } from '@/__mocks__/handlers/ordersHandlers';
import { clearCheckoutDraft, readCheckoutDraft } from '@/utils/checkout/checkoutDraft';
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

const ball: CartItem = {
  id: 1,
  variant_id: 501,
  product: { id: 1, name: 'Мяч футбольный', slug: 'ball', image: null },
  variant: { sku: 'BALL-5', color_name: 'Белый', size_value: '5' },
  quantity: 1,
  unit_price: '1500.00',
  total_price: '1500.00',
  added_at: '2026-12-04T10:00:00Z',
};

const HINT = 'Возможно, заказ уже оформлен — проверьте раздел «Заказы»';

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
}

async function clickSubmit() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: /оформить заказ/i }));
  });
}

async function fillAndSubmit() {
  const view = render(<CheckoutForm user={null} />);
  fillForm();
  await waitFor(() => expect(screen.getByLabelText(/Самовывоз/)).toBeInTheDocument());
  fireEvent.click(screen.getByLabelText(/Самовывоз/));
  await clickSubmit();
  return view;
}

async function errorPanel(): Promise<HTMLElement> {
  const title = await screen.findByText('Ошибка оформления заказа');
  return title.closest('[role="alert"]') as HTMLElement;
}

/** Ответы POST /orders/ по очереди; ключ каждой попытки — в `keys`. */
function ordersEndpoint(...responses: Array<() => Response>) {
  const keys: Array<string | null> = [];
  server.use(
    http.post('*/orders/', ({ request }) => {
      keys.push(request.headers.get('Idempotency-Key'));
      const next = responses[Math.min(keys.length, responses.length) - 1];
      return next();
    })
  );
  return keys;
}

const badGateway = () => HttpResponse.json({ detail: 'Bad Gateway' }, { status: 502 });
const networkError = () => HttpResponse.error();
const created = () => HttpResponse.json(mockSuccessOrder, { status: 201 });

describe('CheckoutForm — исход оформления неизвестен', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCheckoutDraft();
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
      outcomeUnknown: false,
    });
    useCartStore.setState({
      items: [ball],
      totalItems: 1,
      totalPrice: 1500,
      isLoading: false,
      error: null,
      promoCode: null,
      discountType: null,
      discountValue: 0,
    });
  });

  it.each([
    ['502', badGateway],
    ['обрыв связи', networkError],
  ])('%s: приписка со ссылкой в панели и у кнопки', async (_case, failure) => {
    ordersEndpoint(failure);

    await fillAndSubmit();

    const panel = await errorPanel();
    expect(panel).toHaveTextContent(HINT);
    expect(within(panel).getByRole('link', { name: '«Заказы»' })).toHaveAttribute(
      'href',
      '/profile/orders'
    );
    const nearButton = screen.getByTestId('submit-error');
    expect(nearButton).toHaveTextContent(HINT);
    expect(within(nearButton).getByRole('link', { name: '«Заказы»' })).toHaveAttribute(
      'href',
      '/profile/orders'
    );
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('400: приписки нет', async () => {
    ordersEndpoint(() =>
      HttpResponse.json({ non_field_errors: ['Корзина пуста'] }, { status: 400 })
    );

    await fillAndSubmit();

    const panel = await errorPanel();
    expect(panel).toHaveTextContent('Корзина пуста');
    expect(screen.queryByTestId('order-outcome-unknown-hint')).not.toBeInTheDocument();
  });

  it('повторное нажатие после 502 уходит с тем же ключом и открывает страницу успеха', async () => {
    const keys = ordersEndpoint(badGateway, created);

    await fillAndSubmit();
    await errorPanel();
    await clickSubmit();

    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith(`/checkout/success/${mockSuccessOrder.id}`)
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it('после 400 следующая отправка идёт с новым ключом', async () => {
    const keys = ordersEndpoint(
      () => HttpResponse.json({ code: 'price_unavailable', detail: 'Нет цены' }, { status: 400 }),
      created
    );

    await fillAndSubmit();
    await errorPanel();
    await clickSubmit();

    await waitFor(() => expect(keys).toHaveLength(2));
    expect(keys[1]).not.toBe(keys[0]);
  });

  it('переход по ссылке «Заказы» сохраняет черновик формы', async () => {
    ordersEndpoint(badGateway);

    await fillAndSubmit();
    const panel = await errorPanel();
    fireEvent.click(within(panel).getByRole('link', { name: '«Заказы»' }));

    const draft = readCheckoutDraft(null);
    expect(draft?.values.email).toBe('buyer@mail.ru');
    expect(draft?.values.city).toBe('Тверь');
  });
});
