/**
 * E2E: повтор оформления после потери ответа (spec-order-idempotency-key).
 *
 * API подменён небольшим сервером с состоянием прямо в `page.route`: первый POST /orders/
 * с новым `Idempotency-Key` «создаёт» заказ и очищает корзину, повтор с тем же ключом
 * получает тот же заказ — как настоящий бэкенд. Ответ при этом можно потерять (500/503
 * после «создания») или не довести запрос до сервера вовсе. Так браузер проходит через
 * сценарии A, C и D из спецификации на настоящем фронтенде: `retryRequest`, стор,
 * приписку со ссылкой и повтор на опустевшем чекауте.
 *
 * Один заказ и один комплект писем на стороне бэкенда закрепляют тесты
 * `backend/tests/integration/test_order_idempotency.py`.
 */

import { test, expect, type Page, type Route } from '@playwright/test';
import { DELIVERY_METHOD_SELECTION_ENABLED } from '../../src/config/checkout';

const mockAuthUser = {
  id: 1,
  email: 'user@example.com',
  first_name: 'Александр',
  last_name: 'Сидоров',
  phone: '+79009876543',
  role: 'retail',
};

const cartItem = {
  id: 1,
  variant_id: 1,
  product: { id: 1, name: 'Тестовый товар', slug: 'test-product', image: null },
  variant: { sku: 'TEST-001', color_name: 'Красный', size_value: 'M' },
  quantity: 1,
  unit_price: '1000.00',
  total_price: '1000.00',
  added_at: '2026-12-04T10:00:00Z',
};

/** Как отвечает сервер на POST /orders/ после того, как обработал (или не получил) запрос. */
type OrderResponseMode =
  /** Ответ доходит */
  | 'ok'
  /** Заказ создан, ответ подменён 500 (D, первая попытка C) */
  | 'lost-500'
  /** Заказ создан, ответ подменён 503 */
  | 'lost-503'
  /** Запрос до сервера не дошёл: обрыв связи (A) */
  | 'unreachable';

interface FakeOrderServer {
  /** Ключи всех POST /orders/, в порядке прихода; `undefined` — без заголовка */
  postKeys: (string | undefined)[];
  /** Заказы, созданные сервером, по ключу */
  ordersByKey: Map<string, Record<string, unknown>>;
  /** Режим ответа для n-го POST (с нуля) */
  respond: (attempt: number) => OrderResponseMode;
  cartEmpty: boolean;
}

function makeOrder(id: number) {
  return {
    id,
    order_number: `FS-2026-${String(id).padStart(6, '0')}`,
    user: 1,
    customer_display_name: 'Александр Сидоров',
    status: 'pending',
    payment_method: 'card',
    payment_status: 'pending',
    is_master: true,
    vat_group: null,
    sent_to_1c: false,
    created_at: '2026-12-04T10:00:00Z',
    total_items: 1,
    total_amount: '1000.00',
    delivery_method: 'by_agreement',
    delivery_address: '123456, г. Москва, ул. Ленина, д. 10, кв. 5',
    delivery_cost: '0.00',
    items: [
      {
        id: 1,
        product: 1,
        product_name: 'Тестовый товар',
        product_sku: 'TEST-001',
        quantity: 1,
        unit_price: '1000.00',
        total_price: '1000.00',
      },
    ],
  };
}

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function setupFakeServer(page: Page, server: FakeOrderServer) {
  await page.route(
    url => url.pathname.includes('/cart'),
    async route => {
      if (route.request().method() === 'GET') {
        const items = server.cartEmpty ? [] : [cartItem];
        await json(route, 200, {
          items,
          total_items: items.length,
          total_price: items.length ? 1000 : 0,
        });
      } else {
        await json(route, 200, { success: true });
      }
    }
  );

  await page.route('**/api/v1/users/profile/**', route => json(route, 200, mockAuthUser));
  await page.route('**/api/v1/users/addresses/**', route => json(route, 200, []));
  await page.route('**/api/v1/auth/**', async route => {
    const url = route.request().url();
    if (url.includes('verify') || url.includes('refresh')) {
      await json(route, 200, { access: 'mock-token', refresh: 'mock-refresh' });
    } else {
      await route.continue();
    }
  });

  await page.route(
    url => url.pathname.includes('/api/v1/orders'),
    async route => {
      const request = route.request();
      const { pathname } = new URL(request.url());

      if (request.method() === 'POST') {
        const attempt = server.postKeys.length;
        const key = request.headers()['idempotency-key'];
        server.postKeys.push(key);
        const mode = server.respond(attempt);
        if (mode === 'unreachable') {
          await route.abort('failed');
          return;
        }

        let order = key ? server.ordersByKey.get(key) : undefined;
        if (!order) {
          if (server.cartEmpty) {
            await json(route, 400, { non_field_errors: ['Корзина пуста'] });
            return;
          }
          order = makeOrder(500 + server.ordersByKey.size);
          if (key) server.ordersByKey.set(key, order);
          server.cartEmpty = true;
        }

        if (mode === 'lost-500' || mode === 'lost-503') {
          const status = mode === 'lost-500' ? 500 : 503;
          await json(route, status, { detail: 'Internal Server Error' });
          return;
        }
        await json(route, 201, order);
        return;
      }

      // GET /orders/<id>/ — страница успеха
      const detail = pathname.match(/\/orders\/(\d+)\/?$/);
      if (detail) {
        const order = [...server.ordersByKey.values()].find(o => String(o.id) === detail[1]);
        await (order ? json(route, 200, order) : json(route, 404, { detail: 'Не найдено' }));
        return;
      }

      // GET /orders/ — раздел «Заказы»
      const results = [...server.ordersByKey.values()];
      await json(route, 200, { count: results.length, next: null, previous: null, results });
    }
  );
}

async function authenticate(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('refreshToken', 'mock-refresh-token');
  });
  await page
    .context()
    .addCookies([
      { name: 'refreshToken', value: 'mock-refresh-token', domain: 'localhost', path: '/' },
    ]);
}

async function fillCheckoutForm(page: Page) {
  await page.getByLabel('Электронная почта').fill('test@example.com');
  await page.getByLabel('Телефон').focus();
  await page.getByLabel('Телефон').fill('');
  await page.getByLabel('Телефон').pressSequentially('9001234567');
  await page.getByLabel('Имя').fill('Иван');
  await page.getByLabel('Фамилия').fill('Петров');
  await page.getByLabel('Город').fill('Москва');
  await page.getByLabel('Улица').fill('Ленина');
  await page.locator('input[name="house"]').fill('10');
  await page.locator('input[name="apartment"]').fill('5');
  await page.locator('input[name="postalCode"]').fill('123456');
  if (DELIVERY_METHOD_SELECTION_ENABLED) {
    await page.click('input[value="courier"]');
  }
}

async function openFilledCheckout(page: Page) {
  await page.goto('/checkout');
  await expect(page.locator('h2:has-text("Контактные данные")')).toBeVisible();
  await fillCheckoutForm(page);
  await expect(page.locator('[data-testid="cart-item"]').first()).toBeVisible();
  const submit = page.getByTestId('checkout-submit-button');
  await expect(submit).toBeEnabled();
  return submit;
}

function newServer(respond: FakeOrderServer['respond']): FakeOrderServer {
  return { postKeys: [], ordersByKey: new Map(), respond, cartEmpty: false };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test.describe('Оформление заказа: повтор после потери ответа', () => {
  test('C: ответ первой попытки потерян, автоматический повтор дошёл — один заказ, успех', async ({
    page,
  }) => {
    const server = newServer(attempt => (attempt === 0 ? 'lost-500' : 'ok'));
    await setupFakeServer(page, server);
    await authenticate(page);

    const submit = await openFilledCheckout(page);
    await submit.click();

    await expect(page).toHaveURL(/\/checkout\/success\/500$/, { timeout: 15000 });
    await expect(page.locator('text=Заказ успешно оформлен')).toBeVisible();
    expect(server.ordersByKey.size).toBe(1);
    expect(server.postKeys).toHaveLength(2);
    expect(server.postKeys[0]).toMatch(UUID_RE);
    expect(server.postKeys[1]).toBe(server.postKeys[0]);
  });

  test('D: все ответы потеряны — приписка со ссылкой; повторное нажатие — тот же заказ', async ({
    page,
  }) => {
    let serverDown = true;
    const server = newServer(attempt =>
      serverDown ? (attempt % 2 ? 'lost-503' : 'lost-500') : 'ok'
    );
    await setupFakeServer(page, server);
    await authenticate(page);

    const submit = await openFilledCheckout(page);
    await submit.click();

    // Исходная попытка и четыре автоматических повтора (паузы 1+2+4 с)
    const hint = page.getByTestId('order-outcome-unknown-hint').first();
    await expect(hint).toBeVisible({ timeout: 20000 });
    await expect(hint.getByRole('link', { name: '«Заказы»' })).toHaveAttribute(
      'href',
      '/profile/orders'
    );
    expect(server.postKeys).toHaveLength(5);
    expect(new Set(server.postKeys).size).toBe(1);
    expect(server.ordersByKey.size).toBe(1);

    serverDown = false;
    await expect(submit).toBeEnabled();
    await submit.click();

    await expect(page).toHaveURL(/\/checkout\/success\/500$/, { timeout: 15000 });
    expect(server.postKeys).toHaveLength(6);
    expect(server.postKeys[5]).toBe(server.postKeys[0]);
    expect(server.ordersByKey.size).toBe(1);
  });

  test('D, затем «Заказы» и назад — повтор на опустевшем чекауте открывает тот же заказ', async ({
    page,
  }) => {
    let serverDown = true;
    const server = newServer(() => (serverDown ? 'lost-500' : 'ok'));
    await setupFakeServer(page, server);
    await authenticate(page);

    const submit = await openFilledCheckout(page);
    await submit.click();
    const hint = page.getByTestId('order-outcome-unknown-hint').first();
    await expect(hint).toBeVisible({ timeout: 20000 });

    // Клиентский переход: ключ живёт в памяти вкладки
    await hint.getByRole('link', { name: '«Заказы»' }).click();
    await expect(page).toHaveURL(/\/profile\/orders$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/checkout$/);

    // Сервер корзину уже очистил: вместо «Корзина пуста» — предложение повторить
    const retryBlock = page.getByTestId('checkout-retry-order');
    await expect(retryBlock).toBeVisible();
    await expect(page.getByTestId('checkout-empty-cart')).toHaveCount(0);

    serverDown = false;
    await page.getByTestId('checkout-retry-order-button').click();

    await expect(page).toHaveURL(/\/checkout\/success\/500$/, { timeout: 15000 });
    expect(new Set(server.postKeys).size).toBe(1);
    expect(server.ordersByKey.size).toBe(1);
  });

  test('A: запрос до сервера не дошёл — заказа нет, корзина цела, приписка со ссылкой', async ({
    page,
  }) => {
    let reachable = false;
    const server = newServer(() => (reachable ? 'ok' : 'unreachable'));
    await setupFakeServer(page, server);
    await authenticate(page);

    const submit = await openFilledCheckout(page);
    await submit.click();

    await expect(page.getByTestId('order-outcome-unknown-hint').first()).toBeVisible();
    expect(server.ordersByKey.size).toBe(0);
    await expect(page.locator('[data-testid="cart-item"]').first()).toBeVisible();

    // Связь вернулась: тот же ключ, заказ создаётся один раз
    reachable = true;
    await submit.click();
    await expect(page).toHaveURL(/\/checkout\/success\/500$/, { timeout: 15000 });
    expect(server.ordersByKey.size).toBe(1);
    expect(new Set(server.postKeys).size).toBe(1);
  });
});
