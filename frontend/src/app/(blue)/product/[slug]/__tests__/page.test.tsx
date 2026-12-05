/**
 * Unit тесты для Product Detail Page (SSR)
 * Тестирует серверный вызов getUserRole и ролевое ценообразование
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { cookies } from 'next/headers';

// Mock Next.js modules
vi.mock('next/headers', () => ({
  cookies: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: vi.fn(),
}));

vi.mock('@/services/productsService', () => ({
  default: {
    getProductBySlug: vi.fn(),
  },
}));

// Mock components to avoid issues during import
vi.mock('@/components/product/ProductBreadcrumbs', () => ({ default: () => null }));
vi.mock('@/components/product/ProductInfo', () => ({ default: () => null }));
vi.mock('@/components/product/ProductSpecs', () => ({ default: () => null }));
vi.mock('@/components/product/ProductImageGallery', () => ({ default: () => null }));
vi.mock('@/components/product/ProductPageClient', () => ({ default: () => null }));

import { getUserRole } from '@/utils/server-auth';
import productsService from '@/services/productsService';
import { generateMetadata } from '../page';

describe('Product Detail Page - SSR getUserRole', () => {
  // Роль запрашивается по одному кандидату из getServerAuthCandidates, cookie сама не читает
  const SESSION = { Cookie: 'sessionid=test-session-id' };

  beforeEach(() => {
    vi.clearAllMocks();
    // Сброс переменных окружения
    process.env.NEXT_PUBLIC_API_URL = 'http://localhost:8001';
  });

  it('должен вернуть guest без кандидата авторизации и не читать cookie', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy;

    const role = await getUserRole();

    expect(role).toBe('guest');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(cookies).not.toHaveBeenCalled();
  });

  it('должен вернуть guest когда API вернул 401', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
    });

    const role = await getUserRole({ Authorization: 'Bearer revoked' });

    expect(role).toBe('guest');
  });

  it.each(['retail', 'wholesale_level1', 'trainer', 'federation_rep'])(
    'должен вернуть роль %s из профиля',
    async expected => {
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ id: 1, email: 'customer@example.com', role: expected }),
      });

      const role = await getUserRole(SESSION);

      expect(role).toBe(expected);
    }
  );

  it('должен обработать ошибку сети и вернуть guest', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    const role = await getUserRole(SESSION);

    expect(role).toBe('guest');
  });

  it('должен использовать fallback retail для неизвестной роли', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: 5, email: 'unknown@example.com', role: 'unknown_role' }),
    });

    const role = await getUserRole(SESSION);

    expect(role).toBe('retail');
  });

  it.each([
    ['Cookie', { Cookie: 'sessionid=abc123-session-id' }],
    ['Authorization', { Authorization: 'Bearer abc.def.ghi' }],
  ])('должен корректно передать заголовок %s в запросе', async (_name, headers) => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ role: 'retail' }),
    });
    global.fetch = fetchSpy;

    await getUserRole(headers);

    expect(fetchSpy).toHaveBeenCalledWith(
      'http://localhost:8001/api/v1/users/profile/',
      expect.objectContaining({
        headers: expect.objectContaining(headers),
      })
    );
  });

  it('должен использовать переменную окружения NEXT_PUBLIC_API_URL', async () => {
    // INTERNAL_API_URL из vitest.setup приоритетнее — убираем его на время теста
    const internal = process.env.INTERNAL_API_URL;
    delete process.env.INTERNAL_API_URL;
    process.env.NEXT_PUBLIC_API_URL = 'http://public.example';

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ role: 'retail' }),
    });
    global.fetch = fetchSpy;

    try {
      await getUserRole(SESSION);
    } finally {
      process.env.INTERNAL_API_URL = internal;
    }

    expect(fetchSpy).toHaveBeenCalledWith(
      'http://public.example/api/v1/users/profile/',
      expect.anything()
    );
  });
});

describe('Product Detail Page - generateMetadata', () => {
  const baseProduct = {
    id: 1,
    slug: 'mjach-futbolnyj-gibridnyj-no4',
    name: 'Мяч футбольный гибридный №4',
    sku: 'BALL-4',
    brand: 'Без ТМ',
    brand_slug: 'bez-tm',
    description: 'Гибридный мяч для тренировок',
    price: { retail: 1000, currency: 'RUB' },
    stock_quantity: 1,
    images: [],
    category: { id: 1, name: 'Мячи', slug: 'balls', breadcrumbs: [] },
    is_in_stock: true,
    can_be_ordered: true,
  };

  async function metadataFor(overrides: Record<string, unknown>) {
    vi.mocked(productsService.getProductBySlug).mockResolvedValue({
      ...baseProduct,
      ...overrides,
    } as Awaited<ReturnType<typeof productsService.getProductBySlug>>);
    return generateMetadata({ params: Promise.resolve({ slug: baseProduct.slug }) });
  }

  it.each([
    ['Без ТМ', 'bez-tm'],
    ['No Brand', 'no-brand'],
    ['Без бренда', 'bez-brenda'],
    ['', ''],
    ['  ', ''],
    ['-', ''],
  ])('не добавляет в title заглушку бренда «%s»', async (brand, brand_slug) => {
    const metadata = await metadataFor({ brand, brand_slug });
    expect(metadata.title).toBe('Мяч футбольный гибридный №4 | OPTISPORT');
  });

  it('узнаёт заглушку по имени, если slug отличается', async () => {
    const metadata = await metadataFor({ brand: 'Без ТМ', brand_slug: 'bez-tm-2' });
    expect(metadata.title).toBe('Мяч футбольный гибридный №4 | OPTISPORT');
  });

  it('сохраняет настоящий бренд в title', async () => {
    const metadata = await metadataFor({ brand: ' BoyBo ', brand_slug: 'boybo' });
    expect(metadata.title).toBe('Мяч футбольный гибридный №4 - BoyBo | OPTISPORT');
  });

  it('отдаёт description без тегов, не длиннее 160 и без разрыва слова', async () => {
    const description = `Коврик<br>для йоги<br />${'материал NBR '.repeat(20)}`;
    const metadata = await metadataFor({ description });

    // 160-й символ приходится на «м» двенадцатого «материал» — слово отбрасывается целиком
    const expected = `Коврик для йоги ${Array(11).fill('материал NBR').join(' ')}`;
    expect(metadata.description).toBe(expected);
    expect(expected.length).toBeLessThanOrEqual(160);
    expect(metadata.openGraph?.description).toBe(expected);
    expect(metadata.twitter?.description).toBe(expected);
  });
});
