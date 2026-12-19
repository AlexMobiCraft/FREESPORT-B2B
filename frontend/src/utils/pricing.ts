/**
 * Утилиты для работы с ценообразованием (Story 12.1)
 */

import type { Product, ProductDetail, ProductPrice, ProductVariant } from '@/types/api';

export type UserRole =
  | 'retail'
  | 'wholesale_level1'
  | 'wholesale_level2'
  | 'wholesale_level3'
  | 'wholesale_level4'
  | 'trainer'
  | 'federation_rep'
  // Роли с собственной ценой из 1С («VIP цены», «СПЕЦЦЕНА», «Дилерская цена»): сырых
  // цен API не отдаёт, итог приходит в current_price / regular_price
  | 'vip'
  | 'special_price'
  | 'dealer'
  | 'admin'
  // Контрагент 1С без портального аккаунта: цены розничные (ветка default)
  | 'unregistered'
  | 'guest';

/**
 * Видит ли роль B2B-информацию (РРЦ, МРЦ, оптовые условия).
 *
 * Не «всё, кроме retail»: гость, а также контрагент 1С без портального
 * аккаунта (`unregistered`) к B2B-ценам доступа не имеют.
 */
export function isB2BRole(role: UserRole | undefined): boolean {
  return (
    role === 'wholesale_level1' ||
    role === 'wholesale_level2' ||
    role === 'wholesale_level3' ||
    role === 'wholesale_level4' ||
    role === 'trainer' ||
    role === 'federation_rep' ||
    role === 'vip' ||
    role === 'special_price' ||
    role === 'dealer'
  );
}

/**
 * Роль, чью цену API отдаёт только итогом: в `current_price` / `regular_price`.
 * Сырых `vip_price`, `special_price` и `dealer_price` в ответах каталога нет, поэтому цену
 * по полям товара (`opt1_price`, `price.wholesale`) для этих ролей не собрать.
 */
export function isApiPricedRole(role: UserRole | undefined): boolean {
  return role === 'vip' || role === 'special_price' || role === 'dealer';
}

/** Поля цен товара или варианта, по которым решается, применена ли акция. */
export interface PromoPricingSource {
  promo_price?: string | null;
  current_price?: string | null;
}

/**
 * Применена ли акция для этого клиента.
 *
 * Клиент платит меньшую из цен — своей и акционной, поэтому `current_price` не бывает
 * выше `promo_price`. Равенство значит «платит акцию»; `current_price` ниже акционной —
 * клиент платит свою цену, и акция ему не выгодна. Одно правило управляет бейджем «Акция»,
 * зачёркнутой ценой и подписью «Акционная цена»: не применена — оформление как без акции.
 *
 * Проверять надо те поля, по которым показана цена: у варианта — его пара, у товара без
 * выбранного варианта — пара первого варианта из ответа. Нет `current_price` — акция
 * считается применённой, как до появления правила «меньшая из цен».
 */
export function isPromoApplied(source: PromoPricingSource | null | undefined): boolean {
  const promoPrice = source?.promo_price ? parseFloat(source.promo_price) : NaN;
  if (!(promoPrice > 0)) return false;

  const currentPrice = source?.current_price ? parseFloat(source.current_price) : NaN;
  return !(currentPrice > 0) || promoPrice <= currentPrice;
}

/**
 * Получает цену для конкретной роли пользователя
 * @param price - Объект цен товара
 * @param userRole - Роль пользователя
 * @returns Цена для данной роли (fallback на retail)
 */
export function getPriceForRole(price: ProductPrice, userRole: UserRole): number {
  switch (userRole) {
    case 'retail':
      return price.retail;
    case 'wholesale_level1':
      return price.wholesale?.level1 || price.retail;
    case 'wholesale_level2':
      return price.wholesale?.level2 || price.retail;
    case 'wholesale_level3':
      return price.wholesale?.level3 || price.retail;
    case 'wholesale_level4':
      return price.wholesale?.level4 || price.retail;
    case 'trainer':
      return price.trainer || price.retail;
    case 'federation_rep':
      return price.federation || price.retail;
    case 'admin':
      return price.retail;
    case 'vip':
    case 'special_price':
    case 'dealer':
      // В ProductPrice полей этих ролей нет: цену отдаёт API итогом (см. getProductDisplayPrice)
      return price.retail;
    case 'guest':
    default:
      return price.retail;
  }
}

/**
 * Цена товара, которую видит покупатель на странице товара.
 *
 * Один источник для экрана (`ProductInfo`) и разметки JSON-LD (`ProductPageClient`):
 * поисковикам уходит та же сумма, что на экране, в том числе до выбора варианта.
 * Клиент платит меньшую из цен — своей и акционной. Без варианта берётся `current_price`
 * товара (цена первого варианта, посчитанная backend); нет его или клиент — гость:
 * акционная цена, иначе цена по роли из полей товара.
 *
 * @param product - Товар из ответа API
 * @param userRole - Роль пользователя
 * @param variant - Выбранный вариант (null, пока вариант не выбран)
 */
export function getProductDisplayPrice(
  product: Pick<ProductDetail, 'price' | 'current_price' | 'regular_price' | 'promo_price'>,
  userRole: UserRole,
  variant?: Pick<ProductVariant, 'current_price' | 'promo_price'> | null
): number {
  if (variant && variant.current_price) return parseFloat(variant.current_price);

  // Цену роли считает backend: current_price — цена первого варианта по тем же правилам, что в
  // корзине и заказе (роль, откат на розницу, меньшая из цены и акционной). Неверифицированный
  // B2B backend понижает до розницы, и страница показывает её же, а не цену роли. В ProductPrice
  // у тренера и федерации полей нет — ответ их не отдаёт, а у VIP, «Спец цены» и дилера нет и самих
  // полей. Гостю ответ не верим, как плитке: его цена — розница или акция (ветки ниже)
  if (userRole !== 'guest') {
    const currentPrice = parseFloat(product.current_price || '');
    if (currentPrice > 0) return currentPrice;
  }

  // VIP, «Спец цена» и дилер без current_price: цена роли без акции
  if (isApiPricedRole(userRole)) {
    const regularPrice = parseFloat(product.regular_price || '');
    if (regularPrice > 0) return regularPrice;
  }

  // Поля акции — выбранного варианта, без него — товара (они по первому варианту из ответа)
  const pricingSource = variant ?? product;
  const promoPrice = pricingSource.promo_price ? parseFloat(pricingSource.promo_price) : NaN;
  if (promoPrice > 0) return parseFloat(product.current_price || '') || promoPrice;

  return getPriceForRole(product.price || { retail: 0, currency: 'RUB' }, userRole);
}

/**
 * Цена по роли для ответа без `current_price`. Повторяет правило backend: цена уровня,
 * иначе розница, — на младшие опты не откатывается.
 *
 * Не экспортируется: рядом `getPriceForRole` с похожим `switch` по другим полям
 * (`ProductPrice`), а это расчёт карточки каталога по полям `Product` (GH-505).
 */
function getProductPrice(product: Product, userRole: UserRole): number {
  switch (userRole) {
    case 'retail':
      return product.retail_price;
    case 'wholesale_level1':
      return product.opt1_price || product.retail_price;
    case 'wholesale_level2':
      return product.opt2_price || product.retail_price;
    case 'wholesale_level3':
      return product.opt3_price || product.retail_price;
    case 'wholesale_level4':
      return product.opt4_price || product.retail_price;
    case 'trainer':
      return (
        (product as Product & { trainer_price?: number }).trainer_price || product.retail_price
      );
    case 'federation_rep':
      return (
        (product as Product & { federation_price?: number }).federation_price ||
        product.retail_price
      );
    case 'vip':
    case 'special_price':
    case 'dealer':
      // API сырых цен этих ролей не отдаёт: цена роли без акции приходит в regular_price
      return parseFloat(product.regular_price ?? '') || product.retail_price;
    default:
      return product.retail_price;
  }
}

/**
 * Акционная цена из 1С (вид цен «АКЦИЯ …») для клиента любой роли: он платит меньшую из цен —
 * своей и акционной. Зачёркнутая цена клиента показывается, только если она выше акционной:
 * зачёркнутая цена ниже оплачиваемой выглядела бы повышением под видом скидки.
 * Возвращает null, если акции нет или клиент платит свою цену (акция ему не выгодна):
 * такая карточка выглядит как без акции — без стикера, подписей и жирной цены.
 */
export function getProductCardPromoPricing(
  product: Product
): { price: number; regularPrice: number | null } | null {
  if (!isPromoApplied(product)) return null;

  const promoPrice = parseFloat(product.promo_price ?? '');
  const currentPrice = product.current_price ? parseFloat(product.current_price) : NaN;
  const regularPrice = product.regular_price ? parseFloat(product.regular_price) : NaN;
  return {
    price: currentPrice > 0 ? currentPrice : promoPrice,
    regularPrice: regularPrice > promoPrice ? regularPrice : null,
  };
}

/**
 * Цена товара в карточке каталога (`ProductCard`) для роли пользователя.
 *
 * Один расчёт для карточки сетки и товарных подсказок поиска в каталоге (GH-505):
 * цена в подсказке равна цене в карточке.
 *
 * При применённой акции цена берётся из `getProductCardPromoPricing`: там `current_price`
 * читается для любой роли, включая гостя (прежнее поведение карточки).
 *
 * Вне акции цену считает backend: current_price — цена первого варианта по тем же правилам,
 * что в корзине и заказе. Список не отдаёт trainer_price / federation_price, без него их не
 * собрать. Гостю вне акции current_price не верим: секции главной не перезапрашивают товары
 * при выходе, и в ответе осталась бы цена прошлой сессии
 */
export function getProductCardPrice(product: Product, userRole: UserRole): number {
  const promoPricing = getProductCardPromoPricing(product);
  const apiCurrentPrice = userRole === 'guest' ? NaN : parseFloat(product.current_price ?? '');
  return promoPricing
    ? promoPricing.price
    : apiCurrentPrice > 0
      ? apiCurrentPrice
      : getProductPrice(product, userRole);
}

/**
 * Форматирует цену в рублях с валютой
 * @param price - Цена в числовом формате
 * @param currency - Код валюты (по умолчанию RUB)
 * @returns Отформатированная строка цены
 */
export function formatPrice(price: number, currency: string = 'RUB'): string {
  const formatter = new Intl.NumberFormat('ru-RU', {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
  return formatter.format(price);
}

/**
 * Форматирует цену, сохраняя копейки, если они есть
 *
 * Для пары «акционная и зачёркнутая цены»: после округления до рубля 800,49 и 800,40
 * выглядели бы одинаково, хотя проверка «зачёркнутая выше акционной» их различает.
 * Целые суммы остаются без копеек, как у `formatPrice`.
 */
export function formatExactPrice(price: number, currency: string = 'RUB'): string {
  const formatter = new Intl.NumberFormat('ru-RU', {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: Number.isInteger(price) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return formatter.format(price);
}
