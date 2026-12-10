/**
 * E2E: узкие экраны вне корзины — /partners, /checkout, страница успеха и панели InfoPanel
 * (jsdom ширину не считает)
 *
 * - /partners: уже 640 px шаги «Как начать сотрудничество» идут столбцом в обоих вариантах
 *   (`numbered`, `timeline`), от 640 px — в ряд; прокрутки вбок нет.
 * - /checkout: название и сумма позиции внутри блока «Ваш заказ», зазор между ними не меньше
 *   12 px; список проблемных позиций в панели отказа на 320 px — около 226 px.
 * - Страница успеха: длинное слово названия не шире своей колонки и не заходит под сумму.
 * - InfoPanel: уже 640 px иконка скрыта и текст занимает всю ширину панели; от 640 px — иконка
 *   и колонка текста рядом, без наложений.
 *
 * Шапку сайта на 768–899 px не меряем: вне объёма (в deferred-work.md).
 */

import { test, expect, Locator, Page } from '@playwright/test';

/** Шаги и панели меняют вид на 640 px (breakpoint `sm`) */
const NARROW_WIDTHS = [320, 360, 390, 639];
const WIDE_WIDTHS = [640, 1024, 1280];
const ALL_WIDTHS = [...NARROW_WIDTHS, ...WIDE_WIDTHS];
const isNarrow = (width: number) => width < 640;

/** Название с длинным словом без точек переноса: растягивает всё, что не умеет сжиматься */
const LONG_NAME = 'QA Электромиостимуляционный многофункциональный тренажёр профессиональный';
/** Артикул из 24 знаков без точек переноса */
const LONG_SKU = 'ABCDEFGHIJKLMNOPQRSTUVWX';
const BIG_AMOUNT = '14942139.00';

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const mockUser = {
  id: 1,
  email: 'user@example.com',
  first_name: 'Александр',
  last_name: 'Сидоров',
  phone: '+79009876543',
  role: 'retail',
};

const mockCart = {
  id: 1,
  items: [
    {
      id: 1,
      variant_id: 101,
      product: { id: 1, name: LONG_NAME, slug: 'test-product', image: null },
      variant: { sku: LONG_SKU, color_name: 'Красный', size_value: 'M' },
      quantity: 1,
      unit_price: BIG_AMOUNT,
      total_price: BIG_AMOUNT,
    },
  ],
  total_items: 1,
  total_amount: BIG_AMOUNT,
};

const unavailableBody = {
  code: 'cart_items_unavailable',
  detail: 'Часть позиций заказать нельзя',
  items: [
    {
      variant_id: 101,
      product_name: LONG_NAME,
      color_name: 'Красный',
      size_value: 'M',
      sku: LONG_SKU,
      problem: 'insufficient_stock',
      requested: 99,
      available: 3,
      min_quantity: null,
    },
  ],
};

const mockOrder = {
  id: 245,
  order_number: '0462026007',
  user: 1,
  status: 'pending',
  total_amount: BIG_AMOUNT,
  discount_amount: '0.00',
  delivery_cost: '0.00',
  delivery_address: 'Москва, ул. Ленина, д. 10, кв. 25, 123456',
  delivery_method: 'by_agreement',
  items: [
    {
      id: 1,
      product: { id: 1, name: LONG_NAME },
      product_name: LONG_NAME,
      product_sku: LONG_SKU,
      quantity: 99,
      unit_price: '150000.00',
      total_price: BIG_AMOUNT,
      variant_info: 'Размер: M, Цвет: Красный',
      variant_size: 'M',
      variant_color: 'Красный',
    },
    {
      id: 2,
      product: { id: 2, name: 'Мяч футбольный' },
      product_name: 'Мяч футбольный',
      product_sku: 'BALL-1',
      quantity: 1,
      unit_price: '2500.00',
      total_price: '2500.00',
      variant_info: '',
      variant_size: '5',
      variant_color: 'Белый',
    },
  ],
};

/** Общий мок API и баннер cookie, который не должен перекрывать страницу на узком экране */
async function setupBase(page: Page) {
  // Playwright применяет маршруты с последнего: общий регистрируется первым
  await page.route('**/api/v1/**', route => route.fulfill(json([])));
  await page.addInitScript(() => localStorage.setItem('cookie_consent', 'declined:v2'));
}

/** Авторизованная сессия, как в checkout.spec.ts: без неё формы на /checkout нет */
async function authenticate(page: Page) {
  await page.addInitScript(() => localStorage.setItem('refreshToken', 'mock-refresh-token'));
  await page
    .context()
    .addCookies([{ name: 'refreshToken', value: 'mock-refresh-token', domain: 'localhost', path: '/' }]);
  await page.route('**/api/v1/users/profile/**', route => route.fulfill(json(mockUser)));
  await page.route('**/api/v1/auth/**', route =>
    route.fulfill(json({ access: 'mock-token', refresh: 'mock-refresh' }))
  );
}

async function pageOverflow(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
}

/**
 * Раскладка панели одним замером: иконка, колонка текста и всё, что вышло за поле панели.
 * Колонка текста — последний ребёнок панели, кроме кнопки закрытия.
 */
async function measurePanel(panel: Locator) {
  return panel.evaluate(element => {
    const box = (el: Element) => el.getBoundingClientRect().toJSON() as DOMRect;
    const style = getComputedStyle(element);
    const outer = element.getBoundingClientRect();
    const inner = {
      left: outer.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
      right: outer.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
    };
    const [icon, ...rest] = Array.from(element.children);
    const text = rest.filter(el => el.tagName !== 'BUTTON').pop()!;

    return {
      outer: box(element),
      inner,
      iconVisible: getComputedStyle(icon).display !== 'none',
      icon: box(icon),
      text: box(text),
      // Последний блок колонки — основной текст; без кнопки закрытия справа место не резервируют
      contentGutter: parseFloat(getComputedStyle(text.lastElementChild!).paddingRight),
      textOverflow: text.scrollWidth - text.clientWidth,
      beyondPanel: Array.from(element.querySelectorAll('*'))
        .filter(el => el.getBoundingClientRect().right > outer.right + 0.5)
        .map(el => el.outerHTML.slice(0, 80)),
    };
  });
}

/**
 * Панель читается без наложений: уже 640 px иконки нет и текст занимает всю ширину панели,
 * от 640 px иконка и колонка текста стоят рядом через зазор 16 px
 */
async function expectPanelReadable(panel: Locator, width: number) {
  const m = await measurePanel(panel);

  expect(m.iconVisible).toBe(!isNarrow(width));
  expect(m.beyondPanel).toEqual([]);
  expect(m.textOverflow).toBe(0);
  expect(m.text.right).toBeLessThanOrEqual(m.inner.right + 0.5);
  // Панели без `onDismiss` не оставляют справа 32 px под крестик
  expect(m.contentGutter).toBe(0);
  if (isNarrow(width)) {
    expect(m.text.left).toBeCloseTo(m.inner.left, 0);
    expect(m.text.right).toBeCloseTo(m.inner.right, 0);
  } else {
    expect(m.icon.left).toBeCloseTo(m.inner.left, 0);
    expect(m.text.left).toBeGreaterThanOrEqual(m.icon.right + 16 - 0.5);
  }
  return m;
}

test.describe('/partners', () => {
  for (const variant of ['numbered', 'timeline'] as const) {
    for (const width of ALL_WIDTHS) {
      test(`${variant}, ${width} px: шаги ${isNarrow(width) ? 'столбцом' : 'в ряд'}, прокрутки вбок нет`, async ({
        page,
      }) => {
        await page.setViewportSize({ width, height: 800 });
        await setupBase(page);
        await page.goto('/partners');

        const steps = page.getByRole('list', { name: 'Шаги процесса' });
        await expect(steps).toBeVisible({ timeout: 60000 });

        if (variant === 'timeline') {
          // На странице шаги только `numbered` со стрелками: вариант подменяется классом на корне,
          // а в разделители подставляется линия модуля — как в настоящем `timeline`
          await steps.evaluate(root => {
            const numbered = Array.from(root.classList).find(name => name.includes('numbered'))!;
            const stem = numbered.split(/[_-]/)[0];
            // Имя класса в модуле: `stem-module__hash__name` (Turbopack) или `stem_name__hash` (webpack)
            const localName = (name: string) => {
              const parts = name.split('__');
              return parts.length > 2 ? parts[parts.length - 1] : parts[0].split('_').pop()!;
            };
            const classes: Record<string, string> = {};
            const walk = (rules: CSSRuleList) => {
              for (const rule of Array.from(rules)) {
                const selector = (rule as CSSStyleRule).selectorText;
                for (const match of selector?.matchAll(/\.([\w-]+)/g) ?? []) {
                  if (match[1].startsWith(stem)) classes[localName(match[1])] = match[1];
                }
                if ('cssRules' in rule) walk((rule as CSSGroupingRule).cssRules);
              }
            };
            for (const sheet of Array.from(document.styleSheets)) {
              try {
                walk(sheet.cssRules);
              } catch {
                // чужая таблица стилей недоступна для чтения
              }
            }
            if (!classes.timeline || !classes.line) {
              throw new Error('Классы timeline и line модуля ProcessSteps не найдены');
            }
            root.classList.replace(numbered, classes.timeline);
            for (const separator of Array.from(root.children)) {
              if (separator.getAttribute('role') === 'listitem') continue;
              const line = document.createElement('div');
              line.className = classes.line;
              separator.replaceChildren(line);
            }
          });
        }
        await page.evaluate(() => document.fonts.ready);

        const m = await steps.evaluate(root => {
          const box = (el: Element) => el.getBoundingClientRect().toJSON() as DOMRect;
          const children = Array.from(root.children);
          const steps = children.filter(el => el.getAttribute('role') === 'listitem');
          const separators = children.filter(el => el.getAttribute('role') !== 'listitem');
          const centerX = (el: Element) => {
            const rect = el.getBoundingClientRect();
            return rect.left + rect.width / 2;
          };
          return {
            direction: getComputedStyle(root).flexDirection,
            root: box(root),
            rootOverflow: root.scrollWidth - root.clientWidth,
            items: steps.map(box),
            // Стрелка или линия внутри разделителя и кружок номера шага перед ним
            separators: separators.map((separator, index) => ({
              box: box(separator),
              content: box(separator.firstElementChild!),
              contentCenter: centerX(separator.firstElementChild!),
              circleCenter: centerX(steps[index].firstElementChild!),
            })),
          };
        });

        expect(await pageOverflow(page)).toBe(0);
        expect(m.rootOverflow).toBe(0);
        expect(m.items.length).toBeGreaterThan(1);
        for (const item of m.items) {
          expect(item.left).toBeGreaterThanOrEqual(m.root.left - 0.5);
          expect(item.right).toBeLessThanOrEqual(m.root.right + 0.5);
        }

        if (isNarrow(width)) {
          expect(m.direction).toBe('column');
          // Каждый следующий шаг начинается ниже предыдущего
          m.items.slice(1).forEach((item, index) => {
            expect(item.top).toBeGreaterThanOrEqual(m.items[index].bottom);
          });
          // Разделители между шагами: стоят между шагами, шаги на них не заходят
          expect(m.separators).toHaveLength(m.items.length - 1);
          m.separators.forEach((separator, index) => {
            expect(separator.box.top).toBeGreaterThanOrEqual(m.items[index].bottom - 0.5);
            expect(m.items[index + 1].top).toBeGreaterThanOrEqual(separator.box.bottom - 0.5);
            // Стрелка или линия не выходит за блок разделителя по высоте
            expect(separator.content.top).toBeGreaterThanOrEqual(separator.box.top - 0.5);
            expect(separator.content.bottom).toBeLessThanOrEqual(separator.box.bottom + 0.5);
            // Центр стрелки или линии по x — на центре кружка номера (x = 24 px от края шагов)
            expect(Math.abs(separator.contentCenter - separator.circleCenter)).toBeLessThanOrEqual(1);
          });
        } else {
          expect(m.direction).toBe('row');
          // Все шаги на одной строке
          for (const item of m.items) {
            expect(item.top).toBeCloseTo(m.items[0].top, 0);
          }
        }
      });
    }
  }

  for (const width of [320, 1280]) {
    test(`${width} px: панель «Персональный специалист» читается без наложений`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupBase(page);
      await page.goto('/partners');

      // Роль alert есть и у скрытого объявителя маршрутов Next: панель отбираем по тексту
      const panel = page.getByRole('alert').filter({ hasText: 'Персональный специалист' });
      await expect(panel).toBeVisible({ timeout: 60000 });
      await page.evaluate(() => document.fonts.ready);
      await expectPanelReadable(panel, width);
      expect(await pageOverflow(page)).toBe(0);
    });
  }
});

test.describe('/checkout', () => {
  async function openCheckout(page: Page, width: number) {
    await page.setViewportSize({ width, height: 800 });
    await setupBase(page);
    await page.route('**/api/v1/cart/**', route => route.fulfill(json(mockCart)));
    await authenticate(page);
  }

  for (const width of ALL_WIDTHS) {
    test(`${width} px: название и сумма позиции внутри блока «Ваш заказ»`, async ({ page }) => {
      await openCheckout(page, width);
      await page.goto('/checkout');

      const summary = page.getByTestId('order-summary');
      await expect(page.getByTestId('cart-item')).toBeVisible({ timeout: 60000 });
      await page.evaluate(() => document.fonts.ready);

      const m = await summary.evaluate(element => {
        // Строк текста: у flex-элемента высота растянута по соседу, поэтому считаем по тексту
        const lineCount = (el: Element) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set(Array.from(range.getClientRects()).map(rect => Math.round(rect.top))).size;
        };
        const box = (el: Element) => el.getBoundingClientRect().toJSON() as DOMRect;
        const style = getComputedStyle(element);
        const outer = element.getBoundingClientRect();
        const inner = {
          left: outer.left + parseFloat(style.paddingLeft),
          right: outer.right - parseFloat(style.paddingRight),
        };
        const row = element.querySelector('[data-testid="cart-item"]')!;
        const [nameColumn, total] = Array.from(row.children);

        return {
          outer: box(element),
          inner,
          name: box(nameColumn),
          nameOverflow: nameColumn.scrollWidth - nameColumn.clientWidth,
          total: box(total),
          totalText: total.textContent,
          totalLines: lineCount(total),
          // Всё внутри блока должно помещаться в его поле (padding не считается за вылет)
          beyondInner: [row, ...Array.from(row.querySelectorAll('*'))]
            .filter(el => {
              const rect = el.getBoundingClientRect();
              return rect.right > inner.right + 0.5 || rect.left < inner.left - 0.5;
            })
            .map(el => el.outerHTML.slice(0, 80)),
        };
      });

      // Разделитель разрядов в ru-RU — неразрывный пробел: сравниваем цифры
      expect(m.totalText?.replace(/\D/g, '')).toBe('14942139');
      expect(m.beyondInner).toEqual([]);
      expect(m.nameOverflow).toBe(0);
      expect(m.total.right).toBeLessThanOrEqual(m.inner.right + 0.5);
      // Сумма не разорвана на строки, между названием и суммой зазор не меньше 12 px
      expect(m.totalLines).toBe(1);
      expect(m.total.left - m.name.right).toBeGreaterThanOrEqual(12 - 0.5);
      expect(await pageOverflow(page)).toBe(0);
    });
  }

  for (const width of [320, 1280]) {
    test(`${width} px: панель отказа оформления читается, прокрутки вбок нет`, async ({ page }) => {
      await openCheckout(page, width);
      await page.route('**/api/v1/orders/**', route =>
        route.fulfill(json(unavailableBody, 400))
      );
      await page.goto('/checkout');

      await page.locator('input[name="city"]').fill('Москва');
      await page.locator('input[name="street"]').fill('Ленина');
      await page.locator('input[name="house"]').fill('10');
      await page.locator('input[name="postalCode"]').fill('123456');
      const submitButton = page.getByTestId('checkout-submit-button');
      await expect(submitButton).toBeEnabled({ timeout: 60000 });
      await submitButton.click();

      const panel = page.getByRole('alert').filter({ hasText: 'Ошибка оформления заказа' });
      const list = panel.getByRole('list', { name: 'Проблемные позиции' });
      await expect(list).toBeVisible();
      await page.evaluate(() => document.fonts.ready);

      await expectPanelReadable(panel, width);
      expect(await pageOverflow(page)).toBe(0);

      if (width === 320) {
        // Поля страницы 16 + 16, панели 1 + 20 + 20 и отступ списка 20: 320 − 94 = 226
        const item = await list
          .getByRole('listitem')
          .first()
          .evaluate(el => ({
            width: el.getBoundingClientRect().width,
            overflow: el.scrollWidth - el.clientWidth,
            text: el.textContent,
          }));
        expect(item.text).toContain(`арт. ${LONG_SKU}`);
        expect(item.width).toBeGreaterThanOrEqual(224);
        expect(item.width).toBeLessThanOrEqual(228);
        expect(item.overflow).toBe(0);
      }
    });
  }
});

test.describe('/checkout: повтор оформления с неизвестным исходом', () => {
  for (const width of [320, 1280]) {
    test(`${width} px: панель ошибки повтора читается, прокрутки вбок нет`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupBase(page);
      // Заказ «создан», но ответ не получен: после 5xx сервер отдаёт уже пустую корзину
      let cart: unknown = mockCart;
      await page.route('**/api/v1/cart/**', route => route.fulfill(json(cart)));
      await page.route('**/api/v1/orders/**', route =>
        route.fulfill(json({ detail: 'Внутренняя ошибка сервера' }, 500))
      );
      await authenticate(page);
      await page.goto('/checkout');

      await page.locator('input[name="city"]').fill('Москва');
      await page.locator('input[name="street"]').fill('Ленина');
      await page.locator('input[name="house"]').fill('10');
      await page.locator('input[name="postalCode"]').fill('123456');
      const submitButton = page.getByTestId('checkout-submit-button');
      await expect(submitButton).toBeEnabled({ timeout: 60000 });
      await submitButton.click();
      await expect(page.getByRole('alert').filter({ hasText: 'Ошибка оформления заказа' })).toBeVisible();

      // Клиентский переход туда и обратно: ключ повтора живёт в памяти вкладки
      cart = { id: 1, items: [], total_items: 0, total_amount: '0.00' };
      await page.getByRole('link', { name: /^Корзина/ }).click();
      await page.waitForURL('**/cart', { timeout: 60000 });
      await page.goBack();

      await expect(page.getByTestId('checkout-retry-order')).toBeVisible({ timeout: 60000 });
      await page.getByTestId('checkout-retry-order-button').click();

      const panel = page
        .getByTestId('checkout-retry-order')
        .getByRole('alert')
        .filter({ hasText: 'Ошибка оформления заказа' });
      await expect(panel).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      await expectPanelReadable(panel, width);
      expect(await pageOverflow(page)).toBe(0);
    });
  }
});

test.describe('/checkout/success/[orderId]', () => {
  for (const width of ALL_WIDTHS) {
    test(`${width} px: название позиции не шире своей колонки, прокрутки вбок нет`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupBase(page);
      await authenticate(page);
      await page.route('**/api/v1/orders/245/**', route => route.fulfill(json(mockOrder)));
      await page.goto('/checkout/success/245');

      const variants = page.getByTestId('order-success-item-variant');
      await expect(variants).toHaveCount(2, { timeout: 60000 });
      await page.evaluate(() => document.fonts.ready);

      const rows = await variants.evaluateAll(elements =>
        elements.map(variant => {
          // Строк текста: у flex-элемента высота растянута по соседу, поэтому считаем по тексту
          const lineCount = (el: Element) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return new Set(Array.from(range.getClientRects()).map(rect => Math.round(rect.top))).size;
          };
          const box = (el: Element) => el.getBoundingClientRect().toJSON() as DOMRect;
          const column = variant.parentElement!;
          const name = column.firstElementChild!;
          const price = column.parentElement!.lastElementChild!;
          return {
            column: box(column),
            columnOverflow: column.scrollWidth - column.clientWidth,
            name: box(name),
            price: box(price),
            priceText: price.textContent,
            priceLines: lineCount(price),
          };
        })
      );

      // Разделитель разрядов в ru-RU — неразрывный пробел: сравниваем цифры
      expect(rows[0].priceText?.replace(/\D/g, '')).toBe('14942139');
      for (const row of rows) {
        expect(row.columnOverflow).toBe(0);
        // Название не шире колонки и не заходит под колонку суммы
        expect(row.name.left).toBeGreaterThanOrEqual(row.column.left - 0.5);
        expect(row.name.right).toBeLessThanOrEqual(row.column.right + 0.5);
        expect(row.name.right).toBeLessThanOrEqual(row.price.left + 0.5);
        expect(row.priceLines).toBe(1);
      }
      expect(await pageOverflow(page)).toBe(0);
    });
  }

  for (const width of [320, 1280]) {
    test(`${width} px: панель «Что дальше?» читается без наложений`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await setupBase(page);
      await authenticate(page);
      await page.route('**/api/v1/orders/245/**', route => route.fulfill(json(mockOrder)));
      await page.goto('/checkout/success/245');

      const panel = page.getByRole('alert').filter({ hasText: 'Что дальше?' });
      await expect(panel).toBeVisible({ timeout: 60000 });
      await page.evaluate(() => document.fonts.ready);
      await expectPanelReadable(panel, width);
      expect(await pageOverflow(page)).toBe(0);
    });
  }
});
