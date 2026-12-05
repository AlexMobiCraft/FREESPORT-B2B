/**
 * Страница товара в ожидании цены роли вместе с настоящим восстановлением сессии.
 *
 * Сервер отрисовал страницу анонимно: accessToken просрочен, сессии Django нет, есть только
 * refresh-токен. Профиля в сторе на старте нет. AuthProvider восстанавливает сессию: профиль
 * по просроченному Bearer — 401, api-client обновляет токены и повторяет запрос. Перезапрос
 * товара идёт уже с новым Bearer, и карточка с JSON-LD переходят от скелетона к цене роли.
 *
 * Здесь настоящие AuthProvider, api-client и productsService; ответы MSW зависят от Bearer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';

import { server } from '@/__mocks__/api/server';
import { AuthProvider } from '@/providers/AuthProvider';
import { useAuthStore } from '@/stores/authStore';
import { useCartStore } from '@/stores/cartStore';
import ProductPageClient from '../ProductPageClient';
import { findDefaultVariant, type ProductDetailWithVariants } from '../ProductSummary';

vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

const FRESH_ACCESS = 'access-2';

/** Ответ API о товаре: розница 1200, VIP — 700. */
const rawProduct = (price: string) => ({
  id: 1,
  slug: 'ball',
  name: 'Мяч',
  article: 'BALL-1',
  brand: { id: 1, name: 'Brand', slug: 'brand' },
  category: { id: 1, name: 'Мячи', slug: 'balls' },
  description: '',
  retail_price: 1200,
  current_price: price,
  regular_price: price,
  promo_price: null,
  stock_quantity: 5,
  is_in_stock: true,
  can_be_ordered: true,
  images: [],
  variants: [
    {
      id: 11,
      sku: 'SKU-11',
      size_value: null,
      color_name: null,
      current_price: price,
      regular_price: price,
      promo_price: null,
      rrp: '1200.00',
      stock_quantity: 5,
      is_in_stock: true,
      available_quantity: 5,
    },
  ],
});

/** Анонимная SSR-выдача того же товара после адаптера. */
const guestSsrProduct: ProductDetailWithVariants = {
  id: 1,
  slug: 'ball',
  name: 'Мяч',
  sku: 'SKU-11',
  article: 'BALL-1',
  brand: 'Brand',
  brand_slug: 'brand',
  description: '',
  price: { retail: 1200, currency: 'RUB' },
  current_price: '1200.00',
  regular_price: '1200.00',
  promo_price: null,
  stock_quantity: 5,
  images: [],
  category: { id: 1, name: 'Мячи', slug: 'balls', breadcrumbs: [] },
  is_in_stock: true,
  can_be_ordered: true,
  variants: rawProduct('1200.00').variants,
};

function expiredJwt() {
  const b64url = (value: string) =>
    btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const exp = Math.floor(Date.now() / 1000) - 60;
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp }))}.c2ln`;
}

function clearAuthCookies() {
  for (const name of ['accessToken', 'refreshToken']) {
    document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/`;
  }
}

function jsonLd(container: HTMLElement) {
  const script = container.querySelector('script[type="application/ld+json"]')!;
  return JSON.parse(script.textContent ?? '');
}

const priceShown = (pattern: RegExp) => pattern.test(document.body.textContent ?? '');

describe('ProductPageClient + AuthProvider: от пустого профиля к цене роли', () => {
  let productAuthorizations: Array<string | null>;

  beforeEach(async () => {
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
    localStorage.setItem('refreshToken', 'refresh-1');
    document.cookie = 'refreshToken=refresh-1;path=/';
    document.cookie = `accessToken=${expiredJwt()};path=/`;

    productAuthorizations = [];
    server.use(
      http.get('*/users/profile/', ({ request }) =>
        request.headers.get('Authorization') === `Bearer ${FRESH_ACCESS}`
          ? HttpResponse.json({ id: 4630, email: 'vip@example.com', role: 'vip' })
          : HttpResponse.json({ detail: 'Token is invalid or expired' }, { status: 401 })
      ),
      http.post('*/auth/refresh/', async ({ request }) => {
        const { refresh } = (await request.json()) as { refresh: string };
        return refresh === 'refresh-1'
          ? HttpResponse.json({ access: FRESH_ACCESS, refresh: 'refresh-2' })
          : HttpResponse.json({ detail: 'Token is blacklisted' }, { status: 401 });
      }),
      http.get('*/products/ball/', ({ request }) => {
        const authorization = request.headers.get('Authorization');
        productAuthorizations.push(authorization);
        return HttpResponse.json(
          rawProduct(authorization === `Bearer ${FRESH_ACCESS}` ? '700.00' : '1200.00')
        );
      }),
      // Сводка грузит избранное и корзину, как только пользователь авторизован
      http.get('*/users/favorites/', () => HttpResponse.json([])),
      http.get('*/cart/', () => HttpResponse.json({ id: 1, items: [] }))
    );
  });

  afterEach(async () => {
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
  });

  it('скелетон до восстановления сессии, затем цена роли в карточке и в offers', async () => {
    const { container } = render(
      <AuthProvider>
        <ProductPageClient product={guestSsrProduct} userRole="guest" isPricePending />
      </AuthProvider>
    );

    // На старте профиля нет: скелетон, розницы на экране нет, offers в JSON-LD нет
    expect(useAuthStore.getState().user).toBeNull();
    expect(screen.getByTestId('price-skeleton')).toBeInTheDocument();
    expect(priceShown(/1\s200\s₽/)).toBe(false);
    expect(jsonLd(container)).not.toHaveProperty('offers');

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());

    expect(useAuthStore.getState().user?.role).toBe('vip');
    expect(priceShown(/700\s₽/)).toBe(true);
    expect(priceShown(/РРЦ:/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(700);
    // Перезапрос товара дождался восстановления сессии и ушёл с обновлённым Bearer
    expect([...new Set(productAuthorizations)]).toEqual([`Bearer ${FRESH_ACCESS}`]);
  });
});

/**
 * AC1 в браузере: сессия только по действующему accessToken (без sessionid и refresh-токена).
 * Сервер отрисовал страницу по Bearer с ценой роли; AuthProvider восстанавливает сессию из
 * cookie, и покупатель нажимает «Добавить в корзину». Запрос корзины обязан уйти с тем же Bearer
 * и с тем SKU, цена которого показана. Что backend сохранит в `price_snapshot` ту же цену роли
 * для этого SKU, проверяет серверный контракт:
 * backend/tests/integration/test_product_page_bearer_cart_price.py.
 */
describe('ProductPageClient + AuthProvider: сессия по одному accessToken, добавление в корзину', () => {
  const b64url = (value: string) =>
    btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const VIP_ACCESS = `${b64url('{"alg":"HS256"}')}.${b64url(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, user_id: 4630 })
  )}.c2ln`;

  /** Серверный рендер по Bearer VIP: два SKU без опций, у каждого своя цена роли. */
  const vipSsrProduct: ProductDetailWithVariants = {
    ...guestSsrProduct,
    current_price: '700.00',
    regular_price: '700.00',
    variants: [
      { ...rawProduct('700.00').variants[0], id: 3011, sku: 'SKU-3011' },
      { ...rawProduct('650.00').variants[0], id: 3012, sku: 'SKU-3012' },
    ],
  };

  let cartRequests: Array<{ authorization: string | null; body: unknown }>;

  beforeEach(async () => {
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
    localStorage.removeItem('refreshToken');
    document.cookie = `accessToken=${VIP_ACCESS};path=/`;
    useCartStore.setState({ items: [], totalItems: 0, totalPrice: 0, isLoading: false });

    cartRequests = [];
    server.use(
      http.get('*/users/profile/', ({ request }) =>
        request.headers.get('Authorization') === `Bearer ${VIP_ACCESS}`
          ? HttpResponse.json({ id: 4630, email: 'vip@example.com', role: 'vip' })
          : HttpResponse.json({ detail: 'Authentication credentials were not provided.' }, { status: 401 })
      ),
      http.get('*/users/favorites/', () => HttpResponse.json([])),
      http.get('*/cart/', () => HttpResponse.json({ id: 1, items: [] })),
      // Ответ корзины цену не проверяет: её сверяет серверный контракт, а не общий мок
      http.post('*/cart/items/', async ({ request }) => {
        const body = (await request.json()) as { variant_id: number; quantity: number };
        cartRequests.push({ authorization: request.headers.get('Authorization'), body });
        return HttpResponse.json(
          {
            id: 1,
            variant_id: body.variant_id,
            product: { id: 1, name: 'Мяч', slug: 'ball', image: null },
            variant: { sku: `SKU-${body.variant_id}`, color_name: null, size_value: null },
            quantity: body.quantity,
            unit_price: '0.00',
            total_price: '0.00',
            added_at: new Date().toISOString(),
          },
          { status: 201 }
        );
      })
    );
  });

  afterEach(async () => {
    clearAuthCookies();
    await useAuthStore.getState().logout(true);
    useCartStore.setState({ items: [], totalItems: 0, totalPrice: 0, isLoading: false });
  });

  it('нажатие «Добавить в корзину» отправляет показанный SKU с Bearer восстановленной сессии', async () => {
    render(
      <AuthProvider>
        <ProductPageClient product={vipSsrProduct} userRole="vip" renderedByAccessToken />
      </AuthProvider>
    );

    // Показана цена роли первого SKU — того, что сводка выберет для корзины
    const shownSku = findDefaultVariant(vipSsrProduct.variants ?? []);
    expect(shownSku?.id).toBe(3011);
    expect(priceShown(/700\s₽/)).toBe(true);

    // Сессия восстановлена из cookie без refresh-токена: профиль по Bearer, корзина открыта
    await waitFor(() => expect(useAuthStore.getState().user?.role).toBe('vip'));
    const button = screen.getByTestId('add-to-cart-button');
    expect(button).toBeEnabled();

    fireEvent.click(button);

    await waitFor(() => expect(cartRequests).toHaveLength(1));
    expect(cartRequests[0]).toEqual({
      authorization: `Bearer ${VIP_ACCESS}`,
      body: { variant_id: shownSku!.id, quantity: 1 },
    });
    // Без refresh-токена продления не было: в сторе тот же accessToken
    expect(useAuthStore.getState().accessToken).toBe(VIP_ACCESS);
  });
});
