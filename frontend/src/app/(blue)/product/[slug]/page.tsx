/**
 * Product Detail Page (Story 12.1, 13.5b)
 * SSR страница детального просмотра товара
 * Интегрирует ProductOptions с ProductGallery и ProductSummary
 *
 * @see docs/stories/epic-13/13.5b.productoptions-api-integration.md
 */

import { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isAxiosError } from 'axios';
import productsService from '@/services/productsService';
import ProductBreadcrumbs from '@/components/product/ProductBreadcrumbs';
import ProductPageClient from '@/components/product/ProductPageClient';
import type { UserRole } from '@/utils/pricing';
import type { ProductDetail } from '@/types/api';

interface ProductPageProps {
  params: Promise<{
    slug: string;
  }>;
}

import {
  describeServerRequestError,
  getServerAuthCandidates,
  getUserRole,
  type ServerAuthHeaders,
} from '@/utils/server-auth';
import { DEFAULT_OG_IMAGE, buildMetadata } from '@/utils/seo';
import { isPlaceholderBrand } from '@/utils/brand';
import { htmlToPlainText, toMetaDescription } from '@/utils/htmlContent';

/**
 * Генерирует метаданные для SEO
 */
export async function generateMetadata({ params }: ProductPageProps): Promise<Metadata> {
  try {
    const { slug } = await params;
    const product = await productsService.getProductBySlug(slug);

    const primaryImage = product.images.find(img => img.is_primary) || product.images[0];
    // Описание из 1С бывает с <br> и переводами строк — в meta только простой текст
    const description = toMetaDescription(htmlToPlainText(product.description));
    // Заглушку импорта («Без ТМ») в title не выводим: это не торговая марка
    const brandSuffix = isPlaceholderBrand(product.brand, product.brand_slug)
      ? ''
      : ` - ${product.brand.trim()}`;

    return buildMetadata({
      title: `${product.name}${brandSuffix} | OPTISPORT`,
      description,
      ogTitle: product.name,
      ogDescription: description,
      path: `/product/${product.slug}`,
      image: primaryImage
        ? { url: primaryImage.image, alt: primaryImage.alt_text || product.name }
        : DEFAULT_OG_IMAGE,
    });
  } catch {
    return {
      title: 'Товар не найден | OPTISPORT',
      description: 'Запрошенный товар не найден',
      robots: { index: false, follow: true },
    };
  }
}

/** Ответ backend 401: кандидат авторизации отвергнут (просроченный или отозванный токен). */
function isUnauthorized(error: unknown): boolean {
  return isAxiosError(error) && error.response?.status === 401;
}

/**
 * Товар и роль по цепочке кандидатов авторизации (Bearer → sessionid), в конце — аноним.
 * Для каждого кандидата товар и профиль запрашиваются параллельно с одним заголовком;
 * 401 товара переводит к следующему кандидату. Любая другая ошибка уходит вызывающему.
 * `byAccessToken` — товар получен по Bearer: цена на странице держится на accessToken.
 */
async function loadProductWithRole(
  slug: string,
  candidates: ServerAuthHeaders[]
): Promise<{ product: ProductDetail; userRole: UserRole; byAccessToken: boolean }> {
  for (const headers of candidates) {
    try {
      const [product, userRole] = await Promise.all([
        productsService.getProductBySlug(slug, headers),
        getUserRole(headers),
      ]);
      return { product, userRole, byAccessToken: 'Authorization' in headers };
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
    }
  }

  return {
    product: await productsService.getProductBySlug(slug),
    userRole: 'guest',
    byAccessToken: false,
  };
}

/**
 * Product Detail Page Component
 */
export default async function ProductPage({ params }: ProductPageProps) {
  const { slug } = await params;
  let product: ProductDetail;
  let userRole: UserRole;
  let hasRefreshCookie: boolean;
  let renderedByAccessToken: boolean;

  try {
    const auth = await getServerAuthCandidates();
    hasRefreshCookie = auth.hasRefreshCookie;
    ({
      product,
      userRole,
      byAccessToken: renderedByAccessToken,
    } = await loadProductWithRole(slug, auth.candidates));
  } catch (error) {
    // 404 и сбои backend. 401 сюда не доходит: его съедает перебор кандидатов.
    // В лог — только сводка: в самой ошибке Axios заголовки запроса с Bearer или sessionid
    console.error('Error loading product:', describeServerRequestError(error));
    notFound();
  }

  // Сервер остался анонимным, а у браузера есть refresh-токен: клиент восстановит сессию и
  // перезапросит цену роли. До этого вместо блока цены — скелетон, уже в SSR-HTML: розница
  // не видна ни в разметке, ни на экране после гидрации, а в JSON-LD нет `offers`. В данных
  // гидрации розница остаётся — резервной ценой, если восстановление не удастся
  const isPricePending = userRole === 'guest' && hasRefreshCookie;

  return (
    <div className="container mx-auto px-4 py-8">
      {/* Breadcrumbs */}
      <ProductBreadcrumbs
        breadcrumbs={product.category?.breadcrumbs || []}
        productName={product.name}
      />

      {/* Main Content - Client Component для интеграции с вариантами.
          renderedByAccessToken: цена получена по Bearer — если сессия по нему кончится раньше,
          чем придёт новый серверный рендер, клиент закроет корзину (см. ProductPageClient) */}
      <ProductPageClient
        product={product}
        userRole={userRole}
        isPricePending={isPricePending}
        renderedByAccessToken={renderedByAccessToken}
      />
    </div>
  );
}
