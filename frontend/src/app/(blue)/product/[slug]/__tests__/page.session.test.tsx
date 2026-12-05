/**
 * SSR-страница товара: авторизация покупателя доходит до запроса товара.
 *
 * У акционного товара API отдаёт цены по роли: розница 1200, опт 700, акция 800. Клиент платит
 * меньшую из цен, поэтому оптовику и VIP `current_price` = 700 и акция не применена, гостю —
 * 800 с зачёркнутой 1200. Если страница потеряет авторизацию, клиент получит гостевой ответ и
 * увидит акцию 800 вместо своей цены 700.
 *
 * Тест вызывает настоящий `ProductPage`, настоящие `productsService` и `server-auth`; ответ MSW
 * зависит от заголовков Authorization и Cookie, поэтому потеря заголовка на любом из шагов
 * цепочки «Bearer → sessionid → аноним» ломает проверки.
 * Окружение node, как у серверного рендера: в happy-dom XHR срезает запрещённый заголовок Cookie.
 *
 * @vitest-environment node
 */

import {
  Children,
  createElement,
  isValidElement,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react';
import { inspect } from 'node:util';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import { server } from '@/__mocks__/api/server';
import type { ProductDetail } from '@/types/api';
import type { UserRole } from '@/utils/pricing';

vi.mock('next/headers', () => ({
  cookies: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
  // Клиентская часть при AC1 рендерится по-настоящему и берёт роутер
  useRouter: () => ({ refresh: vi.fn() }),
}));

/** Store браузера: accessToken в памяти, как его кладёт AuthProvider (корзина в AC1). */
const authState = vi.hoisted(() => ({
  accessToken: null as string | null,
  refreshToken: null as string | null,
  user: null,
  isAuthenticated: false,
  getRefreshToken: () => null,
  logout: async () => undefined,
}));

vi.mock('@/stores/authStore', () => ({
  // Хук отдаёт то же состояние, что getState: на сервере стор пустой, как при SSR
  useAuthStore: Object.assign(
    vi.fn((selector?: (state: typeof authState) => unknown) =>
      selector ? selector(authState) : authState
    ),
    { getState: () => authState }
  ),
}));

vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

/**
 * Клиентская часть по умолчанию не рендерится: большинству тестов нужны только её пропсы.
 * AC1 включает настоящий компонент и проверяет серверную разметку целиком
 */
const clientRender = vi.hoisted(() => ({ real: false }));

vi.mock('@/components/product/ProductBreadcrumbs', () => ({ default: () => null }));
vi.mock('@/components/product/ProductPageClient', async importOriginal => {
  const actual = await importOriginal<typeof import('@/components/product/ProductPageClient')>();
  return {
    default: (props: ComponentProps<typeof actual.default>) =>
      clientRender.real ? createElement(actual.default, props) : null,
  };
});

import ProductPage from '../page';
import ProductInfo from '@/components/product/ProductInfo';
import ProductPageClient from '@/components/product/ProductPageClient';
import { findDefaultVariant } from '@/components/product/ProductSummary';
import cartService from '@/services/cartService';

const API_BASE_URL = 'http://localhost:8001/api/v1';
const WHOLESALE_SESSION = 'wholesale-session';

const b64url = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
const jwt = (exp: number, signature = 'c2ln') =>
  `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp, user_id: 4630 }))}.${signature}`;
const inHour = () => Math.floor(Date.now() / 1000) + 3600;

/** Живой JWT VIP-клиента. */
const VIP_TOKEN = jwt(inHour());
/** Валиден по exp, но backend его отверг (jti в blacklist). */
const REVOKED_TOKEN = jwt(inHour(), 'cmV2b2tlZA');
/** Просрочен: не отправляется вовсе. */
const EXPIRED_TOKEN = jwt(Math.floor(Date.now() / 1000) - 60);

const rawPromoProduct = (currentPrice: string, regularPrice: string) => ({
  id: 301,
  slug: 'promo-product',
  name: 'Товар с акцией',
  brand: { id: 1, name: 'Бренд', slug: 'brand' },
  category: { id: 1, name: 'Категория', slug: 'category' },
  description: 'Описание',
  retail_price: 1200,
  current_price: currentPrice,
  regular_price: regularPrice,
  promo_price: '800.00',
  stock_quantity: 5,
  is_in_stock: true,
  can_be_ordered: true,
  variants: [],
});

/**
 * Прайс backend по SKU: розница и цена роли (VIP и оптовику). Из него берут и ответ о товаре,
 * и снимок цены корзины (`price_snapshot` → `unit_price`) — по `variant_id` из запроса.
 * Цены SKU различаются: добавленный в корзину не тот SKU, что показан, дал бы другую сумму.
 */
const SKU_PRICES: Record<number, { anonymous: string; role: string }> = {
  3011: { anonymous: '1200.00', role: '700.00' },
  3012: { anonymous: '1300.00', role: '650.00' },
};
/** SKU, который страница показывает первым (у товара без опций — первый вариант). */
const SKU_ID = 3011;

/** Товар с двумя SKU без опций по прайсу SKU_PRICES. */
const rawSkuProduct = (priced: 'anonymous' | 'role') => ({
  ...rawPromoProduct(SKU_PRICES[SKU_ID][priced], SKU_PRICES[SKU_ID][priced]),
  slug: 'sku-product',
  promo_price: null,
  images: [],
  variants: Object.entries(SKU_PRICES).map(([id, prices]) => ({
    id: Number(id),
    sku: `SKU-${id}`,
    size_value: null,
    color_name: null,
    current_price: prices[priced],
    regular_price: prices[priced],
    promo_price: null,
    rrp: prices.anonymous,
    stock_quantity: 5,
    is_in_stock: true,
    available_quantity: 5,
  })),
});

type Caller = 'vip' | 'wholesale' | 'anonymous' | 'revoked' | 'mixed';

/** Кто стоит за запросом — по Bearer или по sessionid, как решает DRF. */
function callerOf(request: Request): Caller {
  const auth = request.headers.get('authorization');
  const cookie = request.headers.get('cookie') ?? '';
  if (auth && cookie.includes('sessionid=')) return 'mixed';
  if (auth === `Bearer ${VIP_TOKEN}`) return 'vip';
  if (auth) return 'revoked';
  if (cookie.includes(`sessionid=${WHOLESALE_SESSION}`)) return 'wholesale';
  return 'anonymous';
}

type SeenRequest = { path: string; authorization: string | null; cookie: string | null };

/** Заголовки авторизации каждого запроса к backend. */
let seen: SeenRequest[] = [];

const ANONYMOUS_PRODUCT_REQUEST: SeenRequest = {
  path: '/api/v1/products/promo-product/',
  authorization: null,
  cookie: null,
};

/**
 * API отдаёт VIP и оптовику их цену 700 (она ниже акции), запросу без авторизации — акцию 800
 * при рознице 1200, отвергнутому Bearer — 401. Профиль отвечает по тем же правилам.
 */
function serveByCaller() {
  seen = [];
  const record = (request: Request) =>
    seen.push({
      path: new URL(request.url).pathname,
      authorization: request.headers.get('authorization'),
      cookie: request.headers.get('cookie'),
    });

  server.use(
    http.get(`${API_BASE_URL}/products/:slug/`, ({ request, params }) => {
      record(request);
      if (params.slug === 'missing') return HttpResponse.json({}, { status: 404 });
      const caller = callerOf(request);
      if (caller === 'mixed') return HttpResponse.json({}, { status: 400 });
      if (caller === 'revoked') return HttpResponse.json({}, { status: 401 });
      if (params.slug === 'sku-product') {
        return HttpResponse.json(rawSkuProduct(caller === 'anonymous' ? 'anonymous' : 'role'));
      }
      return HttpResponse.json(
        caller === 'anonymous'
          ? rawPromoProduct('800.00', '1200.00')
          : rawPromoProduct('700.00', '700.00')
      );
    }),
    // Снимок цены в корзине (price_snapshot → unit_price): цена добавленного SKU по прайсу для
    // роли того, кто добавляет, как `variant.get_price_for_user(user)` в backend
    http.post(`${API_BASE_URL}/cart/items/`, async ({ request }) => {
      record(request);
      const caller = callerOf(request);
      if (caller === 'revoked' || caller === 'mixed') {
        return HttpResponse.json({}, { status: 401 });
      }
      const { variant_id: variantId, quantity } = (await request.json()) as {
        variant_id: number;
        quantity: number;
      };
      const prices = SKU_PRICES[variantId];
      if (!prices) {
        return HttpResponse.json({ variant_id: ['Вариант товара не найден'] }, { status: 400 });
      }
      const unitPrice = caller === 'anonymous' ? prices.anonymous : prices.role;
      return HttpResponse.json(
        {
          id: 1,
          variant_id: variantId,
          quantity,
          unit_price: unitPrice,
          total_price: (Number(unitPrice) * quantity).toFixed(2),
        },
        { status: 201 }
      );
    }),
    http.get(`${API_BASE_URL}/users/profile/`, ({ request }) => {
      record(request);
      const caller = callerOf(request);
      if (caller === 'vip') return HttpResponse.json({ role: 'vip' });
      if (caller === 'wholesale') return HttpResponse.json({ role: 'wholesale_level1' });
      return HttpResponse.json({}, { status: 401 });
    })
  );
}

function openCookies(values: Record<string, string>) {
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) => (name in values ? { name, value: values[name] } : undefined),
  } as unknown as Awaited<ReturnType<typeof cookies>>);
}

type ClientProps = {
  product: ProductDetail;
  userRole: UserRole;
  isPricePending?: boolean;
  renderedByAccessToken?: boolean;
};

/** Ищет в дереве элементов страницы элемент заданного компонента. */
function findElement(node: ReactNode, type: unknown): ReactElement<ClientProps> | null {
  if (!isValidElement(node)) return null;
  if (node.type === type) return node as ReactElement<ClientProps>;
  const { children } = node.props as { children?: ReactNode };
  for (const child of Children.toArray(children)) {
    const found = findElement(child, type);
    if (found) return found;
  }
  return null;
}

/** Товар, роль и флаг ожидания, которые серверная страница передала клиентской части. */
async function propsPassedToClient(slug = 'promo-product'): Promise<ClientProps> {
  const element = await ProductPage({ params: Promise.resolve({ slug }) });
  const client = findElement(element, ProductPageClient);
  expect(client).not.toBeNull();
  const { product, userRole, isPricePending, renderedByAccessToken } = (
    client as ReactElement<ClientProps>
  ).props;
  return { product, userRole, isPricePending, renderedByAccessToken };
}

/** JSON-LD из серверной разметки страницы. */
function jsonLdOfHtml(html: string) {
  const open = '<script type="application/ld+json">';
  const bodyStart = html.indexOf(open) + open.length;
  return JSON.parse(html.slice(bodyStart, html.indexOf('</script>', bodyStart)));
}

describe('Product Detail Page - сессия в запросе акционного товара', () => {
  beforeEach(() => {
    serveByCaller();
    vi.mocked(notFound).mockClear();
  });

  it('оптовик платит свою цену ниже акции, и страница выглядит как без акции', async () => {
    openCookies({ sessionid: WHOLESALE_SESSION });

    const { product, userRole, isPricePending } = await propsPassedToClient();

    expect(userRole).toBe('wholesale_level1');
    expect(isPricePending).toBe(false);
    expect(product.current_price).toBe('700.00');
    expect(product.promo_price).toBe('800.00');

    const html = renderToStaticMarkup(<ProductInfo product={product} userRole={userRole} />);
    expect(html).toMatch(/700\s₽/);
    expect(html).not.toMatch(/800\s₽/);
    expect(html).not.toContain('Акция');
    expect(html).not.toContain('Акционная цена');
    expect(html).not.toContain('data-testid="promo-price"');
    expect(html).not.toContain('data-testid="regular-price"');
  });

  it('гость без сессии платит акцию и видит зачёркнутую розницу', async () => {
    openCookies({});

    const { product, userRole, isPricePending, renderedByAccessToken } =
      await propsPassedToClient();

    expect(userRole).toBe('guest');
    expect(isPricePending).toBe(false);
    expect(renderedByAccessToken).toBe(false);
    expect(product.current_price).toBe('800.00');
    expect(product.regular_price).toBe('1200.00');
    // Гостю — один анонимный запрос товара, профиль не запрашивается
    expect(seen).toEqual([ANONYMOUS_PRODUCT_REQUEST]);

    const html = renderToStaticMarkup(<ProductInfo product={product} userRole={userRole} />);
    expect(html).toContain('Акция');
    expect(html).toMatch(/data-testid="promo-price"[^>]*>.*?800\s₽/);
    expect(html).toMatch(/data-testid="regular-price"[^>]*>.*?1\s200\s₽/);
  });
});

describe('Product Detail Page - цепочка Bearer → sessionid → аноним', () => {
  beforeEach(() => {
    serveByCaller();
    vi.mocked(notFound).mockClear();
    authState.accessToken = null;
    clientRender.real = false;
  });

  it('AC1: живой JWT без sessionid и refreshToken — VIP-цена в разметке равна снимку корзины', async () => {
    openCookies({ accessToken: VIP_TOKEN });
    clientRender.real = true;

    // Серверная разметка страницы целиком: ProductPage с настоящей клиентской частью
    const element = await ProductPage({ params: Promise.resolve({ slug: 'sku-product' }) });
    const html = renderToStaticMarkup(element);

    // В видимой разметке и в JSON-LD — VIP-цена показанного SKU, без ожидания и без розницы
    expect(html).not.toContain('price-skeleton');
    expect(html).toMatch(/text-4xl[^"]*">700\s₽<\/div>/);
    expect(html).not.toMatch(/1\s[23]00\s₽<\/div>/);
    const offers = jsonLdOfHtml(html).offers;
    expect(offers.price).toBe(700);

    // Показанный SKU — вариант по умолчанию из тех же данных, что получила клиентская часть
    const client = findElement(element, ProductPageClient) as ReactElement<ClientProps>;
    expect(client.props.userRole).toBe('vip');
    const shownSku = findDefaultVariant(client.props.product.variants ?? []);
    expect(shownSku?.id).toBe(SKU_ID);

    // Браузер с тем же accessToken и без refresh-токена добавляет этот SKU в корзину. Здесь
    // проверяется только заголовок и SKU запроса; действие покупателя через настоящие сторы —
    // ProductPageClient.authFlow.test.tsx, сохранённый backend `price_snapshot` того же SKU —
    // backend/tests/integration/test_product_page_bearer_cart_price.py
    authState.accessToken = VIP_TOKEN;
    const item = await cartService.add(shownSku!.id, 1);

    expect(item.variant_id).toBe(SKU_ID);
    expect(Number(item.unit_price)).toBe(offers.price);
    const cartRequest = seen.find(r => r.path === '/api/v1/cart/items/');
    expect(cartRequest?.authorization).toBe(`Bearer ${VIP_TOKEN}`);
  });

  it('живой JWT без sessionid: цена и роль по Bearer, ожидания нет', async () => {
    openCookies({ accessToken: VIP_TOKEN, refreshToken: 'refresh-1' });

    const { product, userRole, isPricePending, renderedByAccessToken } =
      await propsPassedToClient();

    expect(userRole).toBe('vip');
    expect(product.current_price).toBe('700.00');
    expect(isPricePending).toBe(false);
    // Цена держится на Bearer: клиент закроет корзину, если сессия по нему кончится раньше рендера
    expect(renderedByAccessToken).toBe(true);
    // Товар и профиль — параллельно, оба по Bearer
    expect(seen.map(r => r.authorization)).toEqual([`Bearer ${VIP_TOKEN}`, `Bearer ${VIP_TOKEN}`]);
  });

  it('живой JWT и sessionid: Bearer и sessionid не уходят в одном запросе', async () => {
    openCookies({ accessToken: VIP_TOKEN, sessionid: WHOLESALE_SESSION });

    const { userRole } = await propsPassedToClient();

    expect(userRole).toBe('vip');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(r => !(r.authorization && r.cookie))).toBe(true);
  });

  it('JWT просрочен, сессия жива: Bearer не отправляется, цена по sessionid', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, sessionid: WHOLESALE_SESSION, refreshToken: 'r' });

    const { product, userRole, isPricePending } = await propsPassedToClient();

    expect(userRole).toBe('wholesale_level1');
    expect(product.current_price).toBe('700.00');
    expect(isPricePending).toBe(false);
    expect(seen.every(r => r.authorization === null)).toBe(true);
  });

  it('Bearer отвергнут (401): повтор по sessionid', async () => {
    openCookies({ accessToken: REVOKED_TOKEN, sessionid: WHOLESALE_SESSION });

    const { product, userRole, renderedByAccessToken } = await propsPassedToClient();

    expect(userRole).toBe('wholesale_level1');
    // Цена получена по sessionid, не по Bearer
    expect(renderedByAccessToken).toBe(false);
    expect(product.current_price).toBe('700.00');
    expect(notFound).not.toHaveBeenCalled();
    const productRequests = seen.filter(r => r.path.startsWith('/api/v1/products/'));
    expect(productRequests.map(r => r.authorization ?? r.cookie)).toEqual([
      `Bearer ${REVOKED_TOKEN}`,
      `sessionid=${WHOLESALE_SESSION}`,
    ]);
  });

  it('Bearer отвергнут, сессии нет, есть refreshToken: аноним и скелетон, не 404', async () => {
    openCookies({ accessToken: REVOKED_TOKEN, refreshToken: 'refresh-1' });

    const { product, userRole, isPricePending } = await propsPassedToClient();

    expect(notFound).not.toHaveBeenCalled();
    expect(userRole).toBe('guest');
    expect(product.current_price).toBe('800.00');
    expect(isPricePending).toBe(true);
  });

  it('Bearer отвергнут, ни сессии, ни refreshToken: аноним без скелетона', async () => {
    openCookies({ accessToken: REVOKED_TOKEN });

    const { userRole, isPricePending } = await propsPassedToClient();

    expect(userRole).toBe('guest');
    expect(isPricePending).toBe(false);
  });

  it('JWT просрочен, сессии нет, есть refreshToken: аноним и скелетон', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, refreshToken: 'refresh-1' });

    const { userRole, isPricePending } = await propsPassedToClient();

    expect(userRole).toBe('guest');
    expect(isPricePending).toBe(true);
    // Просроченный токен не стоил ни одного 401: сразу анонимный запрос товара
    expect(seen).toEqual([ANONYMOUS_PRODUCT_REQUEST]);
  });

  it('мусор в cookie (accessToken=undefined, refreshToken=undefined): как гость', async () => {
    openCookies({ accessToken: 'undefined', refreshToken: 'undefined' });

    const { userRole, isPricePending } = await propsPassedToClient();

    expect(userRole).toBe('guest');
    expect(isPricePending).toBe(false);
    expect(seen).toEqual([ANONYMOUS_PRODUCT_REQUEST]);
  });

  it.each([
    ['два сегмента', `${b64url('{}')}.${b64url(`{"exp":${inHour()}}`)}`],
    ['payload не JSON', `${b64url('{}')}.${b64url('oops')}.c2ln`],
    ['нет exp', `${b64url('{}')}.${b64url('{"user_id":1}')}.c2ln`],
    ['кириллица в подписи', jwt(inHour(), 'подпись')],
  ])('нечитаемый accessToken (%s): как без токена, не 404', async (_label, token) => {
    openCookies({ accessToken: token });

    const { userRole, product } = await propsPassedToClient();

    expect(notFound).not.toHaveBeenCalled();
    expect(userRole).toBe('guest');
    expect(product.current_price).toBe('800.00');
    expect(seen).toEqual([ANONYMOUS_PRODUCT_REQUEST]);
  });

  it('товар не найден: notFound() на 404, следующий кандидат не запрашивается', async () => {
    // Два кандидата: 404 по первому — ответ о товаре, а не об авторизации, перебор не нужен
    openCookies({ accessToken: VIP_TOKEN, sessionid: WHOLESALE_SESSION, refreshToken: 'r-1' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(ProductPage({ params: Promise.resolve({ slug: 'missing' }) })).rejects.toThrow(
      'NEXT_NOT_FOUND'
    );
    expect(notFound).toHaveBeenCalledTimes(1);
    const productRequests = seen.filter(r => r.path.startsWith('/api/v1/products/'));
    expect(productRequests).toEqual([
      { path: '/api/v1/products/missing/', authorization: `Bearer ${VIP_TOKEN}`, cookie: null },
    ]);
    consoleError.mockRestore();
  });

  it.each([
    ['Bearer', { accessToken: VIP_TOKEN, refreshToken: 'r-1' }, VIP_TOKEN],
    ['sessionid', { sessionid: WHOLESALE_SESSION }, WHOLESALE_SESSION],
  ])(
    'ошибка товара по кандидату %s: в серверном логе сводка без токена и сессии',
    async (_label, cookieValues, secret) => {
      openCookies(cookieValues);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(ProductPage({ params: Promise.resolve({ slug: 'missing' }) })).rejects.toThrow(
        'NEXT_NOT_FOUND'
      );

      expect(consoleError).toHaveBeenCalledTimes(1);
      // Всё, что ушло в лог, целиком: ни значения заголовка, ни ошибки Axios с config.headers
      const logged = inspect(consoleError.mock.calls, { depth: Infinity });
      expect(logged).not.toContain(secret);
      expect(logged).not.toContain('Authorization');
      expect(consoleError.mock.calls[0][1]).toMatchObject({
        status: 404,
        method: 'GET',
        url: '/products/missing/',
      });
      consoleError.mockRestore();
    }
  );
});
