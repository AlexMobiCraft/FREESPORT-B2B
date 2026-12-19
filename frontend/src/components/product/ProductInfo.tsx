/**
 * ProductInfo Component (Story 12.1)
 * Основная информация о товаре: название, SKU, бренд, описание, рейтинг
 */

import React from 'react';
import { TextSeparator } from '@/components/common/TextSeparator';
import { Badge } from '@/components/ui/Badge/Badge';
import { Skeleton } from '@/components/ui/Skeleton';
import type { ProductDetail } from '@/types/api';
import {
  formatExactPrice,
  formatPrice,
  getProductDisplayPrice,
  isB2BRole,
  isPromoApplied,
  type UserRole,
} from '@/utils/pricing';
import type { ProductVariant } from '@/types/api';

interface ProductInfoProps {
  product: ProductDetail;
  userRole?: UserRole;
  selectedVariant?: ProductVariant | null;
  /**
   * Цена роли ещё загружается (SSR анонимный, у браузера есть refresh-токен): вместо всего
   * блока цены — сумма, «Акция», зачёркнутая цена, РРЦ — скелетон, чтобы не мелькнула розница
   */
  isPricePending?: boolean;
  /**
   * Страница открылась в ожидании цены роли. Блок цены и после её появления держит высоту
   * скелетона (цена роли бывает без акции и РРЦ — блок сжался бы) и остаётся live-регионом,
   * чтобы скринридер объявил появившуюся цену; строка бейджа «Акция» над заголовком тоже
   * занята всегда. Без ожидания (гость, бот) разметка прежняя
   */
  reservePriceLayout?: boolean;
}

/**
 * Скелетон блока цены. Резервирует высоту настоящего блока в самом высоком виде, 96 px: сумма
 * (`text-4xl`, 40 px), строка акции — зачёркнутая цена, которая на узком экране переносится
 * под сумму без отступа (`text-xl`, 28 px), и строка РРЦ (`mt-2` + `text-sm`, 28 px).
 * Ту же высоту держит настоящий блок, см. PRICE_BLOCK_RESERVE.
 */
function PriceSkeleton() {
  return (
    <div data-testid="price-skeleton">
      <span className="sr-only">Загружаем цену для вашего аккаунта</span>
      <Skeleton className="h-10 w-40" />
      <Skeleton className="h-7 w-28" />
      <Skeleton className="mt-2 h-5 w-32" />
    </div>
  );
}

/** Высота блока цены со скелетоном: 96 px содержимого и `py-4` (`min-h` считает и отступы). */
const PRICE_BLOCK_RESERVE = 'min-h-32';

/**
 * Место бейджа «Акция» той же формы, что и Badge: строчный блок с текстом той же высоты строки
 * и тот же невидимый разделитель после него. Высота строки, в которой стоит бейдж, зависит от
 * базовой линии, поэтому блочная заглушка фиксированной высоты её не повторила бы.
 */
function PromoBadgeSlot() {
  return (
    <>
      <span className="inline-flex w-14 px-2 py-0.5 rounded-full text-[11px] leading-[14px] animate-pulse bg-neutral-200">
        {'\u00a0'}
      </span>
      <TextSeparator />
    </>
  );
}

export default function ProductInfo({
  product,
  userRole = 'guest',
  selectedVariant,
  isPricePending = false,
  reservePriceLayout = false,
}: ProductInfoProps) {
  // Защита от undefined для product.price
  const defaultPrice = { retail: 0, currency: 'RUB' };
  const price = product.price || defaultPrice;

  // Акция из 1С по выбранному варианту, без него — по полям первого варианта из ответа о товаре.
  // Клиент платит меньшую из цен — своей и акционной: если он платит свою, акция не применена
  // и страница выглядит как без акции (без стикера, подписей и зачёркнутой цены)
  const pricingSource = selectedVariant ?? product;
  const hasPromo = isPromoApplied(pricingSource);
  const promoPrice = hasPromo ? parseFloat(pricingSource.promo_price ?? '') : NaN;
  const regularPrice = pricingSource.regular_price ? parseFloat(pricingSource.regular_price) : NaN;
  // Зачёркнутая цена ниже оплачиваемой выглядела бы повышением под видом скидки
  const strikedRegularPrice = hasPromo && regularPrice > promoPrice ? regularPrice : null;

  // Страница открылась в ожидании цены роли: строка бейджа «Акция» над заголовком занята
  // всегда, пока ждём и после. Акция цены роли до ответа неизвестна: она бывает и у товара,
  // где гостю акции нет, и пропадает там, где гостю она есть. Без резерва бейдж с разделителем
  // при появлении сдвинул бы заголовок вниз, а при исчезновении — карточку вверх.
  // Пока ждём и гостю акция есть — видимая заглушка, иначе место пустое
  const keepPromoSlot = reservePriceLayout && !hasPromo;

  // Цена варианта, если он выбран, иначе акционная или по роли; ту же сумму называет JSON-LD
  const displayedPrice = getProductDisplayPrice(product, userRole, selectedVariant);

  // Определяем статус наличия
  const getStockStatus = () => {
    if (product.stock_quantity > 0) {
      return {
        label: 'В наличии',
        variant: 'delivered' as const,
        className: 'bg-green-50 text-green-700 border border-green-200',
      };
    } else if (product.can_be_ordered) {
      return {
        label: 'Под заказ',
        variant: 'transit' as const,
        className: 'bg-yellow-50 text-yellow-700 border border-yellow-200',
      };
    } else {
      return {
        label: 'Нет в наличии',
        variant: 'cancelled' as const,
        className: 'bg-red-50 text-red-700 border border-red-200',
      };
    }
  };

  const stockStatus = getStockStatus();

  // РРЦ (розничную цену из 1С) видят только B2B-роли: администратор и менеджер — нет,
  // хотя API отдаёт им поле. Строка видна и тогда, когда цена роли равна РРЦ
  const canSeeRrp = isB2BRole(userRole);

  // Рендеринг рейтинга звездами
  const renderRating = () => {
    if (!product.rating) return null;

    const fullStars = Math.floor(product.rating);
    const hasHalfStar = product.rating % 1 >= 0.5;
    const emptyStars = 5 - fullStars - (hasHalfStar ? 1 : 0);

    return (
      <div className="flex items-center gap-2">
        <div className="flex items-center gap-0.5" aria-label={`Рейтинг ${product.rating} из 5`}>
          {/* Полные звезды */}
          {[...Array(fullStars)].map((_, i) => (
            <svg
              key={`full-${i}`}
              className="w-5 h-5 text-yellow-400 fill-current"
              viewBox="0 0 20 20"
              aria-hidden="true"
            >
              <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
            </svg>
          ))}
          {/* Полузвезда */}
          {hasHalfStar && (
            <svg className="w-5 h-5 text-yellow-400" viewBox="0 0 20 20" aria-hidden="true">
              <defs>
                <linearGradient id="half-star">
                  <stop offset="50%" stopColor="currentColor" stopOpacity="1" />
                  <stop offset="50%" stopColor="currentColor" stopOpacity="0.2" />
                </linearGradient>
              </defs>
              <path
                fill="url(#half-star)"
                d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z"
              />
            </svg>
          )}
          {/* Пустые звезды */}
          {[...Array(emptyStars)].map((_, i) => (
            <svg
              key={`empty-${i}`}
              className="w-5 h-5 text-gray-300 fill-current"
              viewBox="0 0 20 20"
              aria-hidden="true"
            >
              <path d="M9.049 2.927c.3-.921 1.603-.921 1.902 0l1.07 3.292a1 1 0 00.95.69h3.462c.969 0 1.371 1.24.588 1.81l-2.8 2.034a1 1 0 00-.364 1.118l1.07 3.292c.3.921-.755 1.688-1.54 1.118l-2.8-2.034a1 1 0 00-1.175 0l-2.8 2.034c-.784.57-1.838-.197-1.539-1.118l1.07-3.292a1 1 0 00-.364-1.118L2.98 8.72c-.783-.57-.38-1.81.588-1.81h3.461a1 1 0 00.951-.69l1.07-3.292z" />
            </svg>
          ))}
        </div>
        {product.reviews_count !== undefined && product.reviews_count > 0 && (
          <span className="text-sm text-neutral-600">
            ({product.reviews_count} {product.reviews_count === 1 ? 'отзыв' : 'отзывов'})
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Пока цена роли грузится, акция неизвестна: на месте бейджа — заглушка той же формы,
          чтобы заголовок не сдвинулся */}
      {hasPromo && isPricePending && (
        <div aria-hidden="true" data-testid="promo-badge-skeleton">
          <PromoBadgeSlot />
        </div>
      )}
      {keepPromoSlot && (
        <div aria-hidden="true" className="invisible" data-testid="promo-badge-placeholder">
          <PromoBadgeSlot />
        </div>
      )}
      {hasPromo && !isPricePending && (
        <div>
          <Badge variant="promo">Акция</Badge>
          <TextSeparator />
        </div>
      )}
      {/* Название товара */}
      <h1 className="text-3xl font-bold text-neutral-900 leading-tight">{product.name}</h1>

      {/* Бренд */}
      <div className="flex items-center gap-4 text-base text-neutral-600">
        {product.brand && (
          <span>
            Бренд: <span className="font-medium">{product.brand}</span>
          </span>
        )}
      </div>

      {/* Рейтинг */}
      {renderRating()}

      {/* Цена */}
      {/* Ожидание цены: aria-busy, пока грузится; live-регион и резерв высоты — и после, чтобы
          появление цены было объявлено и не сдвинуло вёрстку. Без ожидания разметка блока
          цены прежняя (AC3) */}
      <div
        className={reservePriceLayout ? `py-4 ${PRICE_BLOCK_RESERVE}` : 'py-4'}
        aria-busy={isPricePending || undefined}
        aria-live={reservePriceLayout ? 'polite' : undefined}
      >
        {isPricePending ? (
          <PriceSkeleton />
        ) : (
          <>
            <div className="flex flex-wrap items-baseline gap-x-3">
              {/* Зачёркивание и жирность — только CSS: скринридеру назначение сумм говорят подписи */}
              <div
                className="text-4xl font-bold text-neutral-900"
                data-testid={hasPromo ? 'promo-price' : undefined}
              >
                {hasPromo && <span className="sr-only">Акционная цена: </span>}
                {hasPromo
                  ? formatExactPrice(displayedPrice, price.currency)
                  : formatPrice(displayedPrice, price.currency)}
              </div>
              {strikedRegularPrice !== null && (
                <div className="text-xl text-neutral-500 line-through" data-testid="regular-price">
                  <span className="sr-only">Цена без акции: </span>
                  {formatExactPrice(strikedRegularPrice, price.currency)}
                </div>
              )}
            </div>
            {canSeeRrp && selectedVariant && parseFloat(selectedVariant.rrp || '0') > 0 && (
              <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                {parseFloat(selectedVariant.rrp || '0') > 0 && (
                  <span className="text-neutral-500">
                    РРЦ:{' '}
                    <span className="font-semibold text-neutral-800">
                      {formatPrice(parseFloat(selectedVariant.rrp!), price.currency)}
                    </span>
                  </span>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* Статус наличия */}
      <div className="inline-block">
        <span className={`px-3 py-1.5 rounded-md text-sm font-medium ${stockStatus.className}`}>
          {stockStatus.label}
        </span>
      </div>
    </div>
  );
}
