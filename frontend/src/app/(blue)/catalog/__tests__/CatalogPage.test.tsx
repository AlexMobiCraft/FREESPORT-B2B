/**
 * Unit-тесты для интеграции поиска в CatalogPage (Story 18.4)
 */

import { Profiler } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest';
import { render, screen, waitFor, act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import CatalogPage from '../CatalogPageClient';
import { requestCatalogSearchFocus } from '@/utils/catalogSearchFocus';
import { buildInitialProductFilters, productFiltersKey } from '../catalogQuery';

// Mock данные для тестов
const mockProducts = [
  {
    id: 1,
    name: 'Nike Air Max 90',
    slug: 'nike-air-max-90',
    retail_price: 12990,
    main_image: '/images/nike-air-max.jpg',
    is_in_stock: true,
    stock_quantity: 10,
    can_be_ordered: true,
    brand: { id: 1, name: 'Nike', slug: 'nike', is_featured: false },
    category: { id: 1, name: 'Обувь', slug: 'shoes' },
    is_hit: false,
    is_new: false,
    is_sale: false,
    is_promo: false,
    is_premium: false,
    discount_percent: null,
  },
  {
    id: 2,
    name: 'Nike Dunk Low',
    slug: 'nike-dunk-low',
    retail_price: 9990,
    main_image: '/images/nike-dunk.jpg',
    is_in_stock: true,
    stock_quantity: 5,
    can_be_ordered: true,
    brand: { id: 1, name: 'Nike', slug: 'nike', is_featured: false },
    category: { id: 1, name: 'Обувь', slug: 'shoes' },
    is_hit: false,
    is_new: false,
    is_sale: false,
    is_promo: false,
    is_premium: false,
    discount_percent: null,
  },
];

const mockApiResponse = {
  count: 2,
  next: null,
  previous: null,
  results: mockProducts,
};

const mockCategories = [
  {
    id: 1,
    name: 'Спорт',
    slug: 'sport',
    children: [],
  },
];

const mockBrands = [
  { id: 1, name: 'Nike', slug: 'nike' },
  { id: 2, name: 'Adidas', slug: 'adidas' },
];

// Mock для productsService
vi.mock('@/services/productsService', () => ({
  default: {
    getAll: vi.fn(() => Promise.resolve(mockApiResponse)),
    getProductBySlug: vi.fn(() =>
      Promise.resolve({
        ...mockProducts[0],
        variants: [
          {
            id: 1,
            sku: 'NIKE-001',
            is_in_stock: true,
            stock_quantity: 10,
            current_price: '12990',
          },
        ],
      })
    ),
  },
}));

// Mock для categoriesService
vi.mock('@/services/categoriesService', () => ({
  default: {
    getTree: vi.fn(() => Promise.resolve(mockCategories)),
    getVisibleCategories: vi.fn(() => Promise.resolve([1])),
  },
}));

// Mock для brandsService
vi.mock('@/services/brandsService', () => ({
  default: {
    getAll: vi.fn(() => Promise.resolve(mockBrands)),
    getVisibleBrands: vi.fn(() => Promise.resolve([1, 2])),
  },
}));

// Направления экипировки (GH-461): по умолчанию справочник пуст
vi.mock('@/services/directionsService', () => ({
  default: {
    getAll: vi.fn(() => Promise.resolve([])),
    getVisibleDirections: vi.fn(() => Promise.resolve([])),
  },
}));

// Mock для cartStore
vi.mock('@/stores/cartStore', () => ({
  useCartStore: vi.fn(() => ({
    addItem: vi.fn(() => Promise.resolve({ success: true })),
  })),
}));

// Mock для Toast
vi.mock('@/components/ui/Toast', () => ({
  useToast: vi.fn(() => ({
    success: vi.fn(),
    error: vi.fn(),
  })),
}));

// Mock для next/navigation.
let mockSearchParams = new URLSearchParams();

/** Хронологический журнал навигаций: push и replace в одном порядке вызова */
type Navigation = { type: 'push' | 'replace'; url: string };
const navigationLog: Navigation[] = [];

const queryOf = (url: string) => {
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? '' : url.slice(queryIndex + 1);
};

// Реальный App Router обновляет useSearchParams асинхронно: router.push — это
// transition, и до его commit хук отдаёт прежний снимок. Синхронный мок это
// окно прячет, поэтому блоки, которым оно нужно, включают отложенный режим.
let deferNavigation = false;
const deferredNavigations: string[] = [];

const setDeferNavigation = (value: boolean) => {
  deferNavigation = value;
  deferredNavigations.length = 0;
};

/** Досылает отложенные навигации в useSearchParams — как commit transition */
const flushDeferredNavigation = () => {
  const url = deferredNavigations.at(-1);
  deferredNavigations.length = 0;
  if (url !== undefined) {
    mockSearchParams = new URLSearchParams(queryOf(url));
  }
};

/**
 * Коммитит в useSearchParams одну отложенную навигацию по индексу — промежуточный
 * снимок, когда роутер ещё не догнал более поздние push. Записи не удаляются
 */
const commitDeferredNavigationAt = (index: number) => {
  const url = deferredNavigations[index];
  if (url === undefined) {
    throw new Error(`Нет отложенной навигации с индексом ${index}`);
  }
  mockSearchParams = new URLSearchParams(queryOf(url));
};

const applyNavigation = (type: Navigation['type']) => (url: string) => {
  if (deferNavigation) {
    deferredNavigations.push(url);
  } else {
    mockSearchParams = new URLSearchParams(queryOf(url));
  }
  navigationLog.push({ type, url });
};

const resetSearchParams = (query = '') => {
  mockSearchParams = new URLSearchParams(query);
  navigationLog.length = 0;
  setDeferNavigation(false);
};

// По умолчанию роутер-мок — пустышка: навигация без последствий, как было
// до появления пагинации в URL. Блоки, которым нужна честная навигация,
// включают её через enableRouterNavigation() и возвращают исходные
// реализации через restoreRouterMocks() в afterAll.
const mockPush = vi.fn();
const mockReplace = vi.fn();

const enableRouterNavigation = () => {
  mockPush.mockImplementation(applyNavigation('push'));
  mockReplace.mockImplementation(applyNavigation('replace'));
};

const restoreRouterMocks = () => {
  mockPush.mockReset();
  mockReplace.mockReset();
};

vi.mock('next/navigation', () => ({
  useRouter: vi.fn(() => ({
    push: mockPush,
    replace: mockReplace,
  })),
  useSearchParams: vi.fn(() => mockSearchParams),
  usePathname: vi.fn(() => '/catalog'),
}));

describe('CatalogPage - Search Integration (Story 18.4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    resetSearchParams();
    mockPush.mockClear();

    // Mock matchMedia for responsive filter state
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(query => ({
        matches: query === '(min-width: 1024px)', // Simulate desktop
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  it('AC 1: должен отображать SearchField на странице каталога', async () => {
    render(<CatalogPage />);

    await waitFor(() => {
      const searchField = screen.getByPlaceholderText('Поиск в каталоге...');
      expect(searchField).toBeInTheDocument();
    });
  });

  it('AC 3: должен обновлять URL с параметром search при вводе запроса', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Поиск в каталоге...')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Поиск в каталоге...');

    // Вводим поисковый запрос
    await user.type(searchInput, 'nike');

    // Ждем debounce (300ms)
    await waitFor(
      () => {
        expect(mockPush).toHaveBeenCalledWith(
          expect.stringContaining('search=nike'),
          expect.anything()
        );
      },
      { timeout: 500 }
    );
  });

  it('AC 2, AC 4: должен передавать параметр search в API вместе с существующими фильтрами', async () => {
    const user = userEvent.setup();
    const productsService = await import('@/services/productsService');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Поиск в каталоге...')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Поиск в каталоге...');

    // Вводим поисковый запрос
    await user.type(searchInput, 'nike');

    // Ждем debounce и вызов API
    await waitFor(
      () => {
        expect(productsService.default.getAll).toHaveBeenCalledWith(
          expect.objectContaining({
            search: 'nike',
          })
        );
      },
      { timeout: 500 }
    );
  });

  it('AC 3: должен удалять параметр search из URL при пустом запросе', async () => {
    const user = userEvent.setup();

    // Запрос уже в URL: поле показывает применённый поиск (GH-506), вводить его не нужно
    resetSearchParams('search=test');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Поиск в каталоге...')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Поиск в каталоге...');
    expect(searchInput).toHaveValue('test');

    // Ждем появления кнопки очистки
    await waitFor(() => {
      expect(screen.getByLabelText('Очистить поиск')).toBeInTheDocument();
    });

    // Очищаем поле через кнопку очистки
    const clearButton = screen.getByLabelText('Очистить поиск');
    await user.click(clearButton);

    // Проверяем, что URL обновлен без параметра search
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/catalog', expect.anything());
    });
  });

  it('AC 5: должен сбрасывать поисковый запрос при нажатии кнопки "Сбросить"', async () => {
    const user = userEvent.setup();

    // Запрос уже в URL — иначе сбрасывать в адресной строке нечего
    resetSearchParams('search=nike');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Поиск в каталоге...')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Поиск в каталоге...');

    // Поле уже показывает применённый поиск из URL (GH-506)
    expect(searchInput).toHaveValue('nike');

    // Нажимаем кнопку "Сбросить"
    const resetButton = screen.getByText('Сбросить');
    await user.click(resetButton);

    // Проверяем, что поисковый запрос сброшен — и в URL, и в поле
    await waitFor(() => {
      expect(mockPush).toHaveBeenCalledWith('/catalog', expect.anything());
    });
    expect(searchInput).toHaveValue('');
  });

  it('AC 2: должен показывать индикатор результатов при активном поиске', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Поиск в каталоге...')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Поиск в каталоге...');

    // Вводим поисковый запрос
    await user.type(searchInput, 'nike');

    // Проверяем, что индикатор результатов отображается
    await waitFor(
      () => {
        const indicator = screen.getByText(/Найдено.*товар.*по запросу «nike»/i);
        expect(indicator).toBeInTheDocument();
        expect(indicator).toHaveAttribute('aria-live', 'polite');
        expect(indicator).toHaveAttribute('role', 'status');
      },
      { timeout: 500 }
    );
  });

  it('должен читать параметр search из URL при загрузке страницы', async () => {
    // Устанавливаем параметр search в URL
    resetSearchParams('search=adidas');

    const productsService = await import('@/services/productsService');

    render(<CatalogPage />);

    // Проверяем, что API вызван с параметром search из URL
    await waitFor(() => {
      expect(productsService.default.getAll).toHaveBeenCalledWith(
        expect.objectContaining({
          search: 'adidas',
        })
      );
    });
  });

  it('не должен отправлять параметр search если длина меньше minLength (2 символа)', async () => {
    const user = userEvent.setup();
    const productsService = await import('@/services/productsService');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByPlaceholderText('Поиск в каталоге...')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('Поиск в каталоге...');

    // Очищаем предыдущие вызовы
    vi.clearAllMocks();

    // Вводим 1 символ
    await user.type(searchInput, 'n');

    // Ждем debounce, обернув в act чтобы поймать обновление состояния
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
    });

    // Проверяем, что API не был вызван с параметром search
    const calls = (productsService.default.getAll as Mock).mock.calls;
    const callsWithSearch = calls.filter((call: Array<Record<string, unknown>>) => call[0]?.search);
    expect(callsWithSearch).toHaveLength(0);
  });

  it('AC 4: должен отображать состояния загрузки (Skeleton) при ожидании категорий', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const categoriesService = await import('@/services/categoriesService');
    // Мокаем API с задержкой
    (categoriesService.default.getTree as Mock).mockImplementationOnce(
      () => new Promise(resolve => setTimeout(() => resolve(mockCategories), 100))
    );

    render(<CatalogPage />);

    // Проверяем наличие Skeleton
    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading.querySelector('.animate-pulse')).toBeInTheDocument();

    // Разрешаем таймер
    act(() => {
      vi.runAllTimers();
    });

    // Ждем разрешения категории
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Каталог' })).toBeInTheDocument();
    });

    vi.useRealTimers();
  });

  it('AC 3: должен содержать корректную семантику: <search role="search"> и правильный порядок DOM для H1', async () => {
    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByRole('search')).toBeInTheDocument();
    });

    const searchRegion = screen.getByRole('search');
    expect(searchRegion.tagName.toLowerCase()).toBe('search');

    const heading = screen.getByRole('heading', { level: 1 });
    expect(heading).toHaveClass('text-neutral-900');

    const parent = heading.parentElement;
    if (parent) {
      const children = Array.from(parent.children);
      const headingIndex = children.indexOf(heading);
      const searchIndex = children.indexOf(searchRegion);
      expect(headingIndex).toBeLessThan(searchIndex);
    }
  });

  it('F4: на мобилке «Категории» раскрыты, «Торговая марка» свёрнута', async () => {
    // Переопределяем matchMedia для мобильного устройства
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(query => ({
        matches: false, // Мобильное устройство — ни один media query не совпадает
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    render(<CatalogPage />);

    await waitFor(() => {
      const categoryButton = screen.getByRole('button', { name: /Категории/i });
      expect(categoryButton).toHaveAttribute('aria-expanded', 'true');

      const brandButton = screen.getByRole('button', { name: /Торговая марка/i });
      expect(brandButton).toHaveAttribute('aria-expanded', 'false');
    });
  });
});

// ---------------------------------------------------------------------------
// Тесты сортировки и скрытия пустых категорий (bugfix: Без категории)
// ---------------------------------------------------------------------------
import categoriesService from '@/services/categoriesService';
import brandsService from '@/services/brandsService';

const mockMatchMedia = () => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(min-width: 1024px)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
};

describe('CatalogPage — сортировка и скрытие пустых категорий', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMatchMedia();
    resetSearchParams();
    // Сбрасываем getVisibleCategories к дефолтному значению
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
  });

  it('не показывает категорию Без категории если она скрыта (in_stock_count=0)', async () => {
    (categoriesService.getTree as Mock).mockResolvedValue([
      { id: 1, name: 'Обувь', slug: 'shoes', in_stock_count: 5, products_count: 5, children: [] },
      {
        id: 2,
        name: 'Без категории',
        slug: 'uncategorized',
        in_stock_count: 0,
        products_count: 3,
        children: [],
      },
    ]);
    // visible-categories не возвращает uncategorized (нет in_stock товаров)
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.queryByText('Без категории')).not.toBeInTheDocument();
      expect(screen.getByText('Обувь')).toBeInTheDocument();
    });
  });

  it('показывает "Нет категорий" если все категории скрыты', async () => {
    (categoriesService.getTree as Mock).mockResolvedValue([
      { id: 1, name: 'Обувь', slug: 'shoes', in_stock_count: 3, products_count: 3, children: [] },
    ]);
    // visible-categories вернул пустой список
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([]);

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByText('Нет категорий')).toBeInTheDocument();
    });
  });

  it('показывает весь список если getVisibleCategories вернул ошибку (graceful degradation)', async () => {
    (categoriesService.getTree as Mock).mockResolvedValue([
      { id: 1, name: 'Обувь', slug: 'shoes', in_stock_count: 3, products_count: 3, children: [] },
      {
        id: 2,
        name: 'Без категории',
        slug: 'uncategorized',
        in_stock_count: 0,
        products_count: 1,
        children: [],
      },
    ]);
    (categoriesService.getVisibleCategories as Mock).mockRejectedValue(new Error('500'));

    render(<CatalogPage />);

    await waitFor(() => {
      // При ошибке fallback = показывать всё дерево
      expect(screen.getByText('Обувь')).toBeInTheDocument();
      expect(screen.getByText('Без категории')).toBeInTheDocument();
    });
  });

  it('сохраняет родительскую категорию видимой если дочерняя видима', async () => {
    (categoriesService.getTree as Mock).mockResolvedValue([
      {
        id: 10,
        name: 'Спорт',
        slug: 'sport',
        in_stock_count: 0,
        products_count: 0,
        children: [
          {
            id: 11,
            name: 'Лыжи',
            slug: 'skiing',
            in_stock_count: 2,
            products_count: 2,
            children: [],
          },
        ],
      },
    ]);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([11]); // только дочерняя

    render(<CatalogPage />);

    await waitFor(() => {
      // Родитель виден потому что дочерняя видима
      expect(screen.getByText('Спорт')).toBeInTheDocument();
    });
  });

  const expectInOrder = (labels: string[]) => {
    // Только сайдбар: активная категория дублируется в заголовке страницы
    const sidebar = within(document.getElementById('filter-categories') as HTMLElement);
    const nodes = labels.map(label => sidebar.getByText(label));
    for (let i = 1; i < nodes.length; i += 1) {
      expect(
        nodes[i - 1].compareDocumentPosition(nodes[i]) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  };

  it('сохраняет порядок категорий из API (sort_order), а не алфавитный; без порядка и «Без категории» — в конце', async () => {
    // API сортирует по sort_order по возрастанию: нулевые приходят первыми
    (categoriesService.getTree as Mock).mockResolvedValue([
      {
        id: 3,
        name: 'Без категории',
        slug: 'uncategorized',
        in_stock_count: 1,
        products_count: 1,
        sort_order: 0,
        children: [],
      },
      { id: 4, name: 'Акробатика', slug: 'akrobatika', in_stock_count: 1, products_count: 1, sort_order: 0 },
      { id: 1, name: 'Единоборства', slug: 'edinoborstva', in_stock_count: 2, products_count: 2, sort_order: 1 },
      { id: 2, name: 'Бассейны', slug: 'bassejny', in_stock_count: 2, products_count: 2, sort_order: 2 },
    ]);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1, 2, 3, 4]);

    render(<CatalogPage />);

    await screen.findByText('Единоборства');
    expectInOrder(['Единоборства', 'Бассейны', 'Акробатика', 'Без категории']);
  });

  it('сохраняет порядок подкатегорий из API, подкатегории без порядка — в конце', async () => {
    resetSearchParams('category=tjazhelaja-atletika');
    (categoriesService.getTree as Mock).mockResolvedValue([
      {
        id: 1,
        name: 'Фитнес и атлетика',
        slug: 'fitnes-i-atletika',
        in_stock_count: 3,
        products_count: 3,
        sort_order: 2,
        children: [
          { id: 14, name: 'Гантели', slug: 'ganteli', in_stock_count: 1, products_count: 1, sort_order: 0 },
          { id: 11, name: 'Фитнес', slug: 'fitnes', in_stock_count: 1, products_count: 1, sort_order: 1 },
          {
            id: 12,
            name: 'Акссесуары для фитнеса и атлетики',
            slug: 'akssesuary',
            in_stock_count: 1,
            products_count: 1,
            sort_order: 2,
          },
          {
            id: 13,
            name: 'Тяжелая атлетика',
            slug: 'tjazhelaja-atletika',
            in_stock_count: 1,
            products_count: 1,
            sort_order: 3,
          },
        ],
      },
    ]);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1, 11, 12, 13, 14]);

    render(<CatalogPage />);

    await screen.findByText('Акссесуары для фитнеса и атлетики');
    expectInOrder(['Фитнес', 'Акссесуары для фитнеса и атлетики', 'Тяжелая атлетика', 'Гантели']);
  });
});

// ---------------------------------------------------------------------------
// Секции сайдбара: «Категории» раскрыты на любом экране, «Торговая марка» — на десктопе,
// на мобилке свёрнута (мобилка — также тест F4 выше)
// ---------------------------------------------------------------------------

describe('CatalogPage — раскрытость секций сайдбара по умолчанию', () => {
  const chevron = (root: ParentNode, controls: string) =>
    root.querySelector(`[aria-controls="${controls}"] svg`);

  beforeEach(() => {
    vi.clearAllMocks();
    mockMatchMedia();
    resetSearchParams();
  });

  it('на десктопе «Категории» и «Торговая марка» раскрыты без клика', async () => {
    render(<CatalogPage />);

    const categoryButton = await screen.findByRole('button', { name: /Категории/i });
    const brandButton = screen.getByRole('button', { name: /Торговая марка/i });

    expect(categoryButton).toHaveAttribute('aria-expanded', 'true');
    expect(brandButton).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById('filter-categories')).toHaveClass('grid-rows-[1fr]');
    expect(document.getElementById('filter-brands')).toHaveClass('grid-rows-[1fr]');
    expect(chevron(document, 'filter-categories')).toHaveClass('rotate-180');
    expect(chevron(document, 'filter-brands')).toHaveClass('rotate-180');
  });

  it('раскрытые секции не ограничены по высоте: длинное дерево не обрезается', async () => {
    render(<CatalogPage />);

    const categoryButton = await screen.findByRole('button', { name: /Категории/i });
    const brandButton = screen.getByRole('button', { name: /Торговая марка/i });
    expect(categoryButton).toHaveAttribute('aria-expanded', 'true');
    expect(brandButton).toHaveAttribute('aria-expanded', 'true');

    // Регрессия: max-h-[1000px] с overflow-hidden обрезал дерево, когда раскрыто
    // несколько веток («Бассейны, пляж, аксессуары» пропадали из списка).
    for (const id of ['filter-categories', 'filter-brands']) {
      const section = document.getElementById(id)!;
      expect(section).toHaveClass('grid', 'grid-rows-[1fr]');
      expect(section.className).not.toMatch(/overflow-hidden/);
      // Потолка высоты нет ни на секции, ни внутри неё
      expect(section.className).not.toMatch(/max-h-/);
      expect(section.querySelector('[class*="max-h-"]')).toBeNull();
      // Обёртка — элемент сетки: отступы, padding или рамка не дали бы треку 0fr схлопнуться
      expect(section.firstElementChild!.className).toBe('min-h-0 overflow-hidden');
    }
  });

  it('на мобилке после гидратации «Категории» раскрыты, «Торговая марка» свёрнута', async () => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    render(<CatalogPage />);

    const categoryButton = await screen.findByRole('button', { name: /Категории/i });
    const brandButton = screen.getByRole('button', { name: /Торговая марка/i });
    const categories = document.getElementById('filter-categories');
    const brands = document.getElementById('filter-brands');

    expect(categoryButton).toHaveAttribute('aria-expanded', 'true');
    expect(categories).toHaveClass('grid-rows-[1fr]', 'opacity-100');
    expect(chevron(document, 'filter-categories')).toHaveClass('rotate-180');

    expect(brandButton).toHaveAttribute('aria-expanded', 'false');
    expect(brands).toHaveClass('grid-rows-[0fr]');
    expect(brands).not.toHaveClass('lg:grid-rows-[1fr]');
    expect(chevron(document, 'filter-brands')).not.toHaveClass('rotate-180');
    expect(chevron(document, 'filter-brands')).not.toHaveClass('lg:rotate-180');
  });

  it('на десктопе клик по «Категории» сворачивает секцию', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);

    const categoryButton = await screen.findByRole('button', { name: /Категории/i });
    await user.click(categoryButton);

    expect(categoryButton).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('filter-categories')).toHaveClass('grid-rows-[0fr]');
    expect(chevron(document, 'filter-categories')).not.toHaveClass('rotate-180');
  });

  it('на десктопе клик по «Торговая марка» сворачивает секцию', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);

    const brandButton = await screen.findByRole('button', { name: /Торговая марка/i });
    await user.click(brandButton);

    const brands = document.getElementById('filter-brands');
    expect(brandButton).toHaveAttribute('aria-expanded', 'false');
    expect(brands).toHaveClass('grid-rows-[0fr]');
    expect(brands).not.toHaveClass('grid-rows-[1fr]');
    expect(chevron(document, 'filter-brands')).not.toHaveClass('rotate-180');
  });

  it('клик «Все» при стоящей галочке разворачивает свёрнутую вручную секцию', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);

    const categoryButton = await screen.findByRole('button', { name: /Категории/i });
    await user.click(categoryButton);
    expect(categoryButton).toHaveAttribute('aria-expanded', 'false');

    const allCheckbox = screen.getByRole('checkbox', { name: 'Все' });
    expect(allCheckbox).toBeChecked();
    await user.click(allCheckbox);

    expect(categoryButton).toHaveAttribute('aria-expanded', 'true');
    expect(allCheckbox).toBeChecked();
  });

  it('в серверном HTML «Категории» раскрыты, раскрытость «Торговой марки» задаёт lg:', () => {
    const container = document.createElement('div');
    container.innerHTML = renderToString(<CatalogPage />);

    const categories = container.querySelector('#filter-categories');
    const brands = container.querySelector('#filter-brands');

    // «Категории» раскрыты на любом экране — гидратация их не схлопывает
    expect(categories).toHaveClass('grid-rows-[1fr]', 'opacity-100', 'mt-4');
    expect(categories).not.toHaveClass('lg:grid-rows-[1fr]');
    expect(chevron(container, 'filter-categories')).toHaveClass('rotate-180');
    expect(container.querySelector('[aria-controls="filter-categories"]')).toHaveAttribute(
      'aria-expanded',
      'true'
    );

    expect(brands).toHaveClass(
      'grid-rows-[0fr]',
      'opacity-0',
      'lg:grid-rows-[1fr]',
      'lg:opacity-100'
    );
    expect(brands).not.toHaveClass('grid-rows-[1fr]');
    expect(brands).not.toHaveClass('opacity-100');
    expect(chevron(container, 'filter-brands')).toHaveClass('lg:rotate-180');
    expect(chevron(container, 'filter-brands')).not.toHaveClass('rotate-180');
    // До гидратации раскрытость «Торговой марки» неизвестна: aria-expanded не выводим
    expect(container.querySelector('[aria-controls="filter-brands"]')).not.toHaveAttribute(
      'aria-expanded'
    );
  });
});

// ---------------------------------------------------------------------------
// Тесты скрытия брендов без товаров и динамического visible-brands
// ---------------------------------------------------------------------------

describe('CatalogPage — видимость брендов по наличию и фильтрам', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMatchMedia();
    resetSearchParams();
    (categoriesService.getTree as Mock).mockResolvedValue([
      { id: 1, name: 'Футбол', slug: 'football', in_stock_count: 5, products_count: 5, children: [] },
    ]);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  it('вызывает первичную загрузку брендов с has_stock=true', async () => {
    render(<CatalogPage />);

    await waitFor(() => {
      expect(brandsService.getAll).toHaveBeenCalledWith({ has_stock: true });
    });
  });

  it('не показывает out-of-stock бренд, если его нет в первичном ответе getAll', async () => {
    (brandsService.getAll as Mock).mockResolvedValue([{ id: 2, name: 'Adidas', slug: 'adidas' }]);

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByLabelText('Adidas')).toBeInTheDocument();
      expect(screen.queryByLabelText('Nike')).not.toBeInTheDocument();
    });
  });

  it('скрывает бренды, которых нет в visible-brands', async () => {
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1]);

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByLabelText('Nike')).toBeInTheDocument();
      expect(screen.queryByLabelText('Adidas')).not.toBeInTheDocument();
    });
  });

  it('сохраняет выбранный бренд видимым, даже если он не входит в visible-brands', async () => {
    const user = userEvent.setup();
    (brandsService.getVisibleBrands as Mock)
      .mockResolvedValueOnce([1, 2])
      .mockResolvedValueOnce([]);

    render(<CatalogPage />);

    const nike = await screen.findByLabelText('Nike');
    await user.click(nike);

    await waitFor(() => {
      expect(screen.getByLabelText('Nike')).toBeInTheDocument();
      expect(screen.queryByLabelText('Adidas')).not.toBeInTheDocument();
    });
  });

  it('показывает полный список брендов при сетевой ошибке visible-brands', async () => {
    (brandsService.getVisibleBrands as Mock).mockRejectedValue(new Error('500'));

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByLabelText('Nike')).toBeInTheDocument();
      expect(screen.getByLabelText('Adidas')).toBeInTheDocument();
    });
  });

  it('показывает "Торговые марки не найдены", когда visible-brands пустой и нет выбора', async () => {
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([]);

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByText('Торговые марки не найдены')).toBeInTheDocument();
      expect(screen.queryByLabelText('Nike')).not.toBeInTheDocument();
      expect(screen.queryByLabelText('Adidas')).not.toBeInTheDocument();
    });
  });

  it('сбрасывает sidebarVisibleBrandIds при снятии чекбокса "В наличии"', async () => {
    const user = userEvent.setup();
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([]);

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByText('Торговые марки не найдены')).toBeInTheDocument();
    });

    await user.click(screen.getByLabelText('В наличии'));

    await waitFor(() => {
      expect(screen.getByLabelText('Nike')).toBeInTheDocument();
      expect(screen.getByLabelText('Adidas')).toBeInTheDocument();
    });
  });
});


// ---------------------------------------------------------------------------
// Тесты сохранения номера страницы в URL
// (bugfix: пагинация сбрасывалась на первую страницу при обновлении браузера)
// ---------------------------------------------------------------------------
import productsService from '@/services/productsService';

/** 40 товаров при PAGE_SIZE=12 → 4 страницы пагинации */
const buildProductsResponse = (count: number) => ({
  count,
  next: null,
  previous: null,
  results: mockProducts,
});

/** Последняя навигация по хронологии — не по склейке двух массивов вызовов */
const lastNavigation = (): Navigation | null => navigationLog.at(-1) ?? null;

/** Последний URL, переданный в push/replace */
const lastNavigationUrl = () => lastNavigation()?.url ?? null;

/**
 * Барьер «страница смонтирована и монтажный запрос товаров уже ушёл».
 * Отрисовки брендов для этого мало: справочник брендов и дерево категорий
 * грузятся независимо, а первый getAll уходит только после попытки загрузки
 * дерева (isCategoryLoadAttempted). Под нагрузкой бренды успевают отрисоваться
 * раньше — и mockClear() после такого барьера стирал бы счётчик ДО монтажного
 * запроса, засчитывая его следующему действию пользователя.
 */
const settleCatalog = async () => {
  await screen.findByLabelText('Nike');
  await waitFor(() => {
    expect(productsService.getAll).toHaveBeenCalled();
  });
};

describe('CatalogPage — сохранение страницы пагинации в URL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMatchMedia();
    // Честный роутер-мок: push/replace меняют то, что вернёт следующий
    // useSearchParams(). Пустышка делала бы навигацию беспоследственной,
    // и регрессии «клик по странице перезапускает эффекты на [searchParams]»
    // были бы не видны в тестах.
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(buildProductsResponse(40));
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterAll(() => {
    // Возвращаем исходные (пустышечные) реализации, чтобы честная навигация
    // не протекала в блоки, написанные под беспоследственный push
    restoreRouterMocks();
    resetSearchParams();
  });

  it('читает номер страницы из URL при монтировании (сценарий F5)', async () => {
    resetSearchParams('page=3');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });
  });

  it('пишет page в URL при клике по номеру страницы', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    await user.click(await screen.findByRole('button', { name: 'Страница 3' }));

    expect(lastNavigationUrl()).toBe('/catalog?page=3');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });
  });

  it('делает ровно один запрос товаров на клик по странице', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    await screen.findByRole('button', { name: 'Страница 3' });
    (productsService.getAll as Mock).mockClear();
    (categoriesService.getTree as Mock).mockClear();

    await user.click(screen.getByRole('button', { name: 'Страница 3' }));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });
    // Смена URL не должна перезапускать эффекты, завязанные на searchParams
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect(categoriesService.getTree).not.toHaveBeenCalled();
  });

  it('прокручивает к началу страницы один раз при клике по плитке', async () => {
    const user = userEvent.setup();
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    render(<CatalogPage />);

    await user.click(await screen.findByRole('button', { name: 'Страница 3' }));

    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    scrollTo.mockRestore();
  });

  it('убирает page из URL при возврате на первую страницу', async () => {
    const user = userEvent.setup();
    resetSearchParams('page=3');

    render(<CatalogPage />);

    await user.click(await screen.findByRole('button', { name: 'Страница 1' }));

    expect(lastNavigationUrl()).toBe('/catalog');
  });

  it('помечает активную страницу через aria-current', async () => {
    resetSearchParams('page=2');

    render(<CatalogPage />);

    const active = await screen.findByRole('button', { name: 'Страница 2' });
    expect(active).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Страница 3' })).not.toHaveAttribute('aria-current');
  });

  it('сохраняет остальные параметры URL при смене страницы', async () => {
    const user = userEvent.setup();
    resetSearchParams('search=nike&page=2');

    render(<CatalogPage />);

    await user.click(await screen.findByRole('button', { name: 'Страница 3' }));

    const url = lastNavigationUrl() ?? '';
    expect(url).toContain('search=nike');
    expect(url).toContain('page=3');
  });

  it('сбрасывает страницу одним запросом при смене фильтра', async () => {
    const user = userEvent.setup();
    resetSearchParams('page=3');

    render(<CatalogPage />);

    await settleCatalog();
    (productsService.getAll as Mock).mockClear();
    mockPush.mockClear();

    await user.click(screen.getByLabelText('Nike'));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
    });
    // Ровно один запрос: старая страница вместе с новым фильтром не запрашивается
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    // Бренд теперь зеркалится в URL тем же пушем, что убирает page
    expect(lastNavigationUrl()).toBe('/catalog?brand=nike');
  });

  it('не откатывает выбранную в сайдбаре категорию при клике по странице', async () => {
    const user = userEvent.setup();
    resetSearchParams('category=sport');
    (categoriesService.getTree as Mock).mockResolvedValue([
      { id: 1, name: 'Спорт', slug: 'sport', in_stock_count: 5, products_count: 5, children: [] },
      { id: 2, name: 'Обувь', slug: 'shoes', in_stock_count: 5, products_count: 5, children: [] },
    ]);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1, 2]);

    render(<CatalogPage />);

    await user.click(await screen.findByText('Обувь'));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ category_id: 2 })
      );
    });

    (productsService.getAll as Mock).mockClear();
    await user.click(await screen.findByRole('button', { name: 'Страница 2' }));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
    });
    // Категория из URL (sport) не должна вытеснить выбранную в сайдбаре (shoes)
    expect(productsService.getAll).toHaveBeenLastCalledWith(
      expect.objectContaining({ category_id: 2, page: 2 })
    );
  });

  it('не схлопывает мультивыбор брендов при клике по странице', async () => {
    const user = userEvent.setup();
    resetSearchParams('brand=nike');

    render(<CatalogPage />);

    await user.click(await screen.findByLabelText('Adidas'));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ brand: '1,2' })
      );
    });

    (productsService.getAll as Mock).mockClear();
    await user.click(await screen.findByRole('button', { name: 'Страница 2' }));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ brand: '1,2', page: 2 })
      );
    });
  });

  it.each(['page=abc', 'page=0', 'page=-1', 'page=1.5', 'page=3abc', 'page=1e3', 'page='])(
    'трактует мусорное значение "%s" как первую страницу',
    async query => {
      resetSearchParams(query);

      render(<CatalogPage />);

      await waitFor(() => {
        expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
      });
    }
  );

  it.each(['page=1', 'page=01', 'page=abc', 'page=0', 'page='])(
    'убирает неканоничный "%s" из URL через replace',
    async query => {
      resetSearchParams(query);

      render(<CatalogPage />);

      await waitFor(() => {
        expect(lastNavigationUrl()).toBe('/catalog');
      });
      // replace, а не push: канонизация внешней ссылки не плодит историю
      expect(lastNavigation()?.type).toBe('replace');
      expect(mockPush).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
      });
      expect(productsService.getAll).toHaveBeenCalledTimes(1);
    }
  );

  it('при канонизации первой страницы удаляет только page', async () => {
    resetSearchParams('category=sport&page=1');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog?category=sport');
    });
    expect(lastNavigation()?.type).toBe('replace');
  });

  it('не трогает URL, когда page уже канонична', async () => {
    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
    });
    expect(lastNavigation()).toBeNull();
  });

  it('откатывается на первую страницу через replace, когда API отдаёт 404', async () => {
    resetSearchParams('page=999');
    (productsService.getAll as Mock)
      .mockRejectedValueOnce({ response: { status: 404 } })
      .mockResolvedValue(buildProductsResponse(24));

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
    });
    expect(screen.queryByText('Не удалось загрузить товары')).not.toBeInTheDocument();
    // replace, а не push: иначе «назад» возвращает на битую страницу
    expect(mockReplace).toHaveBeenCalledWith('/catalog', expect.anything());
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('показывает ошибку, если 404 пришёл уже на первой странице', async () => {
    (productsService.getAll as Mock).mockRejectedValue({ response: { status: 404 } });

    render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByText('Не удалось загрузить товары')).toBeInTheDocument();
    });
  });

  it('подхватывает страницу из URL при навигации «назад»', async () => {
    resetSearchParams('page=3');

    const { rerender } = render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });

    // Кнопка «назад»: URL сменился, компонент остался смонтированным
    resetSearchParams('page=2');
    rerender(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
    });
  });

  it('не выдёргивает пользователя с новой страницы устаревшим 404', async () => {
    let rejectStale: (reason: unknown) => void = () => {};
    const stalePageThree = new Promise<never>((_, reject) => {
      rejectStale = reject;
    });
    // Ответ по 3-й странице «зависает» и провалится 404 уже после того,
    // как пользователь ушёл на 2-ю
    (productsService.getAll as Mock).mockImplementation((filters: { page?: number }) =>
      filters.page === 3 ? stalePageThree : Promise.resolve(buildProductsResponse(40))
    );

    render(<CatalogPage />);

    const pageThree = await screen.findByRole('button', { name: 'Страница 3' });
    await act(async () => {
      pageThree.click();
    });
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });
    // История вызовов до критической секции неинтересна: запрос 1-й страницы
    // при монтировании легитимен, проверяем только последствия устаревшего 404
    (productsService.getAll as Mock).mockClear();
    mockReplace.mockClear();

    // Гонка из находки ревью: 404 по прежней странице приходит уже после того,
    // как пользователь ушёл на другую. В React 19 и сам дискретный клик
    // обрабатывается микрозадачей, поэтому продолжение упавшего запроса
    // успевает отработать даже ДО commit нового page — инвалидации по commit
    // (layout-эффект) для этого мало, версия обязана расти уже в момент
    // намерения пользователя, в обработчике события.
    //
    // act-окружение отключаем намеренно: под act клик, рендер и эффекты
    // сливаются в одну очередь и гонки нет. Порядок задан явно (отказ → один
    // microtask hop → клик), чтобы продолжение catch гарантированно опередило
    // микрозадачу React, а не зависело от деталей его планировщика.
    const actGlobal = globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT?: boolean;
    };
    const prevActEnv = actGlobal.IS_REACT_ACT_ENVIRONMENT;
    actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      rejectStale({ response: { status: 404 } });
      // Один hop: реакция Promise.all уже отработала, продолжение catch стоит
      // следующим в очереди — клик вклинивается ровно перед ним
      await Promise.resolve();
      screen.getByRole('button', { name: 'Страница 2' }).click();

      await waitFor(() => {
        expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
      });
    } finally {
      actGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }

    // Устаревший 404 не откатывает ни состояние, ни URL
    expect(screen.getByRole('button', { name: 'Страница 2' })).toHaveAttribute('aria-current', 'page');
    expect(productsService.getAll).not.toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
    expect(mockReplace).not.toHaveBeenCalled();
    expect(lastNavigationUrl()).toBe('/catalog?page=2');
  });
  it('не отменяет навигацию «назад»/«вперёд» устаревшим 404', async () => {
    let rejectStale: (reason: unknown) => void = () => {};
    const stalePageThree = new Promise<never>((_, reject) => {
      rejectStale = reject;
    });
    (productsService.getAll as Mock).mockImplementation((filters: { page?: number }) =>
      filters.page === 3 ? stalePageThree : Promise.resolve(buildProductsResponse(40))
    );

    resetSearchParams('page=3');
    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });
    (productsService.getAll as Mock).mockClear();
    mockReplace.mockClear();
    navigationLog.length = 0;

    // Кнопка «назад» отличается от клика по пагинации: обработчика события у нас
    // нет, состояние page в первом render после смены URL ещё равно 3, а
    // productFilters не меняется — инвалидация по productFilters не успевает
    // сработать до passive-эффекта синхронизации. Если в это окно прилетит 404
    // по прежней странице, его seq всё ещё актуален и откат на первую страницу
    // отменит навигацию пользователя.
    //
    // act-окружение отключаем намеренно: под act commit и passive-эффекты
    // сливаются в одну очередь, и окна между ними не существует.
    const actGlobal = globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT?: boolean;
    };
    const prevActEnv = actGlobal.IS_REACT_ACT_ENVIRONMENT;
    actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      // Браузер сменил URL на предыдущую запись истории
      resetSearchParams('page=2');
      // Ререндер с новым URL. В приложении его вызывает router-transition,
      // в тесте — любое безобидное локальное состояние: важен сам факт commit
      // нового pageParam, а не то, что его инициировало.
      screen.getByRole('button', { name: 'Список' }).click();
      // Дискретный клик React 19 обрабатывает микрозадачей: после этих hop'ов
      // render, commit и layout-эффекты отработали, а passive-эффекты
      // (в том числе синхронизация page из URL) ещё ждут макрозадачи
      await Promise.resolve();
      await Promise.resolve();

      rejectStale({ response: { status: 404 } });
      // Макрозадача: продолжение catch отработало, отложенные passive-эффекты
      // (синхронизация page из URL и следующий запрос) успели сработать
      await new Promise(resolve => setTimeout(resolve, 0));

      // Устаревший 404 не отменил переход браузера: ни отката состояния, ни чистки URL
      expect(mockReplace).not.toHaveBeenCalled();
      expect(navigationLog).toEqual([]);

      await waitFor(() => {
        expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 2 }));
      });
    } finally {
      actGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }

    expect(productsService.getAll).not.toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
    expect(screen.getByRole('button', { name: 'Страница 2' })).toHaveAttribute('aria-current', 'page');
  });
});

// ---------------------------------------------------------------------------
// Тесты зеркалирования фильтров сайдбара в URL
// (bugfix: цена, сортировка, «в наличии», бренды и категория сбрасывались на F5)
// ---------------------------------------------------------------------------

/** Дерево с товарами в наличии во всех узлах + узел без наличия (id 4) */
const filterTree = [
  {
    id: 1,
    name: 'Спорт',
    slug: 'sport',
    in_stock_count: 5,
    products_count: 5,
    children: [
      { id: 3, name: 'Лыжи', slug: 'skiing', in_stock_count: 2, products_count: 2, children: [] },
    ],
  },
  { id: 2, name: 'Обувь', slug: 'obuv', in_stock_count: 5, products_count: 5, children: [] },
  { id: 4, name: 'Архив', slug: 'archive', in_stock_count: 0, products_count: 7, children: [] },
];

/** Скелетон выдачи товаров: 12 плиток h-64 с animate-pulse */
const productSkeletonCount = () => document.querySelectorAll('.h-64.animate-pulse').length;

const rangeInputs = () =>
  Array.from(document.querySelectorAll<HTMLInputElement>('input[type="range"]'));

/** На странице два элемента с ролью combobox: автокомплит поиска и <select> сортировки */
const orderingSelect = () => document.querySelector('select') as HTMLSelectElement;

describe('CatalogPage — фильтры сайдбара в URL', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(buildProductsResponse(40));
    (categoriesService.getTree as Mock).mockResolvedValue(filterTree);
    // Сервер сужает список категорий ровно так же, как фильтр выдачи: с in_stock
    // узел без наличия не возвращается, без него — возвращается
    (categoriesService.getVisibleCategories as Mock).mockImplementation(
      (filters: { in_stock?: boolean }) =>
        Promise.resolve(filters?.in_stock ? [1, 2, 3] : [1, 2, 3, 4])
    );
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
  });

  // --- Восстановление состояния из URL -------------------------------------

  it('восстанавливает все пять фильтров из URL при монтировании (сценарий F5)', async () => {
    resetSearchParams(
      'category=obuv&brand=nike,adidas&ordering=-created_at&min_price=1000&max_price=5000&in_stock=false'
    );

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({
          category_id: 2,
          brand: '1,2',
          ordering: '-created_at',
          min_price: 1000,
          max_price: 5000,
          page: 1,
        })
      );
    });
    // in_stock снят — в запрос параметр не уходит
    expect((productsService.getAll as Mock).mock.calls[0][0]).not.toHaveProperty('in_stock');
    // Ровно один запрос: промежуточного рендера с дефолтами не было
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    // URL уже канонический — навигаций быть не должно
    expect(lastNavigation()).toBeNull();
    expect(screen.getByLabelText('Nike')).toBeChecked();
    expect(screen.getByLabelText('Adidas')).toBeChecked();
    expect(screen.getByLabelText('В наличии')).not.toBeChecked();
    expect(orderingSelect()).toHaveValue('-created_at');
  });

  it('применяет все параметры ссылки, открытой в новой вкладке, одним запросом', async () => {
    resetSearchParams('category=obuv&brand=nike,adidas&ordering=-created_at&page=2');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({
          category_id: 2,
          brand: '1,2',
          ordering: '-created_at',
          page: 2,
        })
      );
    });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
  });

  it('делает один запрос на ссылке только с категорией', async () => {
    resetSearchParams('category=obuv');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ category_id: 2 })
      );
    });
    // Промежуточного запроса без category_id быть не должно: slug → id
    // резолвится из дерева, и до синхронизации запрос ждёт
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect(lastNavigation()).toBeNull();
    await waitFor(() => {
      expect(productSkeletonCount()).toBe(0);
    });
  });

  it('не оставляет висеть скелетон на ссылке с несуществующей категорией', async () => {
    resetSearchParams('category=нет-такой');

    render(<CatalogPage />);

    // Гейт по категории не должен закрыться навсегда: slug в дереве не найден,
    // расхождения с состоянием (null === null) нет, запрос уходит без category_id
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalled();
    });
    expect((productsService.getAll as Mock).mock.calls[0][0]).not.toHaveProperty('category_id');
    await waitFor(() => {
      expect(productSkeletonCount()).toBe(0);
    });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
  });

  // --- Запись фильтров в URL ------------------------------------------------

  it('пишет категорию в URL, не перезапрашивая дерево и не схлопывая ветки', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    // Раскрываем «Спорт», чтобы проверить, что выбор категории ветку не схлопнет
    await user.click(await screen.findByRole('button', { name: 'Развернуть категорию' }));
    expect(screen.getByText('Лыжи')).toBeInTheDocument();

    (productsService.getAll as Mock).mockClear();
    (categoriesService.getTree as Mock).mockClear();

    await user.click(screen.getByText('Обувь'));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ category_id: 2 })
      );
    });
    expect(lastNavigationUrl()).toBe('/catalog?category=obuv');
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect(categoriesService.getTree).not.toHaveBeenCalled();
    expect(screen.getByText('Лыжи')).toBeInTheDocument();
  });

  it('пишет мультивыбор брендов в URL как CSV из slug-ов', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    await user.click(await screen.findByLabelText('Nike'));
    expect(lastNavigationUrl()).toBe('/catalog?brand=nike');

    await user.click(screen.getByLabelText('Adidas'));
    expect(lastNavigationUrl()).toBe('/catalog?brand=nike,adidas');

    await user.click(screen.getByLabelText('Nike'));
    expect(lastNavigationUrl()).toBe('/catalog?brand=adidas');

    // Снятие последнего бренда убирает параметр целиком
    await user.click(screen.getByLabelText('Adidas'));
    expect(lastNavigationUrl()).toBe('/catalog');
    await waitFor(() => {
      expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0]).not.toHaveProperty('brand');
    });
  });

  it('сохраняет поведение старой одиночной ссылки на бренд', async () => {
    resetSearchParams('brand=nike');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ brand: '1' }));
    });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Nike')).toBeChecked();
    expect(screen.getByLabelText('Adidas')).not.toBeChecked();
    expect(lastNavigation()).toBeNull();
  });

  it('пишет сортировку в URL и делает ровно один запрос', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    await settleCatalog();
    (productsService.getAll as Mock).mockClear();
    (categoriesService.getTree as Mock).mockClear();

    await user.selectOptions(orderingSelect(), '-created_at');

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: '-created_at' })
      );
    });
    expect(lastNavigationUrl()).toBe('/catalog?ordering=-created_at');
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect(categoriesService.getTree).not.toHaveBeenCalled();
  });

  it('пишет диапазон цены в URL, не записывая значения по умолчанию', async () => {
    render(<CatalogPage />);

    await settleCatalog();
    const [minInput, maxInput] = rangeInputs();

    await act(async () => {
      fireEvent.change(minInput, { target: { value: '1000' } });
    });
    // Верхняя граница по умолчанию в URL не пишется.
    // Явный бюджет ожидания: каждый ассерт пережидает PRICE_COMMIT_DELAY_MS
    // (300 мс) продуктового debounce, и умолчания waitFor в 1000 мс под
    // нагрузкой не хватало — тест падал через раз не по существу.
    await waitFor(
      () => {
        expect(lastNavigationUrl()).toBe('/catalog?min_price=1000');
      },
      { timeout: 3000 }
    );

    await act(async () => {
      fireEvent.change(maxInput, { target: { value: '5000' } });
    });
    await waitFor(
      () => {
        expect(lastNavigationUrl()).toBe('/catalog?min_price=1000&max_price=5000');
      },
      { timeout: 3000 }
    );

    await waitFor(
      () => {
        expect(productsService.getAll).toHaveBeenCalledWith(
          expect.objectContaining({ min_price: 1000, max_price: 5000 })
        );
      },
      { timeout: 3000 }
    );
  });

  it('применяет диапазон цены один раз после паузы, не записывая промежуточные шаги', async () => {
    render(<CatalogPage />);

    await settleCatalog();
    (productsService.getAll as Mock).mockClear();
    navigationLog.length = 0;

    const [minInput] = rangeInputs();

    // Перетаскивание ползунка: onChange на каждый шаг
    await act(async () => {
      fireEvent.change(minInput, { target: { value: '1000' } });
      fireEvent.change(minInput, { target: { value: '1500' } });
      fireEvent.change(minInput, { target: { value: '2000' } });
    });

    // UI ползунка реагирует на каждый шаг сразу
    expect((minInput as HTMLInputElement).value).toBe('2000');
    // Промежуточные шаги не уходят ни в историю, ни в API
    expect(navigationLog).toEqual([]);
    expect(productsService.getAll).not.toHaveBeenCalled();

    await waitFor(
      () => {
        expect(lastNavigationUrl()).toBe('/catalog?min_price=2000');
      },
      { timeout: 3000 }
    );
    // Одна запись в истории на всё перетаскивание
    expect(navigationLog).toHaveLength(1);
    expect(navigationLog[0].type).toBe('push');

    await waitFor(
      () => {
        expect(productsService.getAll).toHaveBeenCalledWith(
          expect.objectContaining({ min_price: 2000 })
        );
      },
      { timeout: 3000 }
    );
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
  });

  it('пишет только снятое «в наличии» и не перезапрашивает дерево категорий', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    await screen.findByLabelText('В наличии');
    (categoriesService.getTree as Mock).mockClear();

    await user.click(screen.getByLabelText('В наличии'));
    expect(lastNavigationUrl()).toBe('/catalog?in_stock=false');
    // Сайдбар распахивается до полного дерева: узел без наличия становится виден
    await waitFor(() => {
      expect(screen.getByText('Архив')).toBeInTheDocument();
    });

    await user.click(screen.getByLabelText('В наличии'));
    expect(lastNavigationUrl()).toBe('/catalog');
    await waitFor(() => {
      expect(screen.queryByText('Архив')).not.toBeInTheDocument();
    });

    // getTree за всё время жизни страницы вызывается ровно один раз
    expect(categoriesService.getTree).not.toHaveBeenCalled();
  });

  // --- Внешняя навигация «назад»/«вперёд» -----------------------------------

  it('снимает выбор брендов при «назад» на URL без brand', async () => {
    resetSearchParams('brand=nike');

    const { rerender } = render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ brand: '1' }));
    });
    (productsService.getAll as Mock).mockClear();

    resetSearchParams('');
    rerender(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByLabelText('Nike')).not.toBeChecked();
    });
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalled();
    });
    expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0]).not.toHaveProperty('brand');
  });

  it('возвращает сортировку к умолчанию при «назад» и перезапрашивает выдачу', async () => {
    resetSearchParams('ordering=-created_at');

    const { rerender } = render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: '-created_at' })
      );
    });

    resetSearchParams('');
    rerender(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: 'category_tree' })
      );
    });
    expect(orderingSelect()).toHaveValue('category_tree');
  });

  it('распахивает сайдбар при «назад» на ?in_stock=false', async () => {
    const { rerender } = render(<CatalogPage />);

    await waitFor(() => {
      expect(screen.queryByText('Архив')).not.toBeInTheDocument();
    });

    resetSearchParams('in_stock=false');
    rerender(<CatalogPage />);

    await waitFor(() => {
      expect(screen.getByText('Архив')).toBeInTheDocument();
    });
    expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0]).not.toHaveProperty('in_stock');
  });

  // --- Канонизация URL ------------------------------------------------------

  it('вычищает значения по умолчанию из внешней ссылки одним replace', async () => {
    resetSearchParams('ordering=category_tree&in_stock=true&min_price=1');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
    // replace, а не push: чистка внешней ссылки не должна плодить историю
    expect(navigationLog).toHaveLength(1);
    expect(navigationLog[0].type).toBe('replace');
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('оставляет в URL старую ссылку ?ordering=name и сортирует по названию', async () => {
    resetSearchParams('ordering=name');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: 'name' })
      );
    });
    expect(orderingSelect()).toHaveValue('name');
    // name больше не умолчание: канонизация его не трогает
    expect(navigationLog).toEqual([]);
  });

  it('трактует мусор в параметрах как умолчания и вычищает его из URL', async () => {
    resetSearchParams('ordering=drop_table&min_price=abc&max_price=-5&brand=нет-такого');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
    expect(mockPush).not.toHaveBeenCalled();

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: 'category_tree', min_price: 1, max_price: 50000 })
      );
    });
    // max_price=-5 → умолчание СВОЕГО конца (50000), а не clamp к PRICE_MIN
    expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0]).not.toHaveProperty('brand');
    expect(screen.queryByText('Не удалось загрузить товары')).not.toBeInTheDocument();
  });

  it('сбрасывает инвертированный диапазон цены к обоим умолчаниям', async () => {
    resetSearchParams('min_price=9000&max_price=1000');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ min_price: 1, max_price: 50000 })
      );
    });
    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
  });

  it('не оставляет висеть скелетон на ссылке с несуществующим брендом', async () => {
    resetSearchParams('brand=нет-такого');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(productSkeletonCount()).toBe(0);
    });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect(lastNavigationUrl()).toBe('/catalog');
    expect(lastNavigation()?.type).toBe('replace');
  });

  // --- Сброс фильтров -------------------------------------------------------

  it('сбрасывает фильтры сайдбара одной навигацией и одним запросом', async () => {
    const user = userEvent.setup();
    resetSearchParams(
      'category=obuv&brand=nike&ordering=-name&min_price=1000&max_price=5000&in_stock=false'
    );

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ category_id: 2, brand: '1' })
      );
    });
    (productsService.getAll as Mock).mockClear();
    navigationLog.length = 0;

    await user.click(screen.getByRole('button', { name: 'Сбросить' }));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: 'category_tree', min_price: 1, max_price: 50000, in_stock: true })
      );
    });
    expect(navigationLog).toHaveLength(1);
    expect(navigationLog[0]).toEqual({ type: 'push', url: '/catalog' });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
  });

  it('сохраняет is_sale при сбросе фильтров: чекбокса у него нет', async () => {
    const user = userEvent.setup();
    resetSearchParams('is_sale=true&brand=nike&ordering=-name');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ brand: '1' }));
    });
    navigationLog.length = 0;

    await user.click(screen.getByRole('button', { name: 'Сбросить' }));

    expect(lastNavigationUrl()).toBe('/catalog?is_sale=true');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ is_sale: true, ordering: 'category_tree' })
      );
    });
    expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0]).not.toHaveProperty('brand');
  });

  // --- Чекбоксы подборок ---------------------------------------------------

  it('показывает пустые чекбоксы подборок между ценой и торговой маркой', async () => {
    render(<CatalogPage />);

    const promo = await screen.findByLabelText('Акция');
    const isNew = screen.getByLabelText('Новинка');
    const hit = screen.getByLabelText('Лидеры продаж');

    [promo, isNew, hit].forEach(checkbox => expect(checkbox).not.toBeChecked());

    const price = screen.getByText('Цена');
    const brands = screen.getByRole('button', { name: 'Торговая марка' });
    expect(price.compareDocumentPosition(promo)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(promo.compareDocumentPosition(isNew)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(isNew.compareDocumentPosition(hit)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(hit.compareDocumentPosition(brands)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('оставляет выбранной одну подборку и снимает её повторным нажатием', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);

    const promo = await screen.findByLabelText('Акция');
    const isNew = screen.getByLabelText('Новинка');

    await user.click(promo);
    expect(promo).toBeChecked();
    expect(lastNavigationUrl()).toBe('/catalog?is_promo=true');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ is_promo: true })
      );
    });

    await user.click(isNew);
    expect(promo).not.toBeChecked();
    expect(isNew).toBeChecked();
    expect(lastNavigationUrl()).toBe('/catalog?is_new=true');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ is_new: true })
      );
    });
    expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0].is_promo).toBeUndefined();

    await user.click(isNew);
    expect(isNew).not.toBeChecked();
    expect(lastNavigationUrl()).toBe('/catalog');
    await waitFor(() => {
      expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0].is_new).toBeUndefined();
    });
  });

  it('прокручивает страницу к началу при выборе и снятии подборки', async () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const user = userEvent.setup();
    render(<CatalogPage />);

    const promo = await screen.findByLabelText('Акция');
    expect(scrollTo).not.toHaveBeenCalled();

    await user.click(promo);
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 0, behavior: 'smooth' });

    await user.click(promo);
    expect(scrollTo).toHaveBeenCalledTimes(2);

    scrollTo.mockRestore();
  });

  it('отмечает чекбокс подборки, пришедшей из адреса', async () => {
    resetSearchParams('is_hit=true');

    render(<CatalogPage />);

    expect(await screen.findByLabelText('Лидеры продаж')).toBeChecked();
    expect(screen.getByLabelText('Акция')).not.toBeChecked();
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ is_hit: true })
      );
    });
    expect(lastNavigation()).toBeNull();
  });

  it('оставляет из нескольких подборок адреса первую по порядку чекбоксов', async () => {
    resetSearchParams('is_hit=true&is_new=true');

    render(<CatalogPage />);

    expect(await screen.findByLabelText('Новинка')).toBeChecked();
    expect(screen.getByLabelText('Лидеры продаж')).not.toBeChecked();
    await waitFor(() => {
      expect(lastNavigation()).toEqual({ type: 'replace', url: '/catalog?is_new=true' });
    });
    (productsService.getAll as Mock).mock.calls.forEach(([filters]) => {
      expect(filters.is_new).toBe(true);
      expect(filters.is_hit).toBeUndefined();
    });
  });

  it('убирает из адреса значения подборок, кроме true, и не трогает is_sale', async () => {
    resetSearchParams('is_new=false&is_hit=1&is_sale=true');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigation()).toEqual({ type: 'replace', url: '/catalog?is_sale=true' });
    });
    expect(screen.getByLabelText('Новинка')).not.toBeChecked();
    expect(screen.getByLabelText('Лидеры продаж')).not.toBeChecked();
  });

  it('выбор подборки сохраняет остальные фильтры адреса', async () => {
    const user = userEvent.setup();
    resetSearchParams('brand=nike&ordering=-name&in_stock=false');
    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ brand: '1' }));
    });

    await user.click(await screen.findByLabelText('Акция'));

    expect(lastNavigationUrl()).toBe(
      '/catalog?brand=nike&ordering=-name&in_stock=false&is_promo=true'
    );
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ brand: '1', ordering: '-name', is_promo: true })
      );
    });
    expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0]).not.toHaveProperty('in_stock');
  });

  it('выбор подборки сбрасывает страницу одним запросом, не дожидаясь commit адреса', async () => {
    const user = userEvent.setup();
    resetSearchParams('page=3');
    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ page: 3 }));
    });
    (productsService.getAll as Mock).mockClear();
    setDeferNavigation(true);

    await user.click(await screen.findByLabelText('Акция'));

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ is_promo: true, page: 1 })
      );
    });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
  });

  it('выбор подборки снимает is_sale одним запросом, не дожидаясь commit адреса', async () => {
    const user = userEvent.setup();
    resetSearchParams('is_sale=true');
    render(<CatalogPage />);

    // С бейджем запрос уходит до загрузки дерева и повторяется после неё: ждём оба справочника
    await screen.findByText('Спорт');
    await screen.findByLabelText('Nike');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ is_sale: true })
      );
    });
    (productsService.getAll as Mock).mockClear();
    setDeferNavigation(true);

    await user.click(await screen.findByLabelText('Акция'));

    expect(lastNavigationUrl()).toBe('/catalog?is_promo=true');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ is_promo: true })
      );
    });
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect((productsService.getAll as Mock).mock.calls[0][0].is_sale).toBeUndefined();
  });

  it('синхронизирует подборку при «назад» на URL без неё', async () => {
    resetSearchParams('is_promo=true');
    const { rerender } = render(<CatalogPage />);

    const promo = await screen.findByLabelText('Акция');
    expect(promo).toBeChecked();

    resetSearchParams();
    rerender(<CatalogPage />);

    await waitFor(() => expect(promo).not.toBeChecked());
    await waitFor(() => {
      expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0].is_promo).toBeUndefined();
    });
  });

  it('снимает подборку при сбросе фильтров', async () => {
    const user = userEvent.setup();
    resetSearchParams('is_new=true&brand=nike');
    render(<CatalogPage />);

    const isNew = await screen.findByLabelText('Новинка');
    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(expect.objectContaining({ brand: '1' }));
    });

    await user.click(screen.getByRole('button', { name: 'Сбросить' }));

    expect(isNew).not.toBeChecked();
    expect(lastNavigationUrl()).toBe('/catalog');
    await waitFor(() => {
      expect((productsService.getAll as Mock).mock.calls.at(-1)?.[0].is_new).toBeUndefined();
    });
  });

  it('не показывает кнопку «Применить»', async () => {
    render(<CatalogPage />);

    await screen.findByRole('button', { name: 'Сбросить' });
    expect(screen.queryByRole('button', { name: 'Применить' })).not.toBeInTheDocument();
  });

  // --- Устаревший ответ при внешней навигации -------------------------------

  it('не отменяет «назад» по ordering устаревшим 404', async () => {
    let rejectStale: (reason: unknown) => void = () => {};
    const staleOrdering = new Promise<never>((_, reject) => {
      rejectStale = reject;
    });
    (productsService.getAll as Mock).mockImplementation((filters: { ordering?: string }) =>
      filters.ordering === '-created_at' ? staleOrdering : Promise.resolve(buildProductsResponse(40))
    );

    resetSearchParams('ordering=-created_at&page=2');
    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: '-created_at', page: 2 })
      );
    });
    (productsService.getAll as Mock).mockClear();
    mockReplace.mockClear();
    navigationLog.length = 0;

    // act-окружение отключаем намеренно: под act commit и passive-эффекты
    // сливаются в одну очередь, и окна между ними не существует. Здесь важно
    // именно окно: в первом render после «назад» состояние ordering ещё прежнее,
    // productFilters не менялись, и без обобщённой инвалидации requestSeq
    // прилетевший 404 считался бы актуальным и откатил бы страницу на первую.
    const actGlobal = globalThis as typeof globalThis & {
      IS_REACT_ACT_ENVIRONMENT?: boolean;
    };
    const prevActEnv = actGlobal.IS_REACT_ACT_ENVIRONMENT;
    actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      // Браузер сменил URL на предыдущую запись истории
      resetSearchParams('page=2');
      // Ререндер с новым URL — как в тесте пагинации, через безобидное локальное состояние
      screen.getByRole('button', { name: 'Список' }).click();
      await Promise.resolve();
      await Promise.resolve();

      rejectStale({ response: { status: 404 } });
      await new Promise(resolve => setTimeout(resolve, 0));

      expect(mockReplace).not.toHaveBeenCalled();
      expect(navigationLog).toEqual([]);

      await waitFor(() => {
        expect(productsService.getAll).toHaveBeenCalledWith(
          expect.objectContaining({ ordering: 'category_tree', page: 2 })
        );
      });
    } finally {
      actGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }

    // Устаревший 404 не выдернул пользователя на первую страницу
    expect(productsService.getAll).not.toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
    // Скелетон не остался висеть: за бампом requestSeq последовал запрос
    await waitFor(() => {
      expect(productSkeletonCount()).toBe(0);
    });
  });

  // --- Findings ревью: гонки снимка URL, устаревшие ответы, канонизация ------

  it('не теряет первый фильтр, когда второй меняют до обновления снимка searchParams', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);

    await settleCatalog();
    navigationLog.length = 0;
    // До commit транзишена useSearchParams отдаёт прежний снимок: вторая
    // навигация обязана достроиться к первой, а не строиться от URL до неё.
    setDeferNavigation(true);

    await user.click(screen.getByLabelText('Nike'));
    await user.selectOptions(orderingSelect(), '-created_at');

    expect(lastNavigationUrl()).toBe('/catalog?brand=nike&ordering=-created_at');

    // Снимок догнал наши записи — дальше база снова берётся из него
    await act(async () => {
      flushDeferredNavigation();
    });
    setDeferNavigation(false);
  });

  it('отменяет ожидающий debounce цены при сбросе фильтров', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);
    await settleCatalog();

    // Первый сброс приводит priceRange к константе умолчаний: со второго раза
    // setPriceRange(DEFAULT_PRICE_RANGE) не меняет идентичность объекта, эффект
    // синхронизации драфта не перезапускается — и таймер debounce остаётся жить.
    await user.click(screen.getByRole('button', { name: 'Сбросить' }));

    const [minInput] = rangeInputs();
    await act(async () => {
      fireEvent.change(minInput, { target: { value: '3000' } });
    });

    navigationLog.length = 0;
    (productsService.getAll as Mock).mockClear();

    await user.click(screen.getByRole('button', { name: 'Сбросить' }));

    // Пауза заведомо длиннее PRICE_COMMIT_DELAY_MS (300 мс)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
    });

    expect(navigationLog.some(navigation => navigation.url.includes('min_price'))).toBe(false);
    expect((minInput as HTMLInputElement).value).toBe('1');
    // Драфт, от которого пользователь ушёл, не доезжает ни до URL, ни до API
    expect(productsService.getAll).not.toHaveBeenCalledWith(
      expect.objectContaining({ min_price: 3000 })
    );
  });

  it('делает один запрос на ссылке с категорией и бейджем', async () => {
    resetSearchParams('category=obuv&is_new=true');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ category_id: 2, is_new: true })
      );
    });
    // Бейдж не должен обходить гейт по категории: промежуточного запроса
    // без category_id (дерево ещё не загружено) быть не должно
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect((productsService.getAll as Mock).mock.calls[0][0]).toHaveProperty('category_id', 2);
  });

  it('передаёт подборку is_promo=true из адреса в запрос товаров', async () => {
    resetSearchParams('is_promo=true');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ is_promo: true })
      );
    });
  });

  it('игнорирует устаревший ответ visible-categories', async () => {
    const user = userEvent.setup();
    let resolveStale: (ids: number[]) => void = () => {};
    let call = 0;
    (categoriesService.getVisibleCategories as Mock).mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return new Promise<number[]>(resolve => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve([1, 2, 3]);
    });

    render(<CatalogPage />);

    await settleCatalog();
    await user.selectOptions(orderingSelect(), '-created_at');

    await waitFor(() => {
      expect(categoriesService.getVisibleCategories).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByText('Обувь')).toBeInTheDocument();
    });

    // Ответ по прежним фильтрам приходит последним — сайдбар он менять не вправе
    await act(async () => {
      resolveStale([1]);
    });

    expect(screen.getByText('Обувь')).toBeInTheDocument();
  });

  it('игнорирует устаревший ответ visible-brands', async () => {
    const user = userEvent.setup();
    let resolveStale: (ids: number[]) => void = () => {};
    let call = 0;
    (brandsService.getVisibleBrands as Mock).mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return new Promise<number[]>(resolve => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve([1, 2]);
    });

    render(<CatalogPage />);

    await settleCatalog();
    await user.selectOptions(orderingSelect(), '-created_at');

    await waitFor(() => {
      expect(brandsService.getVisibleBrands).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(screen.getByLabelText('Adidas')).toBeInTheDocument();
    });

    await act(async () => {
      resolveStale([1]);
    });

    expect(screen.getByLabelText('Adidas')).toBeInTheDocument();
  });

  it('вычищает неизвестный бренд из URL, когда справочник брендов пуст', async () => {
    (brandsService.getAll as Mock).mockResolvedValue([]);
    resetSearchParams('brand=nike');

    render(<CatalogPage />);

    // Справочник загрузился успешно и пуст — сопоставить slug не с чем,
    // значит параметр в URL заведомо мусорный и остаться в нём не должен
    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
    expect(lastNavigation()?.type).toBe('replace');
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('оставляет бренд в URL, если справочник брендов не загрузился', async () => {
    (brandsService.getAll as Mock).mockRejectedValue(new Error('network'));
    resetSearchParams('brand=nike');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalled();
    });
    // Ошибка загрузки — не повод стирать валидный параметр: знать, что он
    // мусорный, страница не может
    expect(navigationLog).toEqual([]);
  });

  it('канонизирует мусорную ссылку с неизвестным брендом одной заменой', async () => {
    resetSearchParams('ordering=drop_table&min_price=abc&brand=нет-такого');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
    // Контракт: мусор вычищается ОДНИМ replace, а не по мере догрузки справочников
    expect(navigationLog).toHaveLength(1);
    expect(navigationLog[0].type).toBe('replace');
  });

  it('вычищает несуществующую категорию из URL', async () => {
    resetSearchParams('category=нет-такой');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
    expect(lastNavigation()?.type).toBe('replace');
    expect(navigationLog).toHaveLength(1);
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    expect((productsService.getAll as Mock).mock.calls[0][0]).not.toHaveProperty('category_id');
    await waitFor(() => {
      expect(productSkeletonCount()).toBe(0);
    });
  });
  it('отменяет отложенный commit цены при «назад», не менявшем диапазон', async () => {
    resetSearchParams('ordering=-created_at');

    const { rerender } = render(<CatalogPage />);
    await settleCatalog();

    const [minInput] = rangeInputs();
    await act(async () => {
      fireEvent.change(minInput, { target: { value: '3000' } });
    });

    // «Назад» на URL без ordering. Применённый priceRange при этом не меняется
    // (в обеих ссылках цена — умолчания), поэтому setPriceRange остаётся no-op,
    // эффект синхронизации драфта не перезапускается и таймер debounce переживает
    // внешнюю навигацию, если её не обнаружить отдельно.
    resetSearchParams('');
    (productsService.getAll as Mock).mockClear();
    rerender(<CatalogPage />);

    // Пауза заведомо длиннее PRICE_COMMIT_DELAY_MS (300 мс)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
    });

    expect(navigationLog.some(navigation => navigation.url.includes('min_price'))).toBe(false);
    expect(productsService.getAll).not.toHaveBeenCalledWith(
      expect.objectContaining({ min_price: 3000 })
    );
    // Драфт возвращается к применённому диапазону, а не остаётся на 3000
    expect((minInput as HTMLInputElement).value).toBe('1');
  });

  it('не отменяет debounce цены собственной навигацией другого фильтра', async () => {
    const user = userEvent.setup();

    render(<CatalogPage />);
    await settleCatalog();

    const [minInput] = rangeInputs();
    await act(async () => {
      fireEvent.change(minInput, { target: { value: '3000' } });
    });

    // Собственный push другого фильтра тоже меняет снимок searchParams, но
    // намерение пользователя по цене остаётся в силе — отменять его нельзя
    await user.click(screen.getByLabelText('Nike'));

    await waitFor(
      () => {
        expect(lastNavigationUrl()).toBe('/catalog?brand=nike&min_price=3000');
      },
      { timeout: 3000 }
    );
  });

  it('вычищает категорию из URL, когда дерево категорий успешно пустое', async () => {
    (categoriesService.getTree as Mock).mockResolvedValue([]);
    resetSearchParams('category=obuv');

    render(<CatalogPage />);

    // Успешно загруженное пустое дерево — такое же основание считать slug
    // мусорным, как и непустое: сопоставить его не с чем
    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog');
    });
    expect(lastNavigation()?.type).toBe('replace');
    expect(navigationLog).toHaveLength(1);
    await waitFor(() => {
      expect(productSkeletonCount()).toBe(0);
    });
  });

  it('оставляет категорию в URL, если дерево категорий не загрузилось', async () => {
    (categoriesService.getTree as Mock).mockRejectedValue(new Error('network'));
    resetSearchParams('category=obuv');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalled();
    });
    // Ошибка загрузки — не повод стирать валидный параметр: знать, что он
    // мусорный, страница не может
    expect(navigationLog).toEqual([]);
  });
});

describe('CatalogPage — фокус поиска из шапки', () => {
  const initialUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  const searchInput = () => screen.getByPlaceholderText('Поиск в каталоге...');

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockMatchMedia();
    resetSearchParams();
  });

  afterEach(() => {
    // Хэш адреса jsdom переживает тест — возвращаем исходный URL явно
    window.history.replaceState(null, '', initialUrl);
  });

  it('фокусирует поле при монтировании с хэшем #search', async () => {
    window.history.replaceState(null, '', '/catalog#search');

    render(<CatalogPage />);

    await waitFor(() => expect(searchInput()).toHaveFocus());
  });

  it('фокусирует поле по старому адресу ?focusSearch=true из закладок', async () => {
    resetSearchParams('focusSearch=true');

    render(<CatalogPage />);

    await waitFor(() => expect(searchInput()).toHaveFocus());
  });

  it('фокусирует поле уже смонтированного каталога по событию из шапки', async () => {
    render(<CatalogPage />);
    await waitFor(() => expect(searchInput()).toBeInTheDocument());
    await new Promise(resolve => setTimeout(resolve, 150));
    expect(searchInput()).not.toHaveFocus();

    act(() => {
      requestCatalogSearchFocus();
    });

    await waitFor(() => expect(searchInput()).toHaveFocus());
  });

  it('не фокусирует поле без хэша, параметра и события', async () => {
    render(<CatalogPage />);
    await waitFor(() => expect(searchInput()).toBeInTheDocument());

    await new Promise(resolve => setTimeout(resolve, 250));

    expect(searchInput()).not.toHaveFocus();
  });

  it('снимает подписку на событие после размонтирования', async () => {
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    const { unmount } = render(<CatalogPage />);
    await waitFor(() => expect(searchInput()).toBeInTheDocument());

    unmount();

    expect(removeSpy).toHaveBeenCalledWith('optisport:catalog-search-focus', expect.any(Function));
    removeSpy.mockRestore();
  });
});

describe('CatalogPage — первая страница выдачи с сервера', () => {
  const serverProduct = { ...mockProducts[0], id: 101, name: 'Серверный мяч', slug: 'server-ball' };
  let tokenSeq = 0;

  /** JWT с заданным exp; подпись произвольная — фронт её не проверяет */
  const accessJwt = (exp: number) => {
    const b64url = (value: string) =>
      btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp }))}.c2ln`;
  };
  const clearSessionCookies = () => {
    document.cookie = 'refreshToken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document.cookie = 'accessToken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    document.cookie = 'csrftoken=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  };

  const initialFor = (query: string, categoryId: number | null = null) => {
    const params = new URLSearchParams(query);
    tokenSeq += 1;
    return {
      key: productFiltersKey(buildInitialProductFilters(name => params.get(name), categoryId)),
      token: `token-${tokenSeq}`,
      count: 25,
      results: [serverProduct],
    };
  };

  const expectServerProductsReused = async () => {
    const productsService = await import('@/services/productsService');
    // Сайдбар по-прежнему сужается по текущим фильтрам — значит, первый запуск прошёл
    // (видимые бренды запрашиваются только в режиме «В наличии»)
    await waitFor(() => expect(categoriesService.getVisibleCategories).toHaveBeenCalled());
    expect(productsService.default.getAll).not.toHaveBeenCalled();
    expect(screen.getByText('Серверный мяч')).toBeInTheDocument();
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    resetSearchParams();
    localStorage.clear();
    clearSessionCookies();
    // Соседние блоки подменяют реализации моков, а clearAllMocks их не снимает
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation(query => ({
        matches: query === '(min-width: 1024px)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    localStorage.clear();
    clearSessionCookies();
  });

  it('рендерит серверную выдачу сразу и не запрашивает товары повторно', async () => {
    render(<CatalogPage initialProducts={initialFor('')} />);

    expect(screen.getByText('Серверный мяч')).toBeInTheDocument();
    expect(screen.getByText('Показано 1 из 25 товаров')).toBeInTheDocument();
    expect(document.querySelector('.h-64.animate-pulse')).toBeNull();

    await expectServerProductsReused();
    await waitFor(() => expect(brandsService.getVisibleBrands).toHaveBeenCalled());
    expect(document.querySelector('.h-64.animate-pulse')).toBeNull();
  });

  // Сторож согласованности: серверные фильтры строит buildInitialProductFilters,
  // клиентские — productFilters. Новый фильтр в одном месте без другого молча
  // отключил бы повторное использование — здесь это станет красным тестом.
  it.each([
    'page=2',
    'ordering=-name&min_price=1000&max_price=9000',
    'in_stock=false',
    'search=мяч',
    'is_new=true',
    'is_sale=true&is_promo=true',
    'is_hit=true&is_new=true',
  ])('ключ сервера совпадает с первым запросом клиента на ?%s', async query => {
    resetSearchParams(query);

    render(<CatalogPage initialProducts={initialFor(query)} />);

    await expectServerProductsReused();
  });

  it('ключ совпадает для категории после разрешения slug по дереву', async () => {
    resetSearchParams('category=sport');

    render(<CatalogPage initialProducts={initialFor('category=sport', 1)} />);

    await expectServerProductsReused();
  });

  it('запрашивает выдачу, если ключ фильтров не совпал с клиентским', async () => {
    const productsService = await import('@/services/productsService');

    render(<CatalogPage initialProducts={initialFor('ordering=-name')} />);

    expect(screen.getByText('Серверный мяч')).toBeInTheDocument();
    await waitFor(() => expect(productsService.default.getAll).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Nike Air Max 90')).toBeInTheDocument();
    expect(screen.queryByText('Серверный мяч')).not.toBeInTheDocument();
  });

  it.each([
    ['в localStorage', () => localStorage.setItem('refreshToken', 'stored-token')],
    ['только в cookie', () => (document.cookie = 'refreshToken=cookie-token; path=/')],
    [
      'только по действующему accessToken',
      () => (document.cookie = `accessToken=${accessJwt(Math.floor(Date.now() / 1000) + 3600)}; path=/`),
    ],
    [
      'по действующему accessToken после других cookie',
      () => {
        document.cookie = 'csrftoken=csrf-value; path=/';
        document.cookie = `accessToken=${accessJwt(Math.floor(Date.now() / 1000) + 3600)}; path=/`;
      },
    ],
  ])(
    'запрашивает выдачу при сохранённой сессии %s: серверная получена анонимно',
    async (_, arrange) => {
      const productsService = await import('@/services/productsService');
      arrange();

      render(<CatalogPage initialProducts={initialFor('')} />);

      await waitFor(() => expect(productsService.default.getAll).toHaveBeenCalledTimes(1));
      expect(await screen.findByText('Nike Air Max 90')).toBeInTheDocument();
    }
  );

  it.each(['undefined', 'null'])(
    'cookie refreshToken=%s сессией не считается: серверная выдача остаётся',
    async garbage => {
      document.cookie = `refreshToken=${garbage}; path=/`;

      render(<CatalogPage initialProducts={initialFor('')} />);

      await expectServerProductsReused();
    }
  );

  it('просроченный accessToken без refresh token сессией не считается: серверная выдача остаётся', async () => {
    document.cookie = `accessToken=${accessJwt(Math.floor(Date.now() / 1000) - 60)}; path=/`;

    render(<CatalogPage initialProducts={initialFor('')} />);

    await expectServerProductsReused();
  });

  it('после перемонтирования с той же выдачей («назад» из кэша роутера) запрашивает свежую', async () => {
    const productsService = await import('@/services/productsService');
    const initial = initialFor('');

    const { unmount } = render(<CatalogPage initialProducts={initial} />);
    await expectServerProductsReused();
    unmount();

    render(<CatalogPage initialProducts={initial} />);

    await waitFor(() => expect(productsService.default.getAll).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Nike Air Max 90')).toBeInTheDocument();
  });

  it('после смены фильтра грузит выдачу клиентом, как раньше', async () => {
    const productsService = await import('@/services/productsService');

    render(<CatalogPage initialProducts={initialFor('')} />);
    await expectServerProductsReused();

    fireEvent.change(screen.getByDisplayValue('По категориям'), {
      target: { value: '-created_at' },
    });

    await waitFor(() =>
      expect(productsService.default.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ ordering: '-created_at', page: 1 })
      )
    );
    expect(await screen.findByText('Nike Air Max 90')).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// H1 каталога: текст, определённый сервером (аудит 28.09.2026 — «Нет H1»)
// ---------------------------------------------------------------------------

describe('CatalogPage — H1 с текстом от сервера', () => {
  /** Досылает дерево категорий: до этого клиентская загрузка висит, как при рендере на сервере */
  let resolveTree: (tree: unknown) => void;

  const h1 = () => screen.getByRole('heading', { level: 1 });

  /** Тексты H1 на каждом коммите React (подряд идущие повторы схлопнуты) */
  const recordHeadings = () => {
    const texts: string[] = [];
    const onRender = () => {
      const text = document.querySelector('h1')?.textContent ?? '';
      if (texts.at(-1) !== text) texts.push(text);
    };
    return { texts, onRender };
  };

  const loadTree = async (tree: unknown = filterTree) => {
    await act(async () => {
      resolveTree(tree);
    });
    await waitFor(() => expect(categoriesService.getVisibleCategories).toHaveBeenCalled());
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(buildProductsResponse(40));
    (categoriesService.getTree as Mock).mockImplementation(
      () =>
        new Promise(resolve => {
          resolveTree = resolve;
        })
    );
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1, 2, 3, 4]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
  });

  it.each(['Туризм', 'Каталог'])(
    'до загрузки дерева H1 сразу содержит «%s» без скелетона',
    heading => {
      render(<CatalogPage initialHeading={heading} />);

      expect(h1().textContent).toBe(heading);
      expect(h1().querySelector('.animate-pulse')).toBeNull();
    }
  );

  it('серверный HTML содержит ровно один H1 с текстом, а не скелетон', () => {
    const html = renderToString(<CatalogPage initialHeading="Туризм" />);

    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Туризм<\/h1>/);
  });

  it('без текста от сервера в H1 остаётся скелетон, как раньше', () => {
    render(<CatalogPage initialHeading={null} />);

    expect(h1().querySelector('.animate-pulse')).toBeInTheDocument();
    expect(h1().textContent).toBe('');
  });

  it('не показывает промежуточный текст, пока подпись категории догоняет адрес', async () => {
    resetSearchParams('category=sport');
    const { texts, onRender } = recordHeadings();

    render(
      <Profiler id="catalog" onRender={onRender}>
        <CatalogPage initialHeading="Спорт" />
      </Profiler>
    );
    await loadTree();

    // Дерево → activeCategoryId → подпись приходят разными коммитами; H1 на каждом — «Спорт»,
    // без «Каталог» и пустой строки
    expect(texts).toEqual(['Спорт']);
  });

  it.each([
    ['без категории в адресе', '', 'Каталог'],
    ['с несуществующей категорией', 'category=нет-такой', 'Каталог'],
  ])('H1 остаётся «Каталог» после загрузки дерева %s', async (_, query, heading) => {
    resetSearchParams(query);
    const { texts, onRender } = recordHeadings();

    render(
      <Profiler id="catalog" onRender={onRender}>
        <CatalogPage initialHeading={heading} />
      </Profiler>
    );
    await loadTree();

    expect(texts).toEqual([heading]);
  });

  it('после ошибки загрузки дерева H1 переходит на «Каталог», как раньше', async () => {
    resetSearchParams('category=sport');
    (categoriesService.getTree as Mock).mockRejectedValueOnce(new Error('network'));

    render(<CatalogPage initialHeading="Спорт" />);

    await waitFor(() => expect(h1().textContent).toBe('Каталог'));
  });

  it('после сброса H1 следует за выбором категории в сайдбаре, а не за текстом сервера', async () => {
    const user = userEvent.setup();
    resetSearchParams('category=sport');

    render(<CatalogPage initialHeading="Спорт" />);
    await loadTree();

    await user.click(screen.getByText('Обувь'));

    await waitFor(() => expect(h1().textContent).toBe('Обувь'));
  });
  it('не показывает текст сервера для другой категории, если адрес сменился до загрузки дерева', async () => {
    resetSearchParams('category=sport');
    const { texts, onRender } = recordHeadings();
    // Каждый вызов — новый элемент: с тем же объектом React пропустил бы повторный рендер
    const page = () => (
      <Profiler id="catalog" onRender={onRender}>
        <CatalogPage initialHeading="Спорт" />
      </Profiler>
    );
    const { rerender } = render(page());
    expect(h1().textContent).toBe('Спорт');

    // Ссылка из шапки или «назад»: страница остаётся смонтированной, дерево ещё грузится.
    // Считаем каждый коммит после смены адреса: чужой текст не должен мелькнуть даже на кадр
    texts.length = 0;
    resetSearchParams('category=obuv');
    rerender(page());

    expect(texts).not.toContain('Спорт');
    expect(h1().querySelector('.animate-pulse')).toBeInTheDocument();

    await loadTree();

    await waitFor(() => expect(h1().textContent).toBe('Обувь'));
    expect(texts).not.toContain('Спорт');
  });

  it('если у клиента категории из заголовка сервера нет в дереве, H1 переходит на «Каталог»', async () => {
    resetSearchParams('category=obuv');

    render(<CatalogPage initialHeading="Обувь" />);
    expect(h1().textContent).toBe('Обувь');

    // Серверное дерево из кеша Next старше клиентского: категорию успели убрать
    await loadTree([{ id: 1, name: 'Спорт', slug: 'sport', children: [] }]);

    await waitFor(() => expect(h1().textContent).toBe('Каталог'));
  });

  it('после «Каталога» с сервера H1 следует за выбором категории в сайдбаре', async () => {
    const user = userEvent.setup();

    render(<CatalogPage initialHeading="Каталог" />);
    await loadTree();

    await user.click(screen.getByText('Обувь'));

    await waitFor(() => expect(h1().textContent).toBe('Обувь'));
  });

  it.each([
    ['только направление', 'direction=ekipirovka-dlja-boksa'],
    ['направление с категорией', 'direction=ekipirovka-dlja-boksa&category=obuv'],
  ])(
    'держит H1 направления до загрузки справочника направлений (%s)',
    async (_, query) => {
      let resolveDirections: (directions: unknown) => void = () => {};
      (directionsService.getAll as Mock).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveDirections = resolve;
          })
      );
      resetSearchParams(query);
      const { texts, onRender } = recordHeadings();

      render(
        <Profiler id="catalog" onRender={onRender}>
          <CatalogPage initialHeading="Экипировка для бокса" />
        </Profiler>
      );
      // Дерево приходит раньше справочника, канонизация убирает category из адреса
      await loadTree();
      await waitFor(() =>
        expect(mockSearchParams.toString()).toBe('direction=ekipirovka-dlja-boksa')
      );

      await act(async () => {
        resolveDirections(mockDirections);
      });
      // Справочник загружен: крошки берут название из него, удержание H1 снято
      await waitFor(() =>
        expect(
          within(
            screen.getByRole('navigation', { name: 'Хлебные крошки каталога' })
          ).getByText('Экипировка для бокса')
        ).toBeInTheDocument()
      );

      // На каждом коммите — текст сервера, без скелетона и «Каталога»
      expect(texts).toEqual(['Экипировка для бокса']);
      expect(h1().querySelector('.animate-pulse')).toBeNull();
    }
  );
});

// ---------------------------------------------------------------------------
// Строка «РРЦ» в выдаче каталога: РРЦ = розничная цена из 1С, видят только B2B-роли.
// Тест отдельной карточки не ловит потерю userRole в вызывающем компоненте.
// ---------------------------------------------------------------------------
import { useAuthStore } from '@/stores/authStore';
import type { User } from '@/types/api';

describe('CatalogPage — строка «РРЦ» в обоих режимах выдачи', () => {
  const bgs322 = {
    ...mockProducts[0],
    id: 322,
    name: 'Мяч BGS322',
    slug: 'bgs322',
    retail_price: 2530,
    opt1_price: 1800,
    rrp: 2530,
  };

  const loginAs = (role: User['role']) =>
    useAuthStore.setState({
      user: {
        id: 1,
        email: `${role}@example.com`,
        first_name: '',
        last_name: '',
        phone: '',
        role,
        is_verified: true,
      },
    });

  const showList = async () => {
    await userEvent.setup().click(screen.getByRole('button', { name: 'Список' }));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockMatchMedia();
    resetSearchParams();
    // Блоки выше оставляют свои реализации (например, дерево, которое не резолвится)
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
    (productsService.getAll as Mock).mockImplementation(() =>
      Promise.resolve({ count: 1, next: null, previous: null, results: [bgs322] })
    );
  });

  afterEach(() => {
    useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
    (productsService.getAll as Mock).mockImplementation(() => Promise.resolve(mockApiResponse));
  });

  it.each(['grid', 'list'] as const)('оптовик 1 видит «РРЦ: 2 530 ₽» в режиме %s', async mode => {
    loginAs('wholesale_level1');
    render(<CatalogPage />);
    await screen.findByText('Мяч BGS322');

    if (mode === 'list') await showList();

    await waitFor(() => expect(screen.getByText(/РРЦ.*2 530/)).toBeInTheDocument());
    expect(screen.getByText('1 800 ₽')).toBeInTheDocument();
  });

  it('после выхода без навигации перезапрашивает выдачу гостем', async () => {
    loginAs('wholesale_level1');
    render(<CatalogPage />);
    await screen.findByText('Мяч BGS322');
    expect(productsService.getAll).toHaveBeenCalledTimes(1);

    (productsService.getAll as Mock).mockImplementation(() =>
      Promise.resolve({
        count: 1,
        next: null,
        previous: null,
        results: [{ ...bgs322, id: 323, name: 'Мяч для гостя' }],
      })
    );
    await act(async () => {
      await useAuthStore.getState().logout(true);
    });

    await waitFor(() => expect(productsService.getAll).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Мяч для гостя')).toBeInTheDocument();
    expect(screen.queryByText('Мяч BGS322')).not.toBeInTheDocument();
  });

  it('выход из сессии, чей профиль не загрузился, тоже перезапрашивает выдачу гостем', async () => {
    // Сессия по accessToken есть, а профиль не пришёл (сеть): выдача получена с Bearer по цене
    // роли, хотя user в сторе так и остался null
    useAuthStore.setState({ accessToken: 'access-only', isAuthenticated: true, user: null });
    render(<CatalogPage />);
    await screen.findByText('Мяч BGS322');
    expect(productsService.getAll).toHaveBeenCalledTimes(1);

    (productsService.getAll as Mock).mockImplementation(() =>
      Promise.resolve({
        count: 1,
        next: null,
        previous: null,
        results: [{ ...bgs322, id: 323, name: 'Мяч для гостя' }],
      })
    );
    await act(async () => {
      await useAuthStore.getState().logout(true);
    });

    await waitFor(() => expect(productsService.getAll).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Мяч для гостя')).toBeInTheDocument();
    expect(screen.queryByText('Мяч BGS322')).not.toBeInTheDocument();
  });

  it.each(['grid', 'list'] as const)('администратор не видит РРЦ в режиме %s', async mode => {
    loginAs('admin');
    render(<CatalogPage />);
    await screen.findByText('Мяч BGS322');

    if (mode === 'list') await showList();

    await waitFor(() => expect(screen.getAllByText('Мяч BGS322')).toHaveLength(1));
    expect(screen.queryByText(/РРЦ/)).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Направления экипировки (GH-461): строки под деревом, взаимоисключение с категорией
// ---------------------------------------------------------------------------
import directionsService from '@/services/directionsService';

const mockDirections = [
  { id: 11, name: 'Экипировка для бокса', slug: 'ekipirovka-dlja-boksa', has_stock: true },
  { id: 12, name: 'Экипировка для ММА', slug: 'ekipirovka-dlja-mma', has_stock: false },
];

describe('CatalogPage — направления экипировки', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(buildProductsResponse(40));
    (categoriesService.getTree as Mock).mockResolvedValue(filterTree);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1, 2, 3, 4]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
    (directionsService.getAll as Mock).mockResolvedValue(mockDirections);
    (directionsService.getVisibleDirections as Mock).mockResolvedValue([11, 12]);
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
    (directionsService.getAll as Mock).mockResolvedValue([]);
    (directionsService.getVisibleDirections as Mock).mockResolvedValue([]);
  });

  const directionList = () => screen.findByTestId('catalog-directions');
  const allCheckbox = () => screen.getByRole('checkbox', { name: 'Все' }) as HTMLInputElement;
  const breadcrumbs = () => screen.getByRole('navigation', { name: 'Хлебные крошки каталога' });
  const h1 = () => screen.getByRole('heading', { level: 1 });
  const lastProductsFilters = () =>
    (productsService.getAll as Mock).mock.calls.at(-1)?.[0] as Record<string, unknown>;

  it('показывает строки направлений под деревом категорий, за разделителем', async () => {
    render(<CatalogPage />);

    // До ответа visible-directions при «В наличии» строку ММА (has_stock=false) скрывает
    // has_stock; ответ API [11, 12] возвращает её
    await waitFor(async () => {
      expect(
        within(await directionList()).getByRole('button', { name: 'Экипировка для ММА' })
      ).toBeInTheDocument();
    });
    const list = await directionList();
    const categoryCard = document.getElementById('filter-categories') as HTMLElement;
    expect(categoryCard).toContainElement(list);
    expect(list.className).toContain('border-t');
    expect(within(list).getByRole('button', { name: 'Экипировка для бокса' })).toBeInTheDocument();
    // Дерево — выше строк направлений
    const tree = screen.getByText('Обувь');
    expect(tree.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('выбор направления: адрес, запрос без category_id, H1 и крошки, «Все» не отмечено', async () => {
    const user = userEvent.setup();
    render(<CatalogPage />);
    await settleCatalog();
    (productsService.getAll as Mock).mockClear();

    await user.click(
      within(await directionList()).getByRole('button', { name: 'Экипировка для бокса' })
    );

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'ekipirovka-dlja-boksa' })
      );
    });
    expect(lastProductsFilters()).not.toHaveProperty('category_id');
    expect(lastNavigationUrl()).toBe('/catalog?direction=ekipirovka-dlja-boksa');
    expect(productsService.getAll).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(h1()).toHaveTextContent('Экипировка для бокса'));
    expect(within(breadcrumbs()).getByText('Экипировка для бокса')).toBeInTheDocument();
    expect(allCheckbox().checked).toBe(false);
    expect(
      within(await directionList()).getByRole('button', { name: 'Экипировка для бокса' })
    ).toHaveAttribute('aria-current', 'true');
  });

  it('выбор категории со страницы направления убирает direction из адреса', async () => {
    const user = userEvent.setup();
    resetSearchParams('direction=ekipirovka-dlja-boksa&brand=nike');
    render(<CatalogPage />);
    await settleCatalog();

    await user.click(screen.getByText('Обувь'));

    await waitFor(() => {
      expect(lastNavigationUrl()).toBe('/catalog?brand=nike&category=obuv');
    });
    await waitFor(() => {
      expect(lastProductsFilters()).toMatchObject({ category_id: 2, brand: '1' });
    });
    expect(lastProductsFilters()).not.toHaveProperty('direction');
  });

  it('«Все» на странице направления сбрасывает и направление', async () => {
    const user = userEvent.setup();
    resetSearchParams('direction=ekipirovka-dlja-boksa');
    render(<CatalogPage />);
    await settleCatalog();
    expect(allCheckbox().checked).toBe(false);

    await user.click(allCheckbox());

    await waitFor(() => expect(lastNavigationUrl()).toBe('/catalog'));
    await waitFor(() => expect(allCheckbox().checked).toBe(true));
    expect(lastProductsFilters()).not.toHaveProperty('direction');
  });

  it('ссылка с направлением и категорией: категория уходит из адреса без ожидания дерева', async () => {
    let resolveTree: (tree: unknown) => void = () => {};
    (categoriesService.getTree as Mock).mockImplementation(
      () =>
        new Promise(resolve => {
          resolveTree = resolve;
        })
    );
    resetSearchParams('direction=ekipirovka-dlja-boksa&category=obuv');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(lastNavigation()).toEqual({
        type: 'replace',
        url: '/catalog?direction=ekipirovka-dlja-boksa',
      });
    });

    await act(async () => {
      resolveTree(filterTree);
    });
    await waitFor(() => expect(productsService.getAll).toHaveBeenCalled());
    for (const [filters] of (productsService.getAll as Mock).mock.calls) {
      expect(filters).toMatchObject({ direction: 'ekipirovka-dlja-boksa' });
      expect(filters).not.toHaveProperty('category_id');
    }
  });

  it('«Сбросить» снимает направление', async () => {
    const user = userEvent.setup();
    resetSearchParams('direction=ekipirovka-dlja-boksa&ordering=-name');
    render(<CatalogPage />);
    await settleCatalog();
    navigationLog.length = 0;

    await user.click(screen.getByRole('button', { name: 'Сбросить' }));

    await waitFor(() => expect(navigationLog).toEqual([{ type: 'push', url: '/catalog' }]));
    await waitFor(() => expect(lastProductsFilters()).not.toHaveProperty('direction'));
  });

  it('при «В наличии» до ответа API скрывает строку без has_stock', async () => {
    (directionsService.getVisibleDirections as Mock).mockImplementation(
      () => new Promise(() => {})
    );

    render(<CatalogPage />);

    const list = await directionList();
    expect(within(list).getByText('Экипировка для бокса')).toBeInTheDocument();
    expect(within(list).queryByText('Экипировка для ММА')).not.toBeInTheDocument();
  });

  it('без «В наличии» показывает все строки до ответа API', async () => {
    (directionsService.getVisibleDirections as Mock).mockImplementation(
      () => new Promise(() => {})
    );
    resetSearchParams('in_stock=false');

    render(<CatalogPage />);

    const list = await directionList();
    expect(within(list).getByText('Экипировка для ММА')).toBeInTheDocument();
  });

  it('ответ visible-directions сужает строки по текущим фильтрам', async () => {
    (directionsService.getVisibleDirections as Mock).mockResolvedValue([12]);
    resetSearchParams('in_stock=false');

    render(<CatalogPage />);

    await waitFor(async () => {
      const list = await directionList();
      expect(within(list).queryByText('Экипировка для бокса')).not.toBeInTheDocument();
      expect(within(list).getByText('Экипировка для ММА')).toBeInTheDocument();
    });
    expect(directionsService.getVisibleDirections).toHaveBeenCalledWith(
      expect.objectContaining({ ordering: 'category_tree' })
    );
  });

  it('ошибка visible-directions — показать все строки', async () => {
    (directionsService.getVisibleDirections as Mock).mockRejectedValue(new Error('500'));

    render(<CatalogPage />);

    await waitFor(async () => {
      const list = await directionList();
      expect(within(list).getByText('Экипировка для ММА')).toBeInTheDocument();
    });
  });

  it('игнорирует устаревший ответ visible-directions', async () => {
    const user = userEvent.setup();
    let resolveStale: (ids: number[]) => void = () => {};
    let call = 0;
    (directionsService.getVisibleDirections as Mock).mockImplementation(() => {
      call += 1;
      if (call === 1) {
        return new Promise<number[]>(resolve => {
          resolveStale = resolve;
        });
      }
      return Promise.resolve([11, 12]);
    });
    resetSearchParams('in_stock=false');

    render(<CatalogPage />);

    await settleCatalog();
    await user.selectOptions(orderingSelect(), '-created_at');
    await waitFor(() => {
      expect(directionsService.getVisibleDirections).toHaveBeenCalledTimes(2);
    });
    await waitFor(async () => {
      expect(within(await directionList()).getByText('Экипировка для бокса')).toBeInTheDocument();
    });

    // Ответ по прежним фильтрам приходит последним — строки он сужать не вправе
    await act(async () => {
      resolveStale([12]);
    });

    expect(within(await directionList()).getByText('Экипировка для бокса')).toBeInTheDocument();
  });

  it('неизвестное направление: «Каталог», ничего не отмечено, адрес не меняется', async () => {
    resetSearchParams('direction=net-takogo');
    (productsService.getAll as Mock).mockResolvedValue(buildProductsResponse(0));

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ direction: 'net-takogo' })
      );
    });
    await waitFor(() => expect(h1()).toHaveTextContent('Каталог'));
    const crumbs = within(breadcrumbs()).getAllByText(/./).map(node => node.textContent);
    expect(crumbs.filter(text => text !== '/')).toEqual(['Главная', 'Каталог']);
    expect(allCheckbox().checked).toBe(false);
    const list = await directionList();
    for (const row of within(list).getAllByRole('button')) {
      expect(row).not.toHaveAttribute('aria-current');
    }
    expect(navigationLog).toEqual([]);
  });

  it('пустой direction — как отсутствие параметра', async () => {
    resetSearchParams('direction=&category=obuv');

    render(<CatalogPage />);

    await waitFor(() => {
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ category_id: 2 })
      );
    });
    expect(lastProductsFilters()).not.toHaveProperty('direction');
  });
});

// ---------------------------------------------------------------------------
// GH-500: поле каталога без товарных подсказок; Enter и стирание — в каталоге
// ---------------------------------------------------------------------------
describe('CatalogPage — поиск в поле каталога (GH-500)', () => {
  const searchInput = () => screen.getByPlaceholderText('Поиск в каталоге...');
  const pushes = () => navigationLog.filter(navigation => navigation.type === 'push');
  const paramsOf = (url: string) => new URLSearchParams(queryOf(url));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(mockApiResponse);
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
  });

  it('Enter до срабатывания debounce: ровно один push на /catalog?search=…, фильтры сохранены', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    resetSearchParams('brand=nike');

    render(<CatalogPage />);
    await settleCatalog();
    navigationLog.length = 0;

    // Хвостовой пробел проверяет, что в адрес уходит обрезанный запрос.
    // Неснятый debounce отправил бы тот же «кроссовки», и updateSearchParams
    // заглушил бы его как дубль, — на уровне каталога это не видно; снятие
    // таймера по Enter проверяют тесты SearchField и SearchAutocomplete
    fireEvent.change(searchInput(), { target: { value: 'кроссовки ' } });
    fireEvent.keyDown(searchInput(), { key: 'Enter' });

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    expect(pushes()).toHaveLength(1);
    const [push] = pushes();
    expect(push.url.startsWith('/catalog?')).toBe(true);
    const params = paramsOf(push.url);
    expect(params.get('search')).toBe('кроссовки');
    expect(params.get('brand')).toBe('nike');
    // «В наличии» включена по умолчанию и в URL не пишется
    expect(params.has('in_stock')).toBe(false);
    expect(navigationLog.some(navigation => navigation.url.startsWith('/search'))).toBe(false);
  });

  it("стирание Backspace'ом до пустого поля убирает search из URL", async () => {
    resetSearchParams('brand=nike');

    render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'nike');
    await waitFor(() => expect(mockSearchParams.get('search')).toBe('nike'), { timeout: 1000 });

    await user.type(searchInput(), '{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(searchInput()).toHaveValue('');

    await waitFor(() => expect(mockSearchParams.has('search')).toBe(false), { timeout: 1000 });
    expect(mockSearchParams.get('brand')).toBe('nike');
    expect(lastNavigationUrl()).toBe('/catalog?brand=nike');
  });

  it('открытие по ссылке с ?search=: параметр при монтировании не снимается', async () => {
    resetSearchParams('search=мяч');

    render(<CatalogPage />);
    await settleCatalog();

    // Дольше debounce поля — подставленный из адреса текст «мяч» (GH-506) debounce
    // поля отправит, но guard в SearchAutocomplete.handleSearch не передаст
    // уже применённый запрос в onSearch каталога: search не снимается и не пушится
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
    });

    expect(mockSearchParams.get('search')).toBe('мяч');
    expect(navigationLog.some(navigation => !paramsOf(navigation.url).has('search'))).toBe(false);
    expect(productsService.getAll).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: 'мяч' })
    );
  });
});

// ---------------------------------------------------------------------------
// GH-505: товарные подсказки поля — первые товары той же выдачи, что и сетка
// ---------------------------------------------------------------------------
describe('CatalogPage — товарные подсказки поиска (GH-505)', () => {
  const searchInput = () => screen.getByPlaceholderText('Поиск в каталоге...');
  const searchRegion = () => screen.getByRole('search');
  const suggestionNames = () =>
    within(searchRegion())
      .queryAllByRole('option')
      .map(option => option.querySelector('span')?.textContent);
  const suggestionsSkeleton = () =>
    within(searchRegion()).queryByRole('status', { name: 'Загрузка результатов' });

  const makeProduct = (id: number, name: string, retailPrice = 1000) => ({
    ...mockProducts[0],
    id,
    name,
    slug: `product-${id}`,
    retail_price: retailPrice,
  });

  /** Выдача из `names.length` товаров; count больше — есть вторая страница */
  const makeResponse = (names: string[], count = names.length) => ({
    count,
    next: null,
    previous: null,
    results: names.map((name, index) => makeProduct(100 + index, name)),
  });

  const IN_STOCK_NAMES = ['Коньки 1', 'Коньки 2', 'Коньки 3', 'Коньки 4', 'Коньки 5', 'Коньки 6'];
  const ALL_STOCK_NAMES = ['Без остатка 1', 'Без остатка 2', 'Без остатка 3'];

  /** search + in_stock → IN_STOCK_NAMES, search без in_stock → ALL_STOCK_NAMES */
  const mockSearchResponses = () => {
    (productsService.getAll as Mock).mockImplementation(
      (filters: { search?: string; in_stock?: boolean }) => {
        if (!filters.search) return Promise.resolve(mockApiResponse);
        return Promise.resolve(
          filters.in_stock ? makeResponse(IN_STOCK_NAMES, 40) : makeResponse(ALL_STOCK_NAMES)
        );
      }
    );
  };

  const searchCalls = (search: string) =>
    (productsService.getAll as Mock).mock.calls.filter(
      ([filters]) => (filters as { search?: string }).search === search
    );

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(mockApiResponse);
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
    (productsService.getAll as Mock).mockImplementation(() => Promise.resolve(mockApiResponse));
  });

  it('«В наличии» включена: подсказки — первые 5 товаров ответа getAll с in_stock, один запрос', async () => {
    mockSearchResponses();
    render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'коньки');

    await waitFor(() => expect(suggestionNames()).toEqual(IN_STOCK_NAMES.slice(0, 5)), {
      timeout: 1500,
    });
    // Цена — как в карточке сетки для гостя: розница
    expect(within(searchRegion()).getAllByRole('option')[0]).toHaveTextContent(/1\s000\s₽/);

    const calls = searchCalls('коньки');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual(expect.objectContaining({ search: 'коньки', in_stock: true }));
    // Других запросов с поиском (по недонабранному тексту) нет
    expect(
      (productsService.getAll as Mock).mock.calls.filter(([filters]) => filters.search)
    ).toHaveLength(1);
  });

  it('галочка «В наличии» снята: подсказки — из выдачи без in_stock', async () => {
    mockSearchResponses();
    resetSearchParams('in_stock=false');
    render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'коньки');

    await waitFor(() => expect(suggestionNames()).toEqual(ALL_STOCK_NAMES), { timeout: 1500 });
    expect(searchCalls('коньки')[0][0]).not.toHaveProperty('in_stock');
  });

  it('до ответа выдачи: скелетон и ни одного товара прошлой выдачи', async () => {
    let resolveSecond: (value: ReturnType<typeof makeResponse>) => void = () => {};
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) => {
      if (filters.search === 'коньки') return Promise.resolve(makeResponse(IN_STOCK_NAMES));
      if (filters.search === 'мячи') {
        return new Promise(resolve => {
          resolveSecond = resolve;
        });
      }
      return Promise.resolve(mockApiResponse);
    });
    render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'коньки');
    await waitFor(() => expect(suggestionNames()).toEqual(IN_STOCK_NAMES.slice(0, 5)), {
      timeout: 1500,
    });

    await user.clear(searchInput());
    await user.type(searchInput(), 'мячи');
    await waitFor(() => expect(searchCalls('мячи')).toHaveLength(1), { timeout: 1500 });

    expect(suggestionsSkeleton()).toBeInTheDocument();
    expect(suggestionNames()).toEqual([]);

    await act(async () => {
      resolveSecond(makeResponse(['Мяч 1', 'Мяч 2']));
    });

    await waitFor(() => expect(suggestionNames()).toEqual(['Мяч 1', 'Мяч 2']));
    expect(suggestionsSkeleton()).not.toBeInTheDocument();
  });

  it('«назад»/«вперёд» при открытом списке: товаров прошлой выдачи нет, после ответа — новые', async () => {
    let resolveBack: (value: ReturnType<typeof makeResponse>) => void = () => {};
    (productsService.getAll as Mock).mockImplementation(
      (filters: { search?: string; in_stock?: boolean }) => {
        if (filters.search !== 'коньки') return Promise.resolve(mockApiResponse);
        if (filters.in_stock) return Promise.resolve(makeResponse(IN_STOCK_NAMES));
        return new Promise(resolve => {
          resolveBack = resolve;
        });
      }
    );
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'коньки');
    await waitFor(() => expect(suggestionNames()).toEqual(IN_STOCK_NAMES.slice(0, 5)), {
      timeout: 1500,
    });

    // Кнопка «назад»: URL сменился без клика по странице, список остался открытым
    resetSearchParams('search=коньки&in_stock=false');
    rerender(<CatalogPage />);

    await waitFor(() =>
      expect(searchCalls('коньки').some(([filters]) => !('in_stock' in filters))).toBe(true)
    );
    expect(suggestionNames()).toEqual([]);
    expect(suggestionsSkeleton()).toBeInTheDocument();

    await act(async () => {
      resolveBack(makeResponse(ALL_STOCK_NAMES));
    });

    await waitFor(() => expect(suggestionNames()).toEqual(ALL_STOCK_NAMES));
    expect(suggestionsSkeleton()).not.toBeInTheDocument();
  });

  it('ошибка выдачи после успешной: ни списка, ни скелетона', async () => {
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) => {
      if (filters.search === 'коньки') return Promise.resolve(makeResponse(IN_STOCK_NAMES));
      if (filters.search === 'коньки 2') return Promise.reject(new Error('network'));
      return Promise.resolve(mockApiResponse);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'коньки');
    await waitFor(() => expect(suggestionNames()).toHaveLength(5), { timeout: 1500 });

    await user.type(searchInput(), ' 2');
    await screen.findByText('Не удалось загрузить товары', undefined, { timeout: 1500 });

    expect(suggestionNames()).toEqual([]);
    expect(suggestionsSkeleton()).not.toBeInTheDocument();
    consoleError.mockRestore();
  });

  it('оптовик: цена в подсказке — цена роли, как в карточке сетки, а не розница', async () => {
    const wholesaleProduct = {
      ...makeProduct(300, 'Мяч оптовый', 2530),
      opt1_price: 1800,
    };
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) =>
      Promise.resolve(
        filters.search
          ? { count: 1, next: null, previous: null, results: [wholesaleProduct] }
          : mockApiResponse
      )
    );
    useAuthStore.setState({
      user: {
        id: 1,
        email: 'wholesale_level1@example.com',
        first_name: '',
        last_name: '',
        phone: '',
        role: 'wholesale_level1',
        is_verified: true,
      },
    });

    try {
      render(<CatalogPage />);
      await settleCatalog();

      const user = userEvent.setup();
      await user.type(searchInput(), 'мяч');

      await waitFor(() => expect(suggestionNames()).toEqual(['Мяч оптовый']), { timeout: 1500 });
      const option = within(searchRegion()).getByRole('option');
      expect(option).toHaveTextContent(/1\s800\s₽/);
      expect(option).not.toHaveTextContent(/2\s530/);
    } finally {
      useAuthStore.setState({ user: null, accessToken: null, isAuthenticated: false });
    }
  });

  it('серверная выдача: до ответа по поиску — скелетон, ни одного серверного товара', async () => {
    const serverProduct = makeProduct(201, 'Серверный мяч');
    const initialProducts = {
      key: productFiltersKey(buildInitialProductFilters(() => null, null)),
      token: 'gh-505-server-products',
      count: 1,
      results: [serverProduct],
    };
    let resolveSearch: (value: ReturnType<typeof makeResponse>) => void = () => {};
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) => {
      if (filters.search === 'мяч') {
        return new Promise(resolve => {
          resolveSearch = resolve;
        });
      }
      return Promise.resolve({ count: 1, next: null, previous: null, results: [serverProduct] });
    });

    render(<CatalogPage initialProducts={initialProducts} />);
    expect(screen.getByText('Серверный мяч')).toBeInTheDocument();
    await screen.findByLabelText('Nike');

    const user = userEvent.setup();
    await user.type(searchInput(), 'мяч');
    await waitFor(() => expect(searchCalls('мяч')).toHaveLength(1), { timeout: 1500 });

    expect(suggestionsSkeleton()).toBeInTheDocument();
    expect(suggestionNames()).toEqual([]);

    await act(async () => {
      resolveSearch(makeResponse(['Мяч новый 1', 'Мяч новый 2']));
    });

    await waitFor(() => expect(suggestionNames()).toEqual(['Мяч новый 1', 'Мяч новый 2']));
    expect(suggestionsSkeleton()).not.toBeInTheDocument();
  });

  it('страница 2: в поле текст поиска, товарного списка нет', async () => {
    mockSearchResponses();
    render(<CatalogPage />);
    await settleCatalog();

    const user = userEvent.setup();
    await user.type(searchInput(), 'коньки');
    await waitFor(() => expect(suggestionNames()).toHaveLength(5), { timeout: 1500 });

    // Клик по пагинации закрывает список (mousedown вне поля)
    await user.click(await screen.findByRole('button', { name: 'Страница 2' }));
    await waitFor(() =>
      expect(productsService.getAll).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: 'коньки', page: 2 })
      )
    );
    expect(suggestionNames()).toEqual([]);

    // Ввод снова открывает список, текст возвращается к применённому поиску:
    // debounce повтор не шлёт, страница остаётся второй
    await user.type(searchInput(), 'x');
    await user.type(searchInput(), '{Backspace}');
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
    });

    expect(searchInput()).toHaveValue('коньки');
    expect(productsService.getAll).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: 'коньки', page: 2 })
    );
    expect(suggestionNames()).toEqual([]);
    expect(suggestionsSkeleton()).not.toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// GH-506: строка «Найдено N товаров» над полем поиска — один постоянный узел
// role="status"; число только при выдаче по текущим фильтрам, иначе «Ищем…».
// Вёрстку (ширину, усечение, отсутствие сдвига) jsdom не воспроизводит —
// здесь закреплён контракт разметки
// ---------------------------------------------------------------------------
describe('CatalogPage — строка результатов поиска над полем (GH-506)', () => {
  const searchInput = () => screen.getByPlaceholderText('Поиск в каталоге...');
  // Не getByRole('status'): пока грузятся подсказки, SearchField показывает свой status
  const resultsLine = () => screen.getByTestId('catalog-search-results');

  /** Ввод в поле и прохождение debounce 300 мс фейковыми таймерами */
  const typeQuery = (value: string) => {
    fireEvent.change(searchInput(), { target: { value } });
    act(() => {
      vi.advanceTimersByTime(400);
    });
  };

  const makeResponse = (count: number) => ({
    count,
    next: null,
    previous: null,
    results: mockProducts,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(mockApiResponse);
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
    (productsService.getAll as Mock).mockImplementation(() => Promise.resolve(mockApiResponse));
  });

  it('до ввода: узел есть, пуст, role="status" и aria-live="polite"', async () => {
    render(<CatalogPage />);
    await settleCatalog();

    const line = resultsLine();
    expect(line).toHaveTextContent(/^$/);
    expect(line).toHaveAttribute('role', 'status');
    expect(line).toHaveAttribute('aria-live', 'polite');
    expect(line).not.toHaveAttribute('title');
    // Высота строки зарезервирована и при пустом поиске — поле не прыгает
    expect(line).toHaveClass('h-5');
  });

  it('запрос из одного символа: строка пуста', async () => {
    // Через поле короткий запрос не дойдёт: SearchField не зовёт onSearch при длине
    // < minLength. Из адреса searchQuery = 'n' попадает, а searchFilter пуст
    resetSearchParams('search=n');
    render(<CatalogPage />);
    await settleCatalog();

    expect(resultsLine()).toHaveTextContent(/^$/);
    expect(resultsLine()).not.toHaveAttribute('title');
  });

  it('один товар: «Найдено 1 товар по запросу «…»»', async () => {
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) =>
      Promise.resolve(filters.search === 'nike' ? makeResponse(1) : mockApiResponse)
    );
    render(<CatalogPage />);
    await settleCatalog();

    typeQuery('nike');

    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent(/^Найдено 1 товар по запросу «nike»$/)
    );
  });

  it('ссылка с поиском без категории: в серверном HTML сразу «Найдено», не «Ищем…»', () => {
    const query = 'search=nike';
    resetSearchParams(query);
    const params = new URLSearchParams(query);
    const initialProducts = {
      key: productFiltersKey(buildInitialProductFilters(name => params.get(name), null)),
      token: 'gh-506-search-only',
      count: 12,
      results: mockProducts,
    };

    const html = renderToString(<CatalogPage initialProducts={initialProducts} />);
    expect(html).toMatch(
      /data-testid="catalog-search-results"[^>]*>Найдено 12 товаров по запросу «nike»<\/span>/
    );
    expect(html).not.toContain('Ищем…');
  });

  it('ссылка с категорией и поиском: «Ищем…» в серверном HTML, после дерева — «Найдено»', async () => {
    const query = 'category=sport&search=nike';
    resetSearchParams(query);
    const params = new URLSearchParams(query);
    const initialProducts = {
      key: productFiltersKey(buildInitialProductFilters(name => params.get(name), 1)),
      token: 'gh-506-category-search',
      count: 12,
      results: mockProducts,
    };

    // Клиент стартует с activeCategoryId = null, а ключ сервера уже с category_id
    const html = renderToString(<CatalogPage initialProducts={initialProducts} />);
    expect(html).toMatch(/data-testid="catalog-search-results"[^>]*>Ищем…<\/span>/);

    render(<CatalogPage initialProducts={initialProducts} />);

    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 12 товаров по запросу «nike»')
    );
  });

  it('строка стоит в DOM перед полем поиска', async () => {
    render(<CatalogPage />);
    await settleCatalog();

    expect(
      resultsLine().compareDocumentPosition(searchInput()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('длинный запрос: строка усекается (truncate), title равен тексту', async () => {
    const longQuery = 'Бинты BoyBo хлопок-эластан, Светло-зелёный, BB2002-60 '.repeat(3).trim();
    render(<CatalogPage />);
    await settleCatalog();

    typeQuery(longQuery);

    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent(`Найдено 2 товара по запросу «${longQuery}»`)
    );
    const line = resultsLine();
    expect(line).toHaveClass('truncate');
    expect(line).toHaveAttribute('title', line.textContent ?? '');
    // min-w-0 не даёт длинной строке распереть колонку 1fr грида на lg
    expect(line.closest('[role="search"]')).toHaveClass('min-w-0');
  });

  it('смена сортировки при активном поиске: «Ищем…», затем «Найдено …»', async () => {
    let resolveSorted: (value: ReturnType<typeof makeResponse>) => void = () => {};
    (productsService.getAll as Mock).mockImplementation(
      (filters: { search?: string; ordering?: string }) => {
        if (filters.search !== 'nike') return Promise.resolve(mockApiResponse);
        if (filters.ordering === '-created_at') {
          return new Promise(resolve => {
            resolveSorted = resolve;
          });
        }
        return Promise.resolve(makeResponse(12));
      }
    );
    render(<CatalogPage />);
    await settleCatalog();

    typeQuery('nike');
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 12 товаров по запросу «nike»')
    );

    fireEvent.change(orderingSelect(), { target: { value: '-created_at' } });
    await waitFor(() =>
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'nike', ordering: '-created_at' })
      )
    );

    expect(resultsLine()).toHaveTextContent(/^Ищем…$/);

    await act(async () => {
      resolveSorted(makeResponse(12));
    });

    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 12 товаров по запросу «nike»')
    );
  });

  it('тот же DOM-узел при появлении текста и после «Сбросить»; после сброса пуст', async () => {
    render(<CatalogPage />);
    await settleCatalog();
    const initialNode = resultsLine();

    typeQuery('nike');
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 2 товара по запросу «nike»')
    );
    expect(resultsLine()).toBe(initialNode);

    fireEvent.click(screen.getByText('Сбросить'));

    await waitFor(() => expect(resultsLine()).toHaveTextContent(/^$/));
    expect(resultsLine()).toBe(initialNode);
    expect(resultsLine()).not.toHaveAttribute('title');
  });

  it('ответ в пути: «Ищем…» вместо старого числа, после ответа — новое число', async () => {
    let resolvePuma: (value: ReturnType<typeof makeResponse>) => void = () => {};
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) => {
      if (filters.search === 'nike') return Promise.resolve(makeResponse(12));
      if (filters.search === 'puma') {
        return new Promise(resolve => {
          resolvePuma = resolve;
        });
      }
      return Promise.resolve(mockApiResponse);
    });
    render(<CatalogPage />);
    await settleCatalog();

    typeQuery('nike');
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 12 товаров по запросу «nike»')
    );

    typeQuery('puma');
    await waitFor(() =>
      expect(productsService.getAll).toHaveBeenCalledWith(
        expect.objectContaining({ search: 'puma' })
      )
    );

    expect(resultsLine()).toHaveTextContent(/^Ищем…$/);
    expect(resultsLine()).not.toHaveTextContent(/Найдено/);

    await act(async () => {
      resolvePuma(makeResponse(3));
    });

    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 3 товара по запросу «puma»')
    );
  });

  it('ошибка загрузки выдачи: строка пуста', async () => {
    (productsService.getAll as Mock).mockImplementation((filters: { search?: string }) =>
      filters.search === 'puma'
        ? Promise.reject(new Error('network'))
        : Promise.resolve(mockApiResponse)
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<CatalogPage />);
      await settleCatalog();

      typeQuery('puma');
      await screen.findByText('Не удалось загрузить товары');

      expect(resultsLine()).toHaveTextContent(/^$/);
      expect(resultsLine()).not.toHaveAttribute('title');
    } finally {
      consoleError.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// GH-506 (доработка): поле поиска показывает применённый запрос — после F5,
// «назад»/«вперёд», «Сбросить» и ссылки «Поиск» в шапке. Подстановка текста
// не применяет поиск повторно: страница, URL и история не меняются
// ---------------------------------------------------------------------------
describe('CatalogPage — поле поиска показывает применённый запрос (GH-506)', () => {
  const searchInput = () => screen.getByPlaceholderText('Поиск в каталоге...');
  const resultsLine = () => screen.getByTestId('catalog-search-results');
  const lengthWarning = () => screen.queryByText(/введите минимум 2 символа/i);

  /** Дольше debounce поля (300 мс): отложенный onSearch успел бы сработать */
  const flushDebounce = () => {
    act(() => {
      vi.advanceTimersByTime(400);
    });
  };

  const lastGetAllFilters = () =>
    (productsService.getAll as Mock).mock.calls.at(-1)?.[0] as
      | { search?: string; page?: number }
      | undefined;

  /** count больше одной страницы: ?page=3 существует */
  const manyProducts = { count: 100, next: null, previous: null, results: mockProducts };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockMatchMedia();
    enableRouterNavigation();
    resetSearchParams();
    (productsService.getAll as Mock).mockResolvedValue(mockApiResponse);
    (categoriesService.getTree as Mock).mockResolvedValue(mockCategories);
    (categoriesService.getVisibleCategories as Mock).mockResolvedValue([1]);
    (brandsService.getAll as Mock).mockResolvedValue(mockBrands);
    (brandsService.getVisibleBrands as Mock).mockResolvedValue([1, 2]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  afterAll(() => {
    restoreRouterMocks();
    resetSearchParams();
    (productsService.getAll as Mock).mockImplementation(() => Promise.resolve(mockApiResponse));
  });

  it('загрузка с ?search=nike: в поле «nike», строка «Найдено…», повторного применения нет', async () => {
    resetSearchParams('search=nike');
    render(<CatalogPage />);

    // С первого рендера, без мигания пустым полем
    expect(searchInput()).toHaveValue('nike');
    await settleCatalog();
    flushDebounce();

    expect(searchInput()).toHaveValue('nike');
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 2 товара по запросу «nike»')
    );
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('F5 на ?search=nike&page=3: поле «nike», страница 3, URL не меняется', async () => {
    (productsService.getAll as Mock).mockResolvedValue(manyProducts);
    resetSearchParams('search=nike&page=3');
    render(<CatalogPage />);
    await settleCatalog();
    flushDebounce();
    flushDebounce();

    expect(searchInput()).toHaveValue('nike');
    expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nike', page: 3 }));
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('загрузка без search: поле пустое, строки нет', async () => {
    render(<CatalogPage />);
    await settleCatalog();
    flushDebounce();

    expect(searchInput()).toHaveValue('');
    expect(resultsLine()).toHaveTextContent(/^$/);
    expect(lastGetAllFilters()).not.toHaveProperty('search');
    expect(navigationLog).toEqual([]);
  });

  it.each([
    ['search=n', 'n'],
    ['search=%20%20', '  '],
  ])(
    'пограничный адрес ?%s: поле с этим текстом, строки нет, сетка без фильтра',
    async (query, fieldValue) => {
      resetSearchParams(query);
      render(<CatalogPage />);
      await settleCatalog();
      flushDebounce();

      expect(searchInput()).toHaveValue(fieldValue);
      expect(resultsLine()).toHaveTextContent(/^$/);
      expect(lastGetAllFilters()).not.toHaveProperty('search');
      expect(navigationLog).toEqual([]);
    }
  );

  it('пробелы в URL (?search=%20nike%20): в поле « nike », повторного применения нет', async () => {
    resetSearchParams('search=%20nike%20');
    render(<CatalogPage />);
    await settleCatalog();
    flushDebounce();

    expect(searchInput()).toHaveValue(' nike ');
    expect(mockPush).not.toHaveBeenCalled();
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('«назад» между запросами: поле, строка и сетка следуют адресу', async () => {
    resetSearchParams('search=nike');
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();

    fireEvent.change(searchInput(), { target: { value: 'puma' } });
    flushDebounce();
    await waitFor(() => expect(mockSearchParams.get('search')).toBe('puma'));
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 2 товара по запросу «puma»')
    );

    // Кнопка «назад»
    resetSearchParams('search=nike');
    rerender(<CatalogPage />);

    expect(searchInput()).toHaveValue('nike');
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 2 товара по запросу «nike»')
    );
    expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nike' }));
    flushDebounce();
    expect(navigationLog).toEqual([]);
  });

  it('«назад» на адрес без search: поле и строка пустые, сетка без поиска', async () => {
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();

    fireEvent.change(searchInput(), { target: { value: 'nike' } });
    flushDebounce();
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 2 товара по запросу «nike»')
    );

    resetSearchParams();
    rerender(<CatalogPage />);

    expect(searchInput()).toHaveValue('');
    await waitFor(() => expect(resultsLine()).toHaveTextContent(/^$/));
    await waitFor(() => expect(lastGetAllFilters()).not.toHaveProperty('search'));
    flushDebounce();
    expect(navigationLog).toEqual([]);
  });

  it('«назад» с ?search=puma на ?search=nike&page=3: поле «nike», страница 3 не сброшена', async () => {
    (productsService.getAll as Mock).mockResolvedValue(manyProducts);
    resetSearchParams('search=puma');
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();
    flushDebounce();

    resetSearchParams('search=nike&page=3');
    rerender(<CatalogPage />);
    expect(searchInput()).toHaveValue('nike');

    await waitFor(() =>
      expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nike', page: 3 }))
    );
    flushDebounce();
    flushDebounce();

    expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nike', page: 3 }));
    expect(navigationLog).toEqual([]);
  });

  it('«назад» после стирания до «n»: поле пустое, предупреждения о длине нет', async () => {
    resetSearchParams('search=nike');
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();

    fireEvent.change(searchInput(), { target: { value: 'n' } });
    expect(lengthWarning()).toBeInTheDocument();

    resetSearchParams();
    rerender(<CatalogPage />);

    expect(searchInput()).toHaveValue('');
    expect(lengthWarning()).not.toBeInTheDocument();
  });

  it('«Сбросить» очищает поле вместе со строкой и поиском', async () => {
    resetSearchParams('search=nike');
    render(<CatalogPage />);
    await settleCatalog();

    fireEvent.click(screen.getByText('Сбросить'));

    expect(searchInput()).toHaveValue('');
    await waitFor(() => expect(resultsLine()).toHaveTextContent(/^$/));
    expect(mockSearchParams.has('search')).toBe(false);
    await waitFor(() => expect(lastGetAllFilters()).not.toHaveProperty('search'));
  });

  it('стёр до «n», «Сбросить»: поле пустое, предупреждения о длине нет', async () => {
    resetSearchParams('search=nike');
    render(<CatalogPage />);
    await settleCatalog();

    fireEvent.change(searchInput(), { target: { value: 'n' } });
    expect(lengthWarning()).toBeInTheDocument();

    fireEvent.click(screen.getByText('Сбросить'));

    expect(searchInput()).toHaveValue('');
    expect(lengthWarning()).not.toBeInTheDocument();
  });

  it('ссылка «Поиск» в шапке на ?search=nike: поиск снят, поле пустое и в фокусе', async () => {
    resetSearchParams('search=nike');
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();

    // Переход на /catalog#search: событие фокуса из onClick ссылки и новый адрес
    act(() => {
      requestCatalogSearchFocus();
    });
    resetSearchParams();
    rerender(<CatalogPage />);

    expect(searchInput()).toHaveValue('');
    await waitFor(() => expect(searchInput()).toHaveFocus());
    await waitFor(() => expect(resultsLine()).toHaveTextContent(/^$/));
    await waitFor(() => expect(lastGetAllFilters()).not.toHaveProperty('search'));
  });

  it('× над неприменённым текстом на ?page=3: поле пустое, страница 3, URL не меняется', async () => {
    (productsService.getAll as Mock).mockResolvedValue(manyProducts);
    resetSearchParams('page=3');
    render(<CatalogPage />);
    await settleCatalog();

    fireEvent.change(searchInput(), { target: { value: 'n' } });
    fireEvent.click(screen.getByLabelText('Очистить поиск'));
    flushDebounce();

    expect(searchInput()).toHaveValue('');
    expect(lastGetAllFilters()).toEqual(expect.objectContaining({ page: 3 }));
    expect(navigationLog).toEqual([]);
  });

  it('ввод поверх: стёр «nike» до «n» — поле «n», применённый поиск «nike» не меняется', async () => {
    resetSearchParams('search=nike');
    render(<CatalogPage />);
    await settleCatalog();

    fireEvent.change(searchInput(), { target: { value: 'n' } });
    flushDebounce();

    expect(searchInput()).toHaveValue('n');
    expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nike' }));
    await waitFor(() =>
      expect(resultsLine()).toHaveTextContent('Найдено 2 товара по запросу «nike»')
    );
    expect(navigationLog).toEqual([]);
  });

  it('промежуточный снимок собственного push не откатывает поиск и текст поля', async () => {
    const { rerender } = render(<CatalogPage />);
    await settleCatalog();
    setDeferNavigation(true);

    fireEvent.change(searchInput(), { target: { value: 'nike' } });
    flushDebounce();
    fireEvent.change(searchInput(), { target: { value: 'nikes' } });
    flushDebounce();
    await waitFor(() =>
      expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nikes' }))
    );

    // Роутер закоммитил только первый push (?search=nike), второй ещё в полёте
    commitDeferredNavigationAt(0);
    expect(mockSearchParams.get('search')).toBe('nike');
    rerender(<CatalogPage />);
    flushDebounce();

    expect(searchInput()).toHaveValue('nikes');
    expect(lastGetAllFilters()).toEqual(expect.objectContaining({ search: 'nikes' }));
  });
});
