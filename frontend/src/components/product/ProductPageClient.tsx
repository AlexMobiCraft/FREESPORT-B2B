/**
 * ProductPageClient Component (Story 13.5b)
 * Клиентский компонент для интеграции ProductOptions с ProductGallery и ProductSummary
 *
 * @see docs/stories/epic-13/13.5b.productoptions-api-integration.md
 */

'use client';

import { useState, useCallback, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { getProductDisplayPrice, type UserRole } from '@/utils/pricing';
import ProductImageGallery from './ProductImageGallery';
import ProductSummary, {
  findDefaultVariant,
  type ProductDetailWithVariants,
} from './ProductSummary';
import ProductSpecs from './ProductSpecs';
import type { ProductVariant, User } from '@/types/api';
import { absoluteUrl } from '@/utils/seo';
import { isPlaceholderBrand } from '@/utils/brand';
import { collapseWhitespace, htmlToPlainText } from '@/utils/htmlContent';
import productsService from '@/services/productsService';
import apiClient from '@/services/api-client';
import { useAuthStore } from '@/stores/authStore';
import { waitForAuthReady } from '@/services/authReadyGate';
import {
  hasStoredSession,
  readStoredSessionState,
  type StoredSessionState,
} from '@/utils/storedSession';
import { getAccessTokenExpiresAt } from '@/utils/accessToken';
import { describeRequestError } from '@/utils/requestErrorSummary';

/**
 * Потолок ожидания цены роли. Восстановление сессии может идти дольше (до трёх попыток по
 * 30 с), но скелетон столько не висит: после потолка показаны данные серверного рендера,
 * а поздний ответ для того же товара всё равно применяется. Добавить в корзину до ответа
 * нельзя: корзина дождётся той же сессии и сохранит цену роли, а на экране резервная.
 */
export const PRICE_REFETCH_TIMEOUT_MS = 15_000;

/**
 * Товар и роль, полученные клиентским перезапросом для конкретного товара из пропсов,
 * и пользователь, для которого они получены: цена роли действует, пока он в сторе.
 */
interface RefetchedPrice {
  source: ProductDetailWithVariants;
  product: ProductDetailWithVariants;
  role: UserRole;
  userId: User['id'];
}

interface ProductPageClientProps {
  /** Данные товара с вариантами */
  product: ProductDetailWithVariants;
  /** Роль пользователя для отображения цены */
  userRole: UserRole;
  /**
   * Сервер отрисовал страницу анонимно, а у браузера есть cookie `refreshToken`: цена роли
   * придёт клиентским перезапросом после восстановления сессии. До тех пор — скелетон
   * блока цены и JSON-LD без `offers`
   */
  isPricePending?: boolean;
  /**
   * Сервер получил товар по Bearer из cookie `accessToken`: цена на странице — цена этой
   * сессии. Если у браузера она без refresh-токена и кончится раньше, чем придёт новый
   * серверный рендер, корзина закрыта: она ушла бы гостем по рознице, а на экране цена роли
   */
  renderedByAccessToken?: boolean;
}

/** Снимок сохранённой сессии на первом клиентском рендере — до эффектов AuthProvider. */
function readHydrationSession(): StoredSessionState | null {
  return typeof document === 'undefined' ? null : readStoredSessionState();
}

/**
 * ProductPageClient - клиентский компонент страницы товара
 *
 * Управляет состоянием выбранного варианта и синхронизирует
 * ProductGallery с ProductOptions через ProductSummary.
 */
export default function ProductPageClient({
  product: serverProduct,
  userRole: serverRole,
  isPricePending = false,
  renderedByAccessToken = false,
}: ProductPageClientProps) {
  const router = useRouter();
  // Состояние выбранного варианта для синхронизации между компонентами
  const [selectedVariant, setSelectedVariant] = useState<ProductVariant | null>(null);

  // Перезапрос цены роли. Состояния привязаны к объекту товара из пропсов: новый товар
  // (смена slug, router.refresh) сам сбрасывает ожидание и отбрасывает старый ответ.
  // settledFor — скелетон снят (ответ, ошибка или потолок 15 с); noSessionFor — сессии у
  // браузера не было уже к перезапросу. Ошибка запроса цену итоговой не делает: сессия жива,
  // и корзина посчитала бы по ней
  const [refetched, setRefetched] = useState<RefetchedPrice | null>(null);
  const [settledFor, setSettledFor] = useState<ProductDetailWithVariants | null>(null);
  const [noSessionFor, setNoSessionFor] = useState<ProductDetailWithVariants | null>(null);
  // failedFor — перезапрос для этого товара кончился без итоговой цены при живой сессии (ошибка
  // запроса, ответ без профиля, смена пользователя): корзина закрыта, покупателю предложен повтор.
  // retryNonce перезапускает эффект перезапроса; retrySourceRef — товар, для которого он повторён:
  // повтор не возвращает скелетон и не ставит потолок, на экране остаётся резервная цена
  const [failedFor, setFailedFor] = useState<ProductDetailWithVariants | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const retrySourceRef = useRef<ProductDetailWithVariants | null>(null);

  // Восстановление сессии завершилось (AuthProvider отпустил запросы): с этого момента стор
  // говорит, с какой сессией уйдёт запрос корзины. Нужно только странице, чья цена зависит
  // от сессии браузера
  const tracksSession = isPricePending || renderedByAccessToken;
  const [authReady, setAuthReady] = useState(false);
  useEffect(() => {
    if (!tracksSession) return;
    let active = true;
    void waitForAuthReady().then(() => {
      if (active) setAuthReady(true);
    });
    return () => {
      active = false;
    };
  }, [tracksSession]);

  // Сессия в сторе: токен (запрос уйдёт с Bearer) или профиль (по сессии Django). Без неё
  // корзина считает гостю — по той же цене, что анонимный серверный рендер
  const hasSession = useAuthStore(state => state.isAuthenticated || state.user !== null);
  const sessionUserId = useAuthStore(state => state.user?.id ?? null);

  // Снимок берётся при гидрации, до эффектов AuthProvider: тот при выходе удаляет cookie, и
  // по cookie в эффектах уже не отличить «сессии не было» от «сессия только что кончилась»
  const [hydrationSession] = useState(readHydrationSession);
  const accessOnlyAtHydration =
    renderedByAccessToken && hydrationSession !== null && !hydrationSession.hasRefreshToken;

  // Сервер отрисовал цену по Bearer, а cookie `accessToken` к гидрации уже нет или она
  // нечитаема (выход в другой вкладке между рендером и гидрацией). Читаемый токен завершит
  // AuthProvider (по `exp` или 401) и сам вызовет router.refresh(); без токена — здесь, один раз
  const selfRefreshedRef = useRef(false);
  useEffect(() => {
    if (!accessOnlyAtHydration || selfRefreshedRef.current) return;
    if (getAccessTokenExpiresAt(hydrationSession?.accessToken) !== null) return;
    selfRefreshedRef.current = true;
    console.warn(
      `Цена «${serverProduct.slug}» получена сервером по сессии, которой у браузера уже нет: страница перерисовывается`
    );
    router.refresh();
  }, [accessOnlyAtHydration, hydrationSession, router, serverProduct.slug]);

  useEffect(() => {
    if (!isPricePending) return;

    const source = serverProduct;
    // Повтор по кнопке «Повторить» для того же товара: скелетон уже снят, потолок не нужен
    const isRetry = retrySourceRef.current === source;
    // Флаг отмены: ответ для другого товара или после размонтирования не применяется
    let active = true;
    const settle = () => {
      if (active) setSettledFor(source);
    };
    // Итоговой цены нет, а сессия жива: корзина закрыта, предлагается повтор
    const fail = () => {
      if (active) setFailedFor(source);
    };

    // Сессии у браузера уже нет (разлогин в другой вкладке до гидрации): ждать нечего
    if (!hasStoredSession()) {
      console.warn(
        `Цена роли для «${source.slug}» не запрошена: сохранённой сессии нет, показаны данные серверного рендера`
      );
      setSettledFor(source);
      setNoSessionFor(source);
      return () => {
        active = false;
      };
    }

    const timer = isRetry
      ? undefined
      : setTimeout(() => {
          console.warn(
            `Цена роли для «${source.slug}» не получена за ${PRICE_REFETCH_TIMEOUT_MS / 1000} с: показаны данные серверного рендера`
          );
          settle();
        }, PRICE_REFETCH_TIMEOUT_MS);

    /**
     * Повтор при токене без профиля (профиль не загрузился при восстановлении сессии): сначала
     * профиль, иначе ответ о товаре снова пришёл бы без него и считался неудачей. Профиль
     * записывается, только если за время запроса сессия в сторе не сменилась
     */
    const loadMissingProfile = async () => {
      if (!isRetry) return;
      const { accessToken, user } = useAuthStore.getState();
      if (!accessToken || user) return;
      const { data } = await apiClient.get<User>('/users/profile/');
      if (active && useAuthStore.getState().accessToken === accessToken) {
        useAuthStore.getState().setUser(data);
      }
    };

    // Запрос уходит после восстановления сессии и с её токеном. Пользователь на момент запроса
    // запоминается: ответ относится к его сессии
    let requestUser: User | null = null;
    waitForAuthReady()
      .then(() => (active ? loadMissingProfile() : undefined))
      .then(() => {
        // Товар сменился или страница ушла, пока восстанавливалась сессия: запрашивать нечего
        if (!active) return null;
        const state = useAuthStore.getState();
        // Сессия не восстановилась (refresh-токен отвергнут, выход): цена гостя итоговая
        if (!state.isAuthenticated && !state.user) {
          console.warn(
            `Цена роли для «${source.slug}» не запрошена: сессия не восстановлена, показаны данные серверного рендера`
          );
          return null;
        }
        requestUser = state.user;
        return productsService.getProductBySlug(source.slug);
      })
      .then(product => {
        if (!active || !product) return;
        const user = useAuthStore.getState().user;
        // Товар без профиля — неудача: гостю цена роли видна лишь частично (у варианта, но не
        // у товара и не РРЦ), поэтому SSR-данные остаются
        if (!user || !requestUser) {
          console.warn(
            `Цена роли для «${source.slug}» не получена: сессия не восстановлена, показаны данные серверного рендера`
          );
          fail();
          return;
        }
        // Пока шёл запрос, сессия сменилась (выход и вход другим пользователем): ответ чужой
        if (user.id !== requestUser.id) {
          console.warn(
            `Цена роли для «${source.slug}» не применена: сессия сменилась во время запроса, показаны данные серверного рендера`
          );
          fail();
          return;
        }
        setRefetched({ source, product, role: user.role ?? 'guest', userId: user.id });
      })
      .catch(error => {
        if (active) {
          // Сводка, а не сама ошибка Axios: в её config.headers — Bearer покупателя
          console.warn(
            `Цена роли для «${source.slug}» не получена: показаны данные серверного рендера`,
            describeRequestError(error)
          );
          fail();
        }
      })
      .finally(() => {
        clearTimeout(timer);
        settle();
      });

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [serverProduct, isPricePending, retryNonce]);

  /** «Повторить»: перезапрос цены роли того же товара, без возврата скелетона. */
  const handleRetryPrice = useCallback(() => {
    retrySourceRef.current = serverProduct;
    setFailedFor(null);
    setRetryNonce(nonce => nonce + 1);
  }, [serverProduct]);

  // Цена роли действует, пока в сторе тот же пользователь: после выхода без навигации страница
  // возвращается к серверным данным, а не держит чужую для гостя цену в интерфейсе и JSON-LD
  const current =
    refetched?.source === serverProduct && refetched.userId === sessionUserId ? refetched : null;
  const product = current?.product ?? serverProduct;
  const userRole = current?.role ?? serverRole;
  // Восстановление завершилось, а сессии в сторе нет (не восстановилась или кончилась, пока
  // шёл запрос): корзина уйдёт гостем, и цена гостя из серверного рендера итоговая
  const sessionGone = authReady && !hasSession;
  const guestPriceFinal = noSessionFor === serverProduct || sessionGone;
  const pricePending =
    isPricePending && !current && settledFor !== serverProduct && !guestPriceFinal;
  // Показана резервная цена гостя, а сессия жива (потолок прошёл, запрос упал или ответ пришёл
  // без профиля): запрос корзины ушёл бы с этой сессией и сохранил цену роли — не ту, что
  // показана. Добавление ждёт итоговой цены или подтверждённого выхода
  const isFallbackPriceShown = isPricePending && !current && !guestPriceFinal;
  // Цена роли от сервера по Bearer, а сессия браузера без refresh-токена уже кончилась: до
  // нового серверного рендера корзина ушла бы гостем по рознице, а на экране цена роли
  const isServerPriceStale = accessOnlyAtHydration && sessionGone;
  const isCartLocked = isFallbackPriceShown || isServerPriceStale;
  // Замок из-за неудачного перезапроса, а не ожидания: кнопка корзины говорит об ошибке, рядом —
  // «Повторить». Ожидание нового серверного рендера (isServerPriceStale) неудачей не считается
  const priceLoadFailed = failedFor === serverProduct && isCartLocked;

  // Сводка уведомляет о варианте только при инициализации: после перезапроса или нового товара
  // из пропсов состояние указывает на объект из старых вариантов с розничной ценой.
  // Сопоставляем по id с текущими вариантами
  const currentVariant = selectedVariant
    ? (product.variants?.find(v => v.id === selectedVariant.id) ?? null)
    : null;

  /**
   * Обработчик изменения выбранного варианта
   * Вызывается из ProductSummary при изменении опций
   */
  const handleVariantChange = useCallback((variant: ProductVariant | null) => {
    setSelectedVariant(variant);
  }, []);

  /**
   * Обработчик добавления в корзину
   */
  const handleAddToCart = useCallback((variantId?: number) => {
    // TODO: Интеграция с корзиной (Story 12.2)
    console.log('Add to cart:', variantId);
  }, []);

  // Сумма в разметке — та, что видит покупатель в ProductInfo, той же функцией:
  // у товара без опций вариант выбран сразу и уведомления в родителя нет (`findDefaultVariant`,
  // тот же выбор, что у сводки), у товара с опциями до выбора варианта и у товара без
  // вариантов — акционная цена товара или цена по роли
  const offerVariant = currentVariant ?? findDefaultVariant(product.variants ?? []);
  const offerPrice = getProductDisplayPrice(product, userRole, offerVariant);

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-8">
      {/* Left Column: Image Gallery (1/2) */}
      <div className="lg:col-span-1">
        {/* Product Images with Zoom/Lightbox - интегрировано с selectedVariant */}
        <ProductImageGallery
          images={product.images}
          productName={product.name}
          selectedVariant={currentVariant}
        />

        {/* Product Specifications */}
        <div className="mt-8">
          <ProductSpecs specifications={product.specifications} />
        </div>
      </div>

      {/* Right Column: Product Summary (1/3) - Sticky */}
      <div className="lg:col-span-1">
        <div className="lg:sticky lg:top-24">
          <div className="bg-white rounded-lg border border-neutral-200 p-6">
            <ProductSummary
              product={product}
              userRole={userRole}
              onAddToCart={handleAddToCart}
              onVariantChange={handleVariantChange}
              isPricePending={pricePending}
              isCartLocked={isCartLocked}
              priceLoadFailed={priceLoadFailed}
              onRetryPrice={handleRetryPrice}
              reservePriceLayout={isPricePending}
            />
          </div>

          {/* Schema.org Product Structured Data.
              Название и описание приходят из 1С: литеральный `</script>` в них
              закрыл бы тег и вынес остаток JSON в документ как HTML. Поэтому каждый
              `<` заменяется на `\\u003c` — для JSON это та же строка (как в SiteJsonLd). */}
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{
              __html: JSON.stringify({
                '@context': 'https://schema.org',
                '@type': 'Product',
                name: product.name,
                image: product.images.map(img => img.image),
                // Пустая строка → undefined: JSON.stringify выбросит ключ
                description: collapseWhitespace(htmlToPlainText(product.description)) || undefined,
                // Служебный код варианта не подставляется: без артикула ключа нет
                sku: product.article || undefined,
                // Заглушка импорта («Без ТМ») — не торговая марка, brand не выводим
                brand: isPlaceholderBrand(product.brand, product.brand_slug)
                  ? undefined
                  : {
                      '@type': 'Brand',
                      name: product.brand.trim(),
                    },
                // Пока цена роли грузится, суммы нет: розница в разметке разошлась бы с экраном.
                // Ботам (без refresh-токена) ожидания нет, разметка прежняя
                offers: pricePending
                  ? undefined
                  : {
                      '@type': 'Offer',
                      url: absoluteUrl(`/product/${product.slug}`),
                      priceCurrency: product.price?.currency || 'RUB',
                      price: offerPrice,
                      availability: currentVariant
                        ? currentVariant.is_in_stock
                          ? 'https://schema.org/InStock'
                          : 'https://schema.org/OutOfStock'
                        : product.is_in_stock
                          ? 'https://schema.org/InStock'
                          : product.can_be_ordered
                            ? 'https://schema.org/PreOrder'
                            : 'https://schema.org/OutOfStock',
                    },
                aggregateRating: product.rating
                  ? {
                      '@type': 'AggregateRating',
                      ratingValue: product.rating,
                      reviewCount: product.reviews_count || 0,
                    }
                  : undefined,
              }).replaceAll('<', '\\u003c'),
            }}
          />
        </div>
      </div>
    </div>
  );
}
