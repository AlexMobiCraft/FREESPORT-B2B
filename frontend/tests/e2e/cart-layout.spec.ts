/**
 * E2E: раскладка карточки корзины, подсветки проблемной позиции и сводки «Позиций с проблемами»
 * (jsdom ширину не считает)
 *
 * Уже 640 px кнопка удаления стоит в правом верхнем углу карточки, счётчик с суммой занимают
 * всю её ширину; от 640 px картинка и кнопка — боковые колонки. Страница не прокручивается вбок.
 * Подпись проблемы с действиями идёт под счётчиком и раскладку не ломает.
 */

import { test, expect, Page } from '@playwright/test';

/** Артикул без точек переноса: расширяет всё, что не умеет сжиматься */
const LONG_SKU = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

const mockCart = {
  id: 1,
  items: [
    {
      id: 1,
      variant_id: 101,
      product: {
        id: 1,
        name: 'Перчатки боксерские тренировочные профессиональные из натуральной кожи',
        slug: 'test-product',
        image: '/__e2e__/tall.svg',
      },
      variant: { sku: LONG_SKU, color_name: 'Красный', size_value: 'M' },
      quantity: 99,
      unit_price: '150000.00',
      total_price: '14850000.00',
    },
  ],
  total_items: 99,
  total_amount: '14850000.00',
};

/** Та же позиция, но остатка не хватает: подпись «Доступно: 3» и две кнопки действий */
const problemCart = {
  ...mockCart,
  items: [
    {
      ...mockCart.items[0],
      order_problem: { problem: 'insufficient_stock', available: 3, min_quantity: null },
    },
  ],
};

/** Длинная корзина: проблемная позиция — последняя, ниже первого экрана */
const longCart = {
  id: 1,
  items: Array.from({ length: 8 }, (_, index) => ({
    id: index + 1,
    variant_id: 200 + index,
    product: { id: index + 1, name: `Мяч футбольный ${index + 1}`, slug: `ball-${index}`, image: null },
    variant: { sku: `BALL-${index + 1}`, color_name: 'Белый', size_value: '5' },
    quantity: 1,
    unit_price: '2500.00',
    total_price: '2500.00',
    order_problem:
      index === 7 ? { problem: 'insufficient_stock', available: 0, min_quantity: null } : null,
  })),
  total_items: 8,
  total_amount: '20000.00',
};

/** Фото 1:3 — по высоте видно, что пропорции сохранены */
const TALL_IMAGE =
  '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="600"><rect width="200" height="600" fill="#369"/></svg>';

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

async function setupMocks(page: Page, cart: unknown = mockCart) {
  // Playwright применяет маршруты с последнего: общий регистрируется первым
  await page.route('**/api/v1/**', route => route.fulfill(json([])));
  await page.route('**/api/v1/cart/**', route => route.fulfill(json(cart)));
  await page.route('**/__e2e__/tall.svg', route =>
    route.fulfill({ status: 200, contentType: 'image/svg+xml', body: TALL_IMAGE })
  );
  // Баннер cookie не должен перекрывать кнопки на узком экране
  await page.addInitScript(() => localStorage.setItem('cookie_consent', 'declined:v2'));
}

/** Все прямоугольники одним замером, чтобы перерисовка не развела их по времени */
async function measureCard(page: Page) {
  const card = page.getByTestId('cart-item-card');
  await expect(card).toBeVisible({ timeout: 60000 });
  await expect
    .poll(() =>
      page.getByTestId('cart-item-image').evaluate(el => (el as HTMLImageElement).naturalHeight)
    )
    .toBeGreaterThan(0);
  await page.evaluate(() => document.fonts.ready);

  return card.evaluate(element => {
    const find = (selector: string) => element.querySelector(selector) as HTMLElement;
    const box = (el: Element) => el.getBoundingClientRect().toJSON() as DOMRect;
    const style = getComputedStyle(element);
    const outer = element.getBoundingClientRect();
    const inner = {
      left: outer.left + parseFloat(style.paddingLeft),
      right: outer.right - parseFloat(style.paddingRight),
      top: outer.top + parseFloat(style.paddingTop),
      bottom: outer.bottom - parseFloat(style.paddingBottom),
    };
    const button = find('[data-testid="remove-item-button"]');
    const problem = element.querySelector('[data-testid="cart-item-problem"]');
    const name = find('[data-testid="cart-item-name"]');
    const sku = find('[data-testid="cart-item-sku"]');
    const quantity = find('[role="spinbutton"]');

    return {
      pageOverflow:
        document.documentElement.scrollWidth - document.documentElement.clientWidth,
      // Кнопке разрешено заходить в поле карточки, она проверяется отдельно
      beyondPadding: [...element.querySelectorAll('*')]
        .filter(el => !button.contains(el))
        .filter(el => el.getBoundingClientRect().right > inner.right + 0.5)
        .map(el => el.outerHTML.slice(0, 80)),
      textOverflow: [name, sku].map(el => el.scrollWidth - el.clientWidth),
      card: box(element),
      inner,
      image: box(find('[data-testid="cart-item-image"]')),
      name: box(name),
      sku: box(sku),
      quantity: box(quantity),
      quantityRow: box(quantity.parentElement!),
      price: box(find('[data-testid="cart-item-total-price"]').parentElement!),
      button: box(button),
      problem: problem ? box(problem) : null,
    };
  });
}

const intersects = (a: DOMRect, b: DOMRect) =>
  a.left < b.right - 0.5 &&
  b.left < a.right - 0.5 &&
  a.top < b.bottom - 0.5 &&
  b.top < a.bottom - 0.5;

test.describe('Раскладка корзины', () => {
  for (const width of [320, 390]) {
    test(`${width} px: всё помещается, кнопка удаления в углу карточки`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupMocks(page);
      await page.goto('/cart');
      const m = await measureCard(page);

      expect(m.pageOverflow).toBe(0);
      expect(m.beyondPadding).toEqual([]);
      expect(m.textOverflow).toEqual([0, 0]);

      expect(m.button.width).toBeGreaterThanOrEqual(44);
      expect(m.button.height).toBeGreaterThanOrEqual(44);
      expect(m.button.left).toBeGreaterThanOrEqual(m.card.left);
      expect(m.button.right).toBeLessThanOrEqual(m.card.right);
      expect(m.button.top).toBeGreaterThanOrEqual(m.card.top);
      expect(m.button.bottom).toBeLessThanOrEqual(m.card.bottom);
      expect(intersects(m.button, m.name)).toBe(false);
      expect(intersects(m.button, m.sku)).toBe(false);

      expect(m.image.width).toBeCloseTo(64, 0);
      expect(m.image.height).toBeCloseTo(192, 0);

      // Счётчик и сумма — на всю ширину карточки
      expect(m.quantityRow.left).toBeCloseTo(m.inner.left, 0);
      expect(m.quantityRow.right).toBeCloseTo(m.inner.right, 0);
      // На 320 px сумма не помещается рядом со счётчиком и переносится под него
      if (width === 320) {
        expect(m.price.top).toBeGreaterThanOrEqual(m.quantity.bottom);
      }
    });
  }

  for (const width of [640, 1280]) {
    test(`${width} px: картинка и кнопка — боковые колонки`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupMocks(page);
      await page.goto('/cart');
      const m = await measureCard(page);

      expect(m.image.width).toBeCloseTo(88, 0);
      expect(m.image.height).toBeCloseTo(264, 0);

      // Картинка слева, название и артикул в средней колонке
      expect(m.image.left).toBeCloseTo(m.inner.left, 0);
      expect(m.name.left).toBeGreaterThanOrEqual(m.image.right);
      expect(m.sku.left).toBeCloseTo(m.name.left, 0);
      // Артикул не растянут по высоте рядом с высоким фото
      expect(m.sku.height).toBeLessThan(m.image.height / 2);

      // Счётчик остаётся в средней колонке и прижат к низу рядом с высоким фото
      expect(m.quantityRow.left).toBeCloseTo(m.name.left, 0);
      expect(m.quantityRow.top).toBeGreaterThanOrEqual(m.sku.bottom);
      expect(m.quantityRow.bottom).toBeCloseTo(m.image.bottom, 0);

      // Кнопка — правая колонка на всю высоту карточки
      expect(m.button.left).toBeGreaterThanOrEqual(m.name.right);
      expect(m.button.left).toBeGreaterThanOrEqual(m.sku.right);
      expect(m.button.left).toBeGreaterThanOrEqual(m.quantityRow.right);
      expect(m.button.right).toBeCloseTo(m.inner.right, 0);
      expect(m.button.top).toBeCloseTo(m.inner.top, 0);
      expect(m.button.bottom).toBeCloseTo(m.inner.bottom, 0);
    });
  }

  for (const width of [320, 390]) {
    test(`${width} px: проблемная позиция помещается, кнопка удаления на месте`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupMocks(page, problemCart);
      await page.goto('/cart');
      const m = await measureCard(page);

      expect(m.pageOverflow).toBe(0);
      expect(m.beyondPadding).toEqual([]);
      expect(m.textOverflow).toEqual([0, 0]);

      // Кнопка-корзина — в правом верхнем углу, как у карточки без проблем
      expect(m.button.width).toBeGreaterThanOrEqual(44);
      expect(m.button.height).toBeGreaterThanOrEqual(44);
      expect(m.button.right).toBeLessThanOrEqual(m.card.right);
      expect(m.button.top).toBeGreaterThanOrEqual(m.card.top);
      expect(intersects(m.button, m.name)).toBe(false);
      expect(intersects(m.button, m.sku)).toBe(false);

      // Подпись с действиями — под счётчиком, во всю ширину карточки, кнопку не задевает
      expect(m.problem).not.toBeNull();
      expect(m.problem!.top).toBeGreaterThanOrEqual(m.quantityRow.bottom);
      expect(m.problem!.left).toBeCloseTo(m.inner.left, 0);
      expect(m.problem!.right).toBeCloseTo(m.inner.right, 0);
      expect(intersects(m.button, m.problem!)).toBe(false);

      const problem = page.getByTestId('cart-item-problem');
      await expect(problem).toContainText('Доступно: 3');
      await expect(problem.getByRole('button', { name: 'Уменьшить до 3' })).toBeVisible();
      await expect(problem.getByRole('button', { name: 'Удалить' })).toBeVisible();
      await expect(page.getByTestId('cart-problems-summary')).toContainText(
        'Позиций с проблемами: 1'
      );
    });
  }

  test('переход из сводки: проблемная позиция под шапкой и в фокусе', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await setupMocks(page, longCart);
    await page.goto('/cart');

    const card = page.locator('[data-testid="cart-item-card"][data-order-problem]');
    await expect(card).toHaveCount(1, { timeout: 60000 });
    // Сначала позиция ниже первого экрана
    expect((await card.boundingBox())!.y).toBeGreaterThan(800);

    await page.getByRole('button', { name: 'Перейти к первой' }).click();

    await expect(card).toBeFocused();
    const header = (await page.locator('header').first().boundingBox())!;
    const headerBottom = header.y + header.height;
    // Плавная прокрутка: ждём, пока карточка остановится (NaN — ещё едет)
    const settledTop = async () => {
      const before = (await card.boundingBox())!.y;
      await page.waitForTimeout(150);
      const after = (await card.boundingBox())!.y;
      return before === after ? after : NaN;
    };
    await expect.poll(settledTop).toBeGreaterThanOrEqual(headerBottom);
    expect((await card.boundingBox())!.y).toBeLessThan(800);
    await expect(card).toBeInViewport();
  });

  test('320 px: после отказа оформления — подсветка и сводка, статичной панели нет', async ({
    page,
  }) => {
    const sku = LONG_SKU.slice(0, 24);
    await page.setViewportSize({ width: 320, height: 800 });
    await setupMocks(page, problemCart);

    // Авторизованная сессия, как в checkout.spec.ts: без неё формы на /checkout нет
    await page.addInitScript(() => localStorage.setItem('refreshToken', 'mock-refresh-token'));
    await page
      .context()
      .addCookies([
        { name: 'refreshToken', value: 'mock-refresh-token', domain: 'localhost', path: '/' },
      ]);
    await page.route('**/api/v1/users/profile/**', route =>
      route.fulfill(
        json({
          id: 1,
          email: 'user@example.com',
          first_name: 'Александр',
          last_name: 'Сидоров',
          phone: '+79009876543',
          role: 'retail',
        })
      )
    );
    await page.route('**/api/v1/auth/**', route =>
      route.fulfill(json({ access: 'mock-token', refresh: 'mock-refresh' }))
    );
    await page.route('**/api/v1/orders/**', route =>
      route.fulfill(
        json(
          {
            code: 'cart_items_unavailable',
            detail: 'Часть позиций заказать нельзя',
            items: [
              {
                variant_id: 101,
                product_name: 'Тестовый товар',
                color_name: 'Красный',
                size_value: 'M',
                sku,
                problem: 'insufficient_stock',
                requested: 99,
                available: 3,
                min_quantity: null,
              },
            ],
          },
          400
        )
      )
    );

    await page.goto('/checkout');
    // Контакты заполняются из профиля
    await page.locator('input[name="city"]').fill('Москва');
    await page.locator('input[name="street"]').fill('Ленина');
    await page.locator('input[name="house"]').fill('10');
    await page.locator('input[name="postalCode"]').fill('123456');
    const submitButton = page.getByTestId('checkout-submit-button');
    await expect(submitButton).toBeEnabled();
    await submitButton.click();

    await page.getByRole('link', { name: 'Перейти в корзину' }).first().click();
    // Первый заход на /cart в dev-сервере ждёт компиляции
    await expect(page.getByTestId('cart-problems-summary')).toContainText(
      'Позиций с проблемами: 1',
      { timeout: 60000 }
    );
    await expect(page.getByTestId('cart-item-problem')).toContainText('Доступно: 3');
    await expect(page.getByTestId('cart-problems')).toHaveCount(0);
    await expect(page.getByText('Не удалось заказать (по состоянию')).toHaveCount(0);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth
    );
    expect(overflow).toBe(0);
  });
});
