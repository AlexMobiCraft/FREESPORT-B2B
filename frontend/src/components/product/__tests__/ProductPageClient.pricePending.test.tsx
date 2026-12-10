/**
 * Страница товара в ожидании цены роли (`isPricePending`).
 *
 * Сервер отрисовал страницу анонимно, а у браузера есть refresh-токен: вместо блока цены —
 * скелетон, уже в SSR-разметке, и JSON-LD без `offers`. Клиент перезапрашивает товар после
 * восстановления сессии и показывает цену роли; при любой неудаче остаются данные SSR.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders } from 'axios';
import { http, HttpResponse } from 'msw';

import { server } from '@/__mocks__/api/server';

import ProductPageClient from '../ProductPageClient';
import type { ProductDetailWithVariants } from '../ProductSummary';
import type { ProductVariant, User } from '@/types/api';
import productsService from '@/services/productsService';
import { useAuthStore } from '@/stores/authStore';

vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ success: vi.fn(), error: vi.fn() }),
}));

/** Один роутер на все рендеры: проверяем, кто и сколько раз вызвал router.refresh(). */
const mockRouter = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
}));

vi.mock('@/services/productsService', () => ({
  default: { getProductBySlug: vi.fn() },
}));

const getProductBySlug = vi.mocked(productsService.getProductBySlug);

const variant = (id: number, size: string, price: string): ProductVariant => ({
  id,
  sku: `SKU-${id}`,
  size_value: size,
  current_price: price,
  regular_price: price,
  promo_price: null,
  rrp: '1200.00',
  stock_quantity: 5,
  is_in_stock: true,
  available_quantity: 5,
});

/** Анонимная SSR-выдача: розница 1200 у товара и у вариантов. */
const guestProduct: ProductDetailWithVariants = {
  id: 1,
  slug: 'ball',
  name: 'Мяч',
  sku: 'BALL',
  article: 'BALL-1',
  brand: 'Brand',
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
  variants: [variant(11, 'M', '1200.00'), variant(12, 'L', '1200.00')],
};

/**
 * Ответ для VIP: те же варианты в обратном порядке и с ценами роли — у M (id 11) 700, у L
 * (id 12) 650. Разные цены отличают поиск варианта по id от поиска по индексу.
 */
const vipProduct: ProductDetailWithVariants = {
  ...guestProduct,
  current_price: '700.00',
  regular_price: '700.00',
  variants: [variant(12, 'L', '650.00'), variant(11, 'M', '700.00')],
};

const VIP_USER: User = {
  id: 4630,
  email: 'vip@example.com',
  first_name: 'Иван',
  last_name: 'Петров',
  phone: '',
  role: 'vip',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonLd(container: HTMLElement) {
  const script = container.querySelector('script[type="application/ld+json"]')!;
  return JSON.parse(script.textContent ?? '');
}

function jsonLdOfHtml(html: string) {
  const open = '<script type="application/ld+json">';
  const bodyStart = html.indexOf(open) + open.length;
  return JSON.parse(html.slice(bodyStart, html.indexOf('</script>', bodyStart)));
}

const priceShown = (pattern: RegExp) => pattern.test(document.body.textContent ?? '');

/** Подтверждённый выход: в сторе ни токена, ни профиля. */
const signOut = () =>
  act(() => {
    useAuthStore.setState({ user: null, isAuthenticated: false, accessToken: null });
  });

function clearAuthCookies() {
  for (const name of ['accessToken', 'refreshToken']) {
    document.cookie = `${name}=;expires=Thu, 01 Jan 1970 00:00:00 UTC;path=/`;
  }
}

const b64url = (value: string) =>
  btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
/** JWT с заданным exp (секунды эпохи); подпись фронт не проверяет. */
const jwt = (exp: number) =>
  `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp }))}.c2ln`;

/** Потолок ожидания цены роли по спеке — число, а не константа реализации. */
const SPEC_PRICE_TIMEOUT_MS = 15_000;

/** Обёртка блока цены: постоянный узел вокруг скелетона и суммы. */
const priceBlock = (container: HTMLElement) =>
  container.querySelector('[data-testid="product-summary"] .py-4') as HTMLElement;

describe('ProductPageClient: ожидание цены роли', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getProductBySlug.mockReset();
    mockRouter.refresh.mockClear();
    // Сессия сохранена в браузере — признак, по которому AuthProvider её восстанавливает
    localStorage.setItem('refreshToken', 'refresh-1');
    useAuthStore.setState({ user: VIP_USER });
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    useAuthStore.setState({ user: null, isAuthenticated: false, accessToken: null });
    localStorage.removeItem('refreshToken');
    clearAuthCookies();
    vi.useRealTimers();
  });

  describe('SSR-разметка', () => {
    const promoGuestProduct: ProductDetailWithVariants = {
      ...guestProduct,
      current_price: '800.00',
      promo_price: '800.00',
      variants: [
        // Без размера и цвета: вариант выбран уже в SSR, строка количества есть в разметке
        {
          ...variant(11, 'M', '800.00'),
          size_value: null,
          regular_price: '1200.00',
          promo_price: '800.00',
        },
      ],
    };

    it('вместо всего блока цены — скелетон с aria-busy и текстом для скринридера', () => {
      const html = renderToStaticMarkup(
        <ProductPageClient product={promoGuestProduct} userRole="guest" isPricePending />
      );

      expect(html).toContain('data-testid="price-skeleton"');
      // aria-busy, live-регион и резерв высоты — на постоянной обёртке блока цены, общей со
      // скелетоном
      expect(html).toMatch(
        /<div class="py-4 min-h-32" aria-busy="true" aria-live="polite"><div data-testid="price-skeleton">/
      );
      expect(html).toContain('<span class="sr-only">Загружаем цену для вашего аккаунта</span>');
      // Ни суммы, ни «Акции», ни зачёркнутой цены
      expect(html).not.toContain('₽');
      expect(html).not.toContain('Акция');
      // Место бейджа «Акция» занято заглушкой той же формы — строчный блок и тот же разделитель,
      // что у Badge: заголовок не сдвинется
      expect(html).toMatch(
        /data-testid="promo-badge-skeleton"><span class="inline-flex[^"]*leading-\[14px\][^"]*">\u00a0<\/span><span class="sr-only left-0 top-0"> <\/span><\/div>/
      );
      expect(html).not.toContain('data-testid="promo-price"');
      expect(html).not.toContain('data-testid="regular-price"');
      // «В корзину» и количество скрыты, на их месте — заглушки той же высоты
      expect(html).not.toContain('data-testid="add-to-cart-button"');
      expect(html).not.toContain('data-testid="quantity-selector-wrapper"');
      expect(html).toContain('data-testid="quantity-skeleton"');
    });

    it('JSON-LD без offers, пока ожидание', () => {
      const html = renderToStaticMarkup(
        <ProductPageClient product={promoGuestProduct} userRole="guest" isPricePending />
      );

      const parsed = jsonLdOfHtml(html);
      expect(parsed).not.toHaveProperty('offers');
      expect(parsed.name).toBe('Мяч');
    });

    it('без ожидания (гость, бот) разметка прежняя: цена и offers', () => {
      const html = renderToStaticMarkup(
        <ProductPageClient product={promoGuestProduct} userRole="guest" />
      );

      expect(html).not.toContain('price-skeleton');
      expect(html).not.toContain('promo-badge-skeleton');
      expect(html).not.toContain('promo-badge-placeholder');
      expect(html).not.toContain('min-h-32');
      // Без ожидания у блока цены нет ни aria-busy, ни live-региона — как до правки
      expect(html).not.toContain('aria-busy');
      expect(html).not.toContain('aria-live');
      expect(html).toContain('data-testid="add-to-cart-button"');
      expect(html).toMatch(/800\s₽/);
      expect(jsonLdOfHtml(html).offers.price).toBe(800);
    });

    it('товар с размерами: место строки количества и карточки варианта занято уже в SSR', () => {
      // M (id 11) нет в наличии — автовыбор берёт первый доступный, L (id 12)
      const sized: ProductDetailWithVariants = {
        ...guestProduct,
        variants: [
          { ...variant(11, 'M', '1200.00'), is_in_stock: false, available_quantity: 0 },
          variant(12, 'L', '1200.00'),
        ],
      };

      const html = renderToStaticMarkup(
        <ProductPageClient product={sized} userRole="guest" isPricePending />
      );

      // Автовыбор применён в первом рендере: после гидрации вариант тот же, кнопки не съедут
      expect(html).toContain('data-testid="quantity-skeleton"');
      expect(html).toContain('data-testid="selected-variant-info"');
      expect(html).not.toContain('₽');
    });

    it('товар с размерами без ожидания: SSR-разметка прежняя, вариант выбирает эффект', () => {
      const html = renderToStaticMarkup(
        <ProductPageClient product={guestProduct} userRole="guest" />
      );

      expect(html).not.toContain('data-testid="selected-variant-info"');
      expect(html).not.toContain('data-testid="quantity-selector-wrapper"');
      expect(html).toContain('Выберите вариант');
    });
  });

  it('товар с размерами: после цены роли строка количества на месте заглушки', async () => {
    getProductBySlug.mockResolvedValue(vipProduct);

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);
    // Заглушка уже стоит до гидрационного автовыбора
    expect(screen.getByTestId('quantity-skeleton')).toBeInTheDocument();
    expect(screen.getByTestId('selected-variant-info')).toBeInTheDocument();

    await waitFor(() => expect(priceShown(/700\s₽/)).toBe(true));
    expect(screen.queryByTestId('quantity-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('quantity-selector-wrapper')).toBeInTheDocument();
  });

  it('после перезапроса — цена роли, а offers берут новый вариант, найденный по id', async () => {
    getProductBySlug.mockResolvedValue(vipProduct);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(getProductBySlug).toHaveBeenCalledTimes(1);
    expect(getProductBySlug).toHaveBeenCalledWith('ball');

    expect(priceShown(/700\s₽/)).toBe(true);
    // Роль подставлена из стора: РРЦ видна только B2B-ролям, VIP — одна из них
    expect(priceShown(/РРЦ:/)).toBe(true);
    expect(screen.getByTestId('add-to-cart-button')).toBeInTheDocument();
    // Сводка выбрала M (id 11) по старым вариантам; в новом ответе он второй, а первый — L за 650
    const parsed = jsonLd(container);
    expect(parsed.offers.price).toBe(700);
    expect(parsed.offers.availability).toBe('https://schema.org/InStock');
    expect(warn).not.toHaveBeenCalled();
  });

  it('товар без вариантов: после перезапроса цена роли из current_price товара', async () => {
    // Гостю current_price товара не верят (pricing.ts): без роли из стора осталась бы розница
    const simpleGuest: ProductDetailWithVariants = {
      ...guestProduct,
      current_price: '1200.00',
      regular_price: '1200.00',
      variants: [],
    };
    getProductBySlug.mockResolvedValue({
      ...simpleGuest,
      current_price: '900.00',
      regular_price: '900.00',
    });

    const { container } = render(
      <ProductPageClient product={simpleGuest} userRole="guest" isPricePending />
    );

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(priceShown(/900\s₽/)).toBe(true);
    expect(priceShown(/1\s200\s₽/)).toBe(false);
    expect(jsonLd(container).offers.price).toBe(900);
  });

  it('ошибка перезапроса снимает скелетон, остаются SSR-данные и console.warn', async () => {
    getProductBySlug.mockRejectedValue(new Error('network'));

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(1200);
    expect(warn).toHaveBeenCalled();
  });

  it('сетевая ошибка при живой сессии: резервная цена, корзина закрыта до выхода', async () => {
    // Сессия VIP жива (Bearer в сторе): корзина посчитала бы по ней, а на экране розница
    useAuthStore.setState({ user: VIP_USER, isAuthenticated: true, accessToken: 'access-1' });
    getProductBySlug.mockRejectedValue(new Error('Network Error'));

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(getProductBySlug).toHaveBeenCalledTimes(1);
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    const button = screen.getByTestId('add-to-cart-button');
    expect(button).toBeDisabled();
    // Запросов больше нет: кнопка говорит о неудаче, а не обещает цену, рядом — повтор
    expect(button).toHaveTextContent('Не удалось загрузить цену');
    expect(screen.getByTestId('price-retry-button')).toHaveTextContent('Повторить');
    expect(screen.getByTestId('price-retry-button')).toHaveAttribute('type', 'button');

    // Подтверждённый выход: корзина уйдёт гостем, и розница на экране — её цена
    signOut();
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Добавить в корзину');
    expect(screen.queryByTestId('price-retry-button')).not.toBeInTheDocument();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
  });

  it('«Повторить» после ошибки: во время запроса «Уточняем цену…», успех — цена роли и корзина', async () => {
    useAuthStore.setState({ user: VIP_USER, isAuthenticated: true, accessToken: 'access-1' });
    const retry = deferred<ProductDetailWithVariants>();
    getProductBySlug
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockReturnValueOnce(retry.promise);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    const retryButton = await screen.findByTestId('price-retry-button');

    act(() => {
      retryButton.click();
    });
    await waitFor(() => expect(getProductBySlug).toHaveBeenCalledTimes(2));
    // Повтор не возвращает скелетон: на экране резервная цена, корзина закрыта и ждёт
    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Уточняем цену…');
    expect(screen.queryByTestId('price-retry-button')).not.toBeInTheDocument();

    await act(async () => {
      retry.resolve(vipProduct);
    });
    expect(priceShown(/700\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(700);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Добавить в корзину');
    expect(screen.queryByTestId('price-retry-button')).not.toBeInTheDocument();
  });

  it('«Повторить» снова с ошибкой: опять «Не удалось загрузить цену» и повтор', async () => {
    useAuthStore.setState({ user: VIP_USER, isAuthenticated: true, accessToken: 'access-1' });
    getProductBySlug.mockRejectedValue(new Error('Network Error'));

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);
    const retryButton = await screen.findByTestId('price-retry-button');
    act(() => {
      retryButton.click();
    });

    await waitFor(() => expect(getProductBySlug).toHaveBeenCalledTimes(2));
    await screen.findByTestId('price-retry-button');
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Не удалось загрузить цену');
  });

  it('«Повторить» при токене без профиля сначала запрашивает профиль, затем товар', async () => {
    // Профиль не загрузился при восстановлении сессии: ответ о товаре пришёл без него — неудача
    useAuthStore.setState({ user: null, isAuthenticated: true, accessToken: 'access-1' });
    const calls: string[] = [];
    const profileAuthorizations: Array<string | null> = [];
    server.use(
      http.get('*/users/profile/', ({ request }) => {
        calls.push('profile');
        profileAuthorizations.push(request.headers.get('Authorization'));
        return HttpResponse.json(VIP_USER);
      })
    );
    getProductBySlug.mockImplementation(async () => {
      calls.push('product');
      return vipProduct;
    });

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    const retryButton = await screen.findByTestId('price-retry-button');
    expect(calls).toEqual(['product']);
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Не удалось загрузить цену');

    act(() => {
      retryButton.click();
    });

    await waitFor(() => expect(priceShown(/700\s₽/)).toBe(true));
    expect(calls).toEqual(['product', 'profile', 'product']);
    expect(profileAuthorizations).toEqual(['Bearer access-1']);
    expect(useAuthStore.getState().user?.id).toBe(VIP_USER.id);
    expect(jsonLd(container).offers.price).toBe(700);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
  });

  it('профиль повтора пришёл после смены токена: в стор не записан, цена не применена', async () => {
    useAuthStore.setState({ user: null, isAuthenticated: true, accessToken: 'access-1' });
    const profile = deferred<void>();
    server.use(
      http.get('*/users/profile/', async () => {
        await profile.promise;
        return HttpResponse.json(VIP_USER);
      })
    );
    getProductBySlug.mockResolvedValue(vipProduct);

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);
    const retryButton = await screen.findByTestId('price-retry-button');
    act(() => {
      retryButton.click();
    });
    await waitFor(() =>
      expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Уточняем цену…')
    );

    // Пока шёл профиль, сессия сменилась (ротация в другой вкладке, новый вход)
    act(() => {
      useAuthStore.setState({ accessToken: 'access-2' });
    });
    await act(async () => {
      profile.resolve();
    });

    await screen.findByTestId('price-retry-button');
    expect(useAuthStore.getState().user).toBeNull();
    expect(priceShown(/700\s₽/)).toBe(false);
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
  });

  it('товар не в наличии при закрытой корзине: кнопка пишет «Нет в наличии»', async () => {
    useAuthStore.setState({ user: VIP_USER, isAuthenticated: true, accessToken: 'access-1' });
    getProductBySlug.mockRejectedValue(new Error('Network Error'));
    const outOfStock: ProductDetailWithVariants = {
      ...guestProduct,
      is_in_stock: false,
      can_be_ordered: false,
      stock_quantity: 0,
      variants: [],
    };

    render(<ProductPageClient product={outOfStock} userRole="guest" isPricePending />);

    // Неудача перезапроса закрыла корзину, но наличие говорит раньше замка
    await screen.findByTestId('price-retry-button');
    const button = screen.getByTestId('add-to-cart-button');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Нет в наличии');
  });

  it('в console.warn — сводка ошибки, без заголовков запроса с токеном', async () => {
    const jwtValue = 'eyJ.secret-token.sig';
    getProductBySlug.mockRejectedValue(
      new AxiosError('Network Error', 'ERR_NETWORK', {
        method: 'get',
        url: '/products/ball/',
        headers: new AxiosHeaders({ Authorization: `Bearer ${jwtValue}` }),
      })
    );

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);

    await waitFor(() => expect(warn).toHaveBeenCalled());
    const logged = inspect(warn.mock.calls, { depth: Infinity });
    expect(logged).not.toContain(jwtValue);
    expect(logged).not.toContain('Authorization');
    expect(warn.mock.calls[0][1]).toMatchObject({
      code: 'ERR_NETWORK',
      method: 'GET',
      url: '/products/ball/',
    });
  });

  it('сессии в браузере нет (logout): скелетон снимается без перезапроса', async () => {
    localStorage.removeItem('refreshToken');

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(getProductBySlug).not.toHaveBeenCalled();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    // Возврат к серверным данным виден в консоли, как и при любой другой неудаче
    expect(warn).toHaveBeenCalled();
  });

  it('товар пришёл, а user в сторе null — неудача: SSR-данные и console.warn', async () => {
    // Токены восстановлены, профиль не загрузился (сеть): запрос товара ушёл с Bearer
    useAuthStore.setState({ user: null, isAuthenticated: true, accessToken: 'access-1' });
    getProductBySlug.mockResolvedValue(vipProduct);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(getProductBySlug).toHaveBeenCalledTimes(1);
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(priceShown(/700\s₽/)).toBe(false);
    expect(jsonLd(container).offers.price).toBe(1200);
    expect(warn).toHaveBeenCalled();
    // Корзина ушла бы с тем же Bearer по цене роли, а на экране розница
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Не удалось загрузить цену');
    expect(screen.getByTestId('price-retry-button')).toBeInTheDocument();
  });

  it('сессия не восстановилась к перезапросу: товар не запрашивается, корзина открыта', async () => {
    // Refresh-токен сохранён, но восстановление кончилось выходом: в сторе ни токена, ни профиля
    useAuthStore.setState({ user: null });

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );

    await waitFor(() => expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument());
    expect(getProductBySlug).not.toHaveBeenCalled();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(1200);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
    expect(warn).toHaveBeenCalled();
  });

  it('потолок 15 с снимает скелетон; поздний ответ того же товара применяется', async () => {
    vi.useFakeTimers();
    const request = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValue(request.promise);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );

    act(() => {
      vi.advanceTimersByTime(SPEC_PRICE_TIMEOUT_MS - 1);
    });
    expect(screen.getByTestId('price-skeleton')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(warn).toHaveBeenCalled();
    // Резервная цена показана, но в корзину до итоговой нельзя: корзина сохранила бы цену роли.
    // Запрос ещё в пути — это ожидание, не неудача: повтора нет
    const button = screen.getByTestId('add-to-cart-button');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Уточняем цену');
    expect(screen.queryByTestId('price-retry-button')).not.toBeInTheDocument();

    await act(async () => {
      request.resolve(vipProduct);
    });
    expect(priceShown(/700\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(700);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Добавить в корзину');
  });

  it('после потолка ошибка запроса при живой сессии корзину не открывает, выход — открывает', async () => {
    vi.useFakeTimers();
    const request = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValue(request.promise);

    render(<ProductPageClient product={guestProduct} userRole="guest" isPricePending />);

    act(() => {
      vi.advanceTimersByTime(SPEC_PRICE_TIMEOUT_MS);
    });
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();

    // Запрос упал (сеть), а сессия VIP в сторе осталась: итоговой цены нет
    await act(async () => {
      request.reject(new Error('Network Error'));
    });
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Не удалось загрузить цену');
    expect(screen.getByTestId('price-retry-button')).toBeInTheDocument();

    // Сессия кончилась (refresh-токен отвергнут, выход): цена серверного рендера итоговая
    signOut();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
  });

  it('выход во время запроса снимает ожидание сразу, поздний ответ не применяется', async () => {
    const request = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValue(request.promise);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    await waitFor(() => expect(getProductBySlug).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('price-skeleton')).toBeInTheDocument();

    // Запрос ещё в пути, а сессия уже кончилась: ждать цену роли незачем
    signOut();
    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(1200);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();

    await act(async () => {
      request.resolve(vipProduct);
    });
    expect(priceShown(/700\s₽/)).toBe(false);
    expect(jsonLd(container).offers.price).toBe(1200);
    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
  });

  it('ответ для прежнего товара после смены slug игнорируется', async () => {
    const first = deferred<ProductDetailWithVariants>();
    const second = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const otherGuest: ProductDetailWithVariants = {
      ...guestProduct,
      id: 2,
      slug: 'racket',
      name: 'Ракетка',
      current_price: '3000.00',
      regular_price: '3000.00',
      variants: [variant(21, 'M', '3000.00')],
    };

    const { rerender, container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    // Запрос о мяче уже ушёл, когда покупатель перешёл к ракетке
    await waitFor(() => expect(getProductBySlug).toHaveBeenCalledWith('ball'));
    rerender(<ProductPageClient product={otherGuest} userRole="guest" isPricePending />);
    await waitFor(() => expect(getProductBySlug).toHaveBeenLastCalledWith('racket'));

    await act(async () => {
      first.resolve(vipProduct);
    });
    // Ракетка ещё ждёт свою цену: ответ о мяче не подставлен и ожидание не снято
    expect(screen.getByTestId('price-skeleton')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Ракетка');

    await act(async () => {
      second.resolve({
        ...otherGuest,
        current_price: '2000.00',
        variants: [variant(21, 'M', '2000.00')],
      });
    });
    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
    expect(priceShown(/2\s000\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(2000);
  });

  it('ответ прежнего товара, пришедший после ответа нового, игнорируется', async () => {
    const first = deferred<ProductDetailWithVariants>();
    const second = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const otherGuest: ProductDetailWithVariants = {
      ...guestProduct,
      id: 2,
      slug: 'racket',
      name: 'Ракетка',
      current_price: '3000.00',
      regular_price: '3000.00',
      variants: [variant(21, 'M', '3000.00')],
    };

    const { rerender, container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    await waitFor(() => expect(getProductBySlug).toHaveBeenCalledWith('ball'));
    rerender(<ProductPageClient product={otherGuest} userRole="guest" isPricePending />);
    await waitFor(() => expect(getProductBySlug).toHaveBeenLastCalledWith('racket'));

    await act(async () => {
      second.resolve({
        ...otherGuest,
        current_price: '2000.00',
        variants: [variant(21, 'M', '2000.00')],
      });
    });
    await act(async () => {
      first.resolve(vipProduct);
    });

    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
    expect(screen.getByTestId('add-to-cart-button')).toBeInTheDocument();
    expect(priceShown(/2\s000\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(2000);
  });

  it('новый product из пропсов (router.refresh) сбрасывает подставленный ответ', async () => {
    getProductBySlug.mockResolvedValue(vipProduct);

    const { rerender, container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    await waitFor(() => expect(priceShown(/700\s₽/)).toBe(true));

    // Сервер теперь узнал клиента сам: свежая выдача с другой ценой
    const refreshed: ProductDetailWithVariants = {
      ...vipProduct,
      current_price: '650.00',
      variants: [variant(11, 'M', '650.00'), variant(12, 'L', '650.00')],
    };
    rerender(<ProductPageClient product={refreshed} userRole="vip" />);

    expect(priceShown(/650\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(650);
  });

  it('после размонтирования таймер потолка снят, поздний ответ ничего не делает', async () => {
    vi.useFakeTimers();
    const request = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValue(request.promise);
    // Без профиля обработчик ответа пишет console.warn — так видно, что он не отработал.
    // Токен в сторе есть: запрос уходит (профиль не загрузился)
    useAuthStore.setState({ user: null, isAuthenticated: true, accessToken: 'access-1' });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { unmount } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    // Запрос уже ушёл: размонтирование застаёт его в пути, а не до старта
    await act(async () => {});
    expect(getProductBySlug).toHaveBeenCalledWith('ball');
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      request.resolve(vipProduct);
    });
    expect(consoleError).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('выход без навигации возвращает серверные данные в интерфейс и JSON-LD', async () => {
    getProductBySlug.mockResolvedValue(vipProduct);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    await waitFor(() => expect(priceShown(/700\s₽/)).toBe(true));

    act(() => {
      useAuthStore.setState({ user: null });
    });

    expect(priceShown(/700\s₽/)).toBe(false);
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(priceShown(/РРЦ:/)).toBe(false);
    expect(jsonLd(container).offers.price).toBe(1200);
    // Скелетон не возвращается: ожидание этой страницы уже закончилось
    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
  });

  it('сессия сменилась, пока шёл запрос: ответ не применяется', async () => {
    const request = deferred<ProductDetailWithVariants>();
    getProductBySlug.mockReturnValue(request.promise);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    await waitFor(() => expect(getProductBySlug).toHaveBeenCalledTimes(1));

    // Запрос ушёл с сессией VIP; к ответу в сторе уже другой покупатель
    act(() => {
      useAuthStore.setState({ user: { ...VIP_USER, id: 77, role: 'wholesale_level1' } });
    });
    await act(async () => {
      request.resolve(vipProduct);
    });

    expect(screen.queryByTestId('price-skeleton')).not.toBeInTheDocument();
    expect(priceShown(/700\s₽/)).toBe(false);
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(jsonLd(container).offers.price).toBe(1200);
    expect(warn).toHaveBeenCalled();
    // Сессия нового покупателя жива, а итоговой цены для неё нет: корзина закрыта, предложен повтор
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Не удалось загрузить цену');
    expect(screen.getByTestId('price-retry-button')).toBeInTheDocument();
  });

  it('после появления цены блок держит высоту скелетона и остаётся live-регионом', async () => {
    getProductBySlug.mockResolvedValue(vipProduct);

    const { container } = render(
      <ProductPageClient product={guestProduct} userRole="guest" isPricePending />
    );
    expect(priceBlock(container)).toHaveAttribute('aria-busy', 'true');

    await waitFor(() => expect(priceShown(/700\s₽/)).toBe(true));

    const block = priceBlock(container);
    expect(block).toHaveClass('min-h-32');
    expect(block).toHaveAttribute('aria-live', 'polite');
    expect(block).not.toHaveAttribute('aria-busy');
  });

  it('акция только у цены роли: строка бейджа зарезервирована с самого начала', async () => {
    // Гостю акции нет (розница 1200 ниже акции не бывает), VIP — акция 650 ниже его цены 700
    const promoVariant = (price: string, promo: string | null): ProductVariant => ({
      ...variant(11, 'M', price),
      size_value: null,
      regular_price: '1200.00',
      promo_price: promo,
    });
    const plainGuest: ProductDetailWithVariants = {
      ...guestProduct,
      variants: [promoVariant('1200.00', null)],
    };
    getProductBySlug.mockResolvedValue({
      ...plainGuest,
      current_price: '650.00',
      promo_price: '650.00',
      variants: [promoVariant('650.00', '650.00')],
    });

    render(<ProductPageClient product={plainGuest} userRole="guest" isPricePending />);
    // Место бейджа над заголовком уже занято, пусть и невидимой заглушкой
    const placeholder = screen.getByTestId('promo-badge-placeholder');
    expect(placeholder).toHaveClass('invisible');
    expect(placeholder.nextElementSibling?.tagName).toBe('H1');

    await waitFor(() => expect(screen.getByText('Акция')).toBeInTheDocument());

    expect(screen.queryByTestId('promo-badge-placeholder')).not.toBeInTheDocument();
    // Бейдж встал на то же место — непосредственно над заголовком
    const badgeRow = screen.getByText('Акция').closest('div');
    expect(badgeRow?.nextElementSibling?.tagName).toBe('H1');
  });

  it('у цены роли нет акции: место бейджа «Акция» остаётся, невидимым', async () => {
    // Гостю — акция 800 при рознице 1200, VIP — своя цена 700 ниже акции, акция не применена
    const promoVariant = (price: string): ProductVariant => ({
      ...variant(11, 'M', price),
      size_value: null,
      regular_price: '1200.00',
      promo_price: '800.00',
    });
    const promoGuest: ProductDetailWithVariants = {
      ...guestProduct,
      current_price: '800.00',
      promo_price: '800.00',
      variants: [promoVariant('800.00')],
    };
    getProductBySlug.mockResolvedValue({
      ...promoGuest,
      current_price: '700.00',
      variants: [promoVariant('700.00')],
    });

    render(<ProductPageClient product={promoGuest} userRole="guest" isPricePending />);
    expect(screen.getByTestId('promo-badge-skeleton')).toBeInTheDocument();

    await waitFor(() => expect(priceShown(/700\s₽/)).toBe(true));

    expect(screen.queryByText('Акция')).not.toBeInTheDocument();
    expect(screen.queryByTestId('promo-badge-skeleton')).not.toBeInTheDocument();
    const placeholder = screen.getByTestId('promo-badge-placeholder');
    expect(placeholder).toHaveClass('invisible');
    expect(placeholder).toHaveAttribute('aria-hidden', 'true');
  });
});

/**
 * Цена получена сервером по Bearer (`renderedByAccessToken`), а сессия браузера без refresh-токена
 * кончилась раньше, чем пришёл новый серверный рендер: на экране цена роли, корзина ушла бы гостем.
 */
describe('ProductPageClient: цена серверного рендера по Bearer после конца сессии', () => {
  /** Серверный рендер по Bearer VIP: цены роли у товара и вариантов. */
  const vipServerProduct: ProductDetailWithVariants = {
    ...vipProduct,
    variants: [variant(11, 'M', '700.00'), variant(12, 'L', '650.00')],
  };
  const inHour = () => Math.floor(Date.now() / 1000) + 3600;

  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getProductBySlug.mockReset();
    mockRouter.refresh.mockClear();
    localStorage.removeItem('refreshToken');
    clearAuthCookies();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    useAuthStore.setState({ user: null, isAuthenticated: false, accessToken: null });
    localStorage.removeItem('refreshToken');
    clearAuthCookies();
  });

  it('сессия по одному accessToken кончилась до нового рендера: корзина закрыта', async () => {
    const token = jwt(inHour());
    document.cookie = `accessToken=${token};path=/`;
    useAuthStore.setState({ user: VIP_USER, isAuthenticated: true, accessToken: token });

    const { rerender } = render(
      <ProductPageClient product={vipServerProduct} userRole="vip" renderedByAccessToken />
    );
    await waitFor(() => expect(screen.getByTestId('add-to-cart-button')).toBeEnabled());
    expect(priceShown(/700\s₽/)).toBe(true);

    // Выход по `exp`: AuthProvider удалил cookie и вызвал router.refresh(), ответ ещё не пришёл
    clearAuthCookies();
    signOut();
    const button = screen.getByTestId('add-to-cart-button');
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent('Уточняем цену');
    // Обновление страницы — забота AuthProvider: читаемый токен он завершает сам
    expect(mockRouter.refresh).not.toHaveBeenCalled();

    // Пришёл новый серверный рендер — уже гостем
    rerender(<ProductPageClient product={guestProduct} userRole="guest" />);
    expect(priceShown(/1\s200\s₽/)).toBe(true);
    expect(screen.queryByText('Уточняем цену…')).not.toBeInTheDocument();
  });

  it('cookie accessToken к гидрации уже нет: корзина закрыта, страница перерисовывается', async () => {
    // Сервер видел живой токен, а до гидрации его удалил выход в другой вкладке
    render(<ProductPageClient product={vipServerProduct} userRole="vip" renderedByAccessToken />);

    await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    expect(warn).toHaveBeenCalled();
  });

  it('просроченный accessToken к гидрации: перерисовку делает AuthProvider, не карточка', async () => {
    document.cookie = `accessToken=${jwt(Math.floor(Date.now() / 1000) - 60)};path=/`;

    render(<ProductPageClient product={vipServerProduct} userRole="vip" renderedByAccessToken />);

    await waitFor(() => expect(screen.getByTestId('add-to-cart-button')).toBeDisabled());
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  // Мусор в cookie `refreshToken` — не refresh-токен: AuthProvider его удаляет и ведёт сессию по
  // одному accessToken, и снимок гидрации понимает её так же
  it.each(['undefined', 'null'])(
    'cookie refreshToken=%s при живом accessToken: после выхода корзина закрыта',
    async garbage => {
      const token = jwt(inHour());
      document.cookie = `refreshToken=${garbage};path=/`;
      document.cookie = `accessToken=${token};path=/`;
      useAuthStore.setState({ user: VIP_USER, isAuthenticated: true, accessToken: token });

      render(<ProductPageClient product={vipServerProduct} userRole="vip" renderedByAccessToken />);
      await waitFor(() => expect(screen.getByTestId('add-to-cart-button')).toBeEnabled());

      clearAuthCookies();
      signOut();
      expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
      expect(screen.getByTestId('add-to-cart-button')).toHaveTextContent('Уточняем цену…');
      // Ожидание нового серверного рендера — не неудача перезапроса: повтора нет
      expect(screen.queryByTestId('price-retry-button')).not.toBeInTheDocument();
    }
  );

  it.each(['undefined', 'null'])(
    'cookie refreshToken=%s без accessToken к гидрации: один router.refresh()',
    async garbage => {
      document.cookie = `refreshToken=${garbage};path=/`;

      render(<ProductPageClient product={vipServerProduct} userRole="vip" renderedByAccessToken />);

      await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId('add-to-cart-button')).toBeDisabled();
    }
  );

  it('обычная сессия с refresh-токеном: корзина не закрывается, перерисовки нет', async () => {
    localStorage.setItem('refreshToken', 'refresh-1');

    render(<ProductPageClient product={vipServerProduct} userRole="vip" renderedByAccessToken />);

    await waitFor(() => expect(screen.getByTestId('add-to-cart-button')).toBeEnabled());
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  it('цена по sessionid (не по Bearer): без сессии в сторе корзина открыта', async () => {
    render(<ProductPageClient product={vipServerProduct} userRole="vip" />);

    expect(screen.getByTestId('add-to-cart-button')).toBeEnabled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });
});
