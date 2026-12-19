/**
 * SearchAutocomplete Component Tests
 * @see Story 18.1 - Интеграция поиска в Header
 * @see Story 18.3 - История и автодополнение поиска
 * @see GH-500 - Enter и история остаются в каталоге
 * @see GH-505 - товарные подсказки от родителя, пока текст поля равен productsQuery
 * @see GH-506 - поле показывает применённый поиск родителя (appliedQuery)
 */

import React, { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SearchAutocomplete, type SearchAutocompleteProps } from '../SearchAutocomplete';

// Mock next/navigation
const mockPush = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: mockPush,
    replace: vi.fn(),
    prefetch: vi.fn(),
  }),
}));

// productsService замокан только для проверки: компонент сам товары не запрашивает
vi.mock('@/services/productsService', () => ({
  default: {
    getAll: vi.fn(),
    filter: vi.fn(),
    getById: vi.fn(),
    getProductBySlug: vi.fn(),
  },
}));

// Mock useSearchHistory hook
const mockAddSearch = vi.fn();
const mockRemoveSearch = vi.fn();
const mockClearHistory = vi.fn();
const mockHistory = ['кроссовки Nike', 'футболка Adidas'];

vi.mock('@/hooks/useSearchHistory', () => ({
  useSearchHistory: () => ({
    history: mockHistory,
    addSearch: mockAddSearch,
    removeSearch: mockRemoveSearch,
    clearHistory: mockClearHistory,
  }),
}));

import productsService from '@/services/productsService';

const ENCODED_KROSSOVKI = '%D0%BA%D1%80%D0%BE%D1%81%D1%81%D0%BE%D0%B2%D0%BA%D0%B8';

/**
 * Родитель как в каталоге: применённый onSearch-ом запрос возвращается в поле
 * пропсом appliedQuery (GH-506)
 */
function AppliedHarness({
  onSearch,
  initialApplied = '',
  ...rest
}: Omit<SearchAutocompleteProps, 'appliedQuery' | 'onSearch'> & {
  onSearch: (query: string) => void;
  initialApplied?: string;
}) {
  const [applied, setApplied] = useState(initialApplied);
  return (
    <SearchAutocomplete
      {...rest}
      appliedQuery={applied}
      onSearch={query => {
        onSearch(query);
        setApplied(query);
      }}
    />
  );
}

describe('SearchAutocomplete', () => {
  const user = userEvent.setup();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('Rendering', () => {
    it('renders SearchField component', () => {
      render(<SearchAutocomplete />);

      expect(screen.getByTestId('search-field')).toBeInTheDocument();
      expect(screen.getByRole('combobox')).toBeInTheDocument();
    });

    it('renders with custom placeholder', () => {
      render(<SearchAutocomplete placeholder="Найти товар..." />);

      expect(screen.getByPlaceholderText('Найти товар...')).toBeInTheDocument();
    });

    it('renders in desktop mode with max-width constraint', () => {
      render(<SearchAutocomplete />);

      const container = screen.getByTestId('search-field');
      expect(container).toHaveClass('max-w-[300px]');
    });

    it('renders in mobile mode with full width', () => {
      render(<SearchAutocomplete isMobile />);

      const container = screen.getByTestId('search-field');
      expect(container).not.toHaveClass('max-w-[300px]');
      expect(container).toHaveClass('w-full');
    });
  });

  describe('Товары не запрашиваются (GH-500, GH-505)', () => {
    it('компонент сам не запрашивает товары', async () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'мяч');

      await waitFor(() => expect(onSearch).toHaveBeenCalledWith('мяч'), { timeout: 600 });

      for (const method of Object.values(productsService)) {
        expect(method).not.toHaveBeenCalled();
      }
    });

    it('без products списка нет', async () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'мяч');

      await waitFor(() => expect(onSearch).toHaveBeenCalledWith('мяч'), { timeout: 600 });

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.queryByRole('option')).not.toBeInTheDocument();
      expect(screen.queryByText('Товары')).not.toBeInTheDocument();
    });

    it('не вызывает onSearch для запроса короче 2 символов', async () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'м');

      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 400));
      });

      expect(onSearch).not.toHaveBeenCalled();
    });
  });

  describe('Navigation без onSearch (вне каталога)', () => {
    it('navigates to /search?q=... on Enter key', async () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'кроссовки');
      await user.keyboard('{Enter}');

      expect(mockPush).toHaveBeenCalledWith(`/search?q=${ENCODED_KROSSOVKI}`);
    });

    it('does not navigate on Enter if query is too short', async () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'м');
      await user.keyboard('{Enter}');

      expect(mockPush).not.toHaveBeenCalled();
    });

    it('calls onNavigate callback after navigation', async () => {
      const onNavigate = vi.fn();
      render(<SearchAutocomplete onNavigate={onNavigate} />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'кроссовки');
      await user.keyboard('{Enter}');

      expect(onNavigate).toHaveBeenCalled();
    });

    it('выбор из истории ведёт на /search', async () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      await user.click(input);

      await waitFor(() => {
        expect(screen.getByText('кроссовки Nike')).toBeInTheDocument();
      });

      await user.click(screen.getByRole('option', { name: /Выбрать запрос: кроссовки Nike/ }));

      expect(mockAddSearch).toHaveBeenCalledWith('кроссовки Nike');
      expect(mockPush).toHaveBeenCalledWith(`/search?q=${ENCODED_KROSSOVKI}%20Nike`);
    });
  });

  describe('Accessibility', () => {
    it('has proper aria-label on input', () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      expect(input).toHaveAttribute('aria-label', 'Поиск товаров');
    });
  });

  describe('Mobile Mode', () => {
    it('closes mobile menu after navigation', async () => {
      const onNavigate = vi.fn();
      render(<SearchAutocomplete isMobile onNavigate={onNavigate} />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'тест');
      await user.keyboard('{Enter}');

      expect(onNavigate).toHaveBeenCalled();
    });
  });

  describe('Search History (Story 18.3)', () => {
    it('shows history on focus when field is empty', async () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      await user.click(input);

      await waitFor(() => {
        expect(screen.getByText('История поиска')).toBeInTheDocument();
        expect(screen.getByText('кроссовки Nike')).toBeInTheDocument();
        expect(screen.getByText('футболка Adidas')).toBeInTheDocument();
      });
    });

    it('hides history when user types in search field', async () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      await user.click(input);

      await waitFor(() => {
        expect(screen.getByText('История поиска')).toBeInTheDocument();
      });

      await user.type(input, 'мяч');

      await waitFor(
        () => {
          expect(screen.queryByText('История поиска')).not.toBeInTheDocument();
        },
        { timeout: 500 }
      );
    });

    it('adds search query to history on Enter', async () => {
      render(<SearchAutocomplete />);

      const input = screen.getByRole('combobox');
      await user.type(input, 'новый запрос');
      await user.keyboard('{Enter}');

      expect(mockAddSearch).toHaveBeenCalledWith('новый запрос');
    });
  });

  // Строки матрицы GH-500, относящиеся к компоненту; debounce — на фейковых таймерах
  describe('Поиск в каталоге (с onSearch, GH-500)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const typeText = (input: HTMLElement, value: string) => {
      fireEvent.change(input, { target: { value } });
    };

    const flushDebounce = () => {
      act(() => {
        vi.advanceTimersByTime(300);
      });
    };

    it('ввод ≥ 2 символов: onSearch через debounce, без запросов товаров', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      typeText(screen.getByRole('combobox'), 'коньки');
      expect(onSearch).not.toHaveBeenCalled();

      flushDebounce();

      expect(onSearch).toHaveBeenCalledTimes(1);
      expect(onSearch).toHaveBeenCalledWith('коньки');
      expect(productsService.getAll).not.toHaveBeenCalled();
      expect(screen.queryByRole('option')).not.toBeInTheDocument();
    });

    it('Enter до debounce: onSearch(trim) ровно один раз, история, onNavigate, без перехода', () => {
      const onSearch = vi.fn();
      const onNavigate = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} onNavigate={onNavigate} />);

      const input = screen.getByRole('combobox');
      typeText(input, ' кроссовки ');
      fireEvent.keyDown(input, { key: 'Enter' });

      expect(onSearch).toHaveBeenCalledTimes(1);
      expect(onSearch).toHaveBeenCalledWith('кроссовки');
      expect(mockAddSearch).toHaveBeenCalledWith('кроссовки');
      expect(onNavigate).toHaveBeenCalledTimes(1);

      // Таймер debounce снят — повторного вызова нет
      flushDebounce();
      flushDebounce();
      expect(onSearch).toHaveBeenCalledTimes(1);
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('Enter с запросом короче 2 символов ничего не делает', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'м');
      fireEvent.keyDown(input, { key: 'Enter' });
      flushDebounce();

      expect(onSearch).not.toHaveBeenCalled();
      expect(mockAddSearch).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('Enter после ×: старый запрос не применяется, второго onSearch("") нет', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'мяч');
      flushDebounce();
      expect(onSearch).toHaveBeenLastCalledWith('мяч');

      fireEvent.click(screen.getByLabelText('Очистить поиск'));
      expect(onSearch).toHaveBeenLastCalledWith('');

      fireEvent.keyDown(input, { key: 'Enter' });
      flushDebounce();

      expect(onSearch.mock.calls).toEqual([['мяч'], ['']]);
      expect(mockAddSearch).not.toHaveBeenCalled();
      expect(input).toHaveValue('');
    });

    it('стирание до пустого поля снимает поиск: onSearch("") один раз', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'мяч');
      flushDebounce();

      typeText(input, 'мя');
      typeText(input, 'м');
      typeText(input, '');
      flushDebounce();
      flushDebounce();

      expect(onSearch.mock.calls).toEqual([['мяч'], ['']]);
    });

    it('стирание до 1 символа поиск не снимает', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'мяч');
      flushDebounce();

      typeText(input, 'м');
      flushDebounce();

      expect(onSearch.mock.calls).toEqual([['мяч']]);
      expect(screen.getByText(/введите минимум 2 символа/i)).toBeInTheDocument();
    });

    it('стирание после Enter: onSearch("") один раз', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'мяч');
      fireEvent.keyDown(input, { key: 'Enter' });

      typeText(input, '');
      flushDebounce();
      flushDebounce();

      expect(onSearch.mock.calls).toEqual([['мяч'], ['']]);
    });

    it('при монтировании onSearch не вызывается', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} />);

      flushDebounce();
      flushDebounce();

      expect(onSearch).not.toHaveBeenCalled();
    });

    it('выбор из истории: текст в поле, история, onSearch через debounce ровно один раз', () => {
      const onSearch = vi.fn();
      const onNavigate = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} onNavigate={onNavigate} />);

      const input = screen.getByRole('combobox');
      act(() => {
        input.focus();
      });

      fireEvent.click(screen.getByRole('option', { name: /Выбрать запрос: кроссовки Nike/ }));

      expect(input).toHaveValue('кроссовки Nike');
      expect(mockAddSearch).toHaveBeenCalledWith('кроссовки Nike');
      expect(onNavigate).toHaveBeenCalledTimes(1);
      // Сам выбор onSearch не зовёт — это делает debounce поля
      expect(onSearch).not.toHaveBeenCalled();

      flushDebounce();
      flushDebounce();

      expect(onSearch).toHaveBeenCalledTimes(1);
      expect(onSearch).toHaveBeenCalledWith('кроссовки Nike');
      expect(mockPush).not.toHaveBeenCalled();
    });

    it('новая идентичность onSearch (смена URL) не повторяет запрос', () => {
      const onSearch = vi.fn();
      const { rerender } = render(<SearchAutocomplete onSearch={onSearch} />);

      typeText(screen.getByRole('combobox'), 'мяч');
      flushDebounce();
      expect(onSearch).toHaveBeenCalledTimes(1);

      const nextOnSearch = vi.fn();
      rerender(<SearchAutocomplete onSearch={nextOnSearch} />);
      flushDebounce();
      flushDebounce();

      expect(onSearch).toHaveBeenCalledTimes(1);
      expect(nextOnSearch).not.toHaveBeenCalled();
    });
  });

  // Строки матрицы GH-505 уровня компонента; debounce — на фейковых таймерах
  describe('Товарные подсказки (GH-505)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const PRODUCTS = [
      { id: 11, name: 'Коньки фигурные розовые', price: 5490, slug: 'konki-figurnye-rozovye' },
      { id: 12, name: 'Коньки хоккейные', price: 7990, slug: 'konki-hokkeinye' },
    ];

    const typeText = (input: HTMLElement, value: string) => {
      fireEvent.change(input, { target: { value } });
    };

    const flushDebounce = () => {
      act(() => {
        vi.advanceTimersByTime(300);
      });
    };

    /** Прокрутка заметно дальше debounce: отложенный onSearch успел бы сработать */
    const flushPastDebounce = () => {
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    };

    const productOption = (name: RegExp) => screen.queryByRole('option', { name });

    it('текст поля равен productsQuery — товары с ценой под полем', () => {
      render(<SearchAutocomplete onSearch={vi.fn()} products={PRODUCTS} productsQuery="коньки" />);

      typeText(screen.getByRole('combobox'), 'коньки');
      flushDebounce();

      expect(screen.getByText('Товары')).toBeInTheDocument();
      expect(productOption(/Коньки фигурные розовые/)).toBeInTheDocument();
      expect(productOption(/Коньки хоккейные/)).toBeInTheDocument();
      // toLocaleString('ru-RU') разделяет разряды неразрывным пробелом
      expect(productOption(/Коньки фигурные розовые/)).toHaveTextContent(/5\s490\s₽/);
    });

    it('хвостовые пробелы: в поле «коньки », применён «коньки» — список показывается', () => {
      render(<SearchAutocomplete onSearch={vi.fn()} products={PRODUCTS} productsQuery="коньки" />);

      typeText(screen.getByRole('combobox'), 'коньки ');
      flushDebounce();

      expect(productOption(/Коньки фигурные розовые/)).toBeInTheDocument();
    });

    it('текст поля не равен productsQuery — ни товаров, ни скелетона', () => {
      render(
        <SearchAutocomplete
          onSearch={vi.fn()}
          products={PRODUCTS}
          productsQuery="коньки"
          isProductsLoading
        />
      );

      typeText(screen.getByRole('combobox'), 'коньки фигурные');
      flushDebounce();

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('пустой productsQuery и поле из пробелов — товаров нет', () => {
      render(<SearchAutocomplete onSearch={vi.fn()} products={PRODUCTS} productsQuery="" />);

      typeText(screen.getByRole('combobox'), '   ');
      flushDebounce();

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.queryByText('Товары')).not.toBeInTheDocument();
    });

    it('выдача по тексту поля в пути — скелетон вместо товаров', () => {
      render(
        <SearchAutocomplete
          onSearch={vi.fn()}
          products={[]}
          productsQuery="коньки"
          isProductsLoading
        />
      );

      typeText(screen.getByRole('combobox'), 'коньки');
      flushDebounce();

      expect(screen.getByRole('status', { name: 'Загрузка результатов' })).toBeInTheDocument();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('пустая выдача — товарного списка нет', () => {
      render(<SearchAutocomplete onSearch={vi.fn()} products={[]} productsQuery="коньки" />);

      typeText(screen.getByRole('combobox'), 'коньки');
      flushDebounce();

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('клик по товару: история и /product/{slug}; onSearch("") нет, поле не очищается', () => {
      const onSearch = vi.fn();
      const onNavigate = vi.fn();
      render(
        <SearchAutocomplete
          onSearch={onSearch}
          onNavigate={onNavigate}
          products={PRODUCTS}
          productsQuery="коньки"
        />
      );

      const input = screen.getByRole('combobox');
      typeText(input, 'коньки');
      flushDebounce();
      expect(onSearch.mock.calls).toEqual([['коньки']]);

      fireEvent.click(productOption(/Коньки хоккейные/)!);
      flushPastDebounce();

      expect(mockAddSearch).toHaveBeenCalledWith('коньки');
      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/product/konki-hokkeinye');
      expect(onNavigate).toHaveBeenCalledTimes(1);
      expect(onSearch.mock.calls).toEqual([['коньки']]);
      expect(input).toHaveValue('коньки');
    });

    it('↓ + Enter по товару → /product/{slug}, поиск не применяется повторно', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} products={PRODUCTS} productsQuery="коньки" />);

      const input = screen.getByRole('combobox');
      typeText(input, 'коньки');
      flushDebounce();

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });
      flushPastDebounce();

      expect(mockPush).toHaveBeenCalledTimes(1);
      expect(mockPush).toHaveBeenCalledWith('/product/konki-figurnye-rozovye');
      expect(mockAddSearch).toHaveBeenCalledWith('коньки');
      expect(onSearch.mock.calls).toEqual([['коньки']]);
      expect(input).toHaveValue('коньки');
    });

    it('Enter без выбора товара — поиск в каталоге, как в GH-500, список закрыт', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} products={PRODUCTS} productsQuery="коньки" />);

      const input = screen.getByRole('combobox');
      typeText(input, 'коньки');
      flushDebounce();
      expect(productOption(/Коньки хоккейные/)).toBeInTheDocument();

      fireEvent.keyDown(input, { key: 'Enter' });
      flushPastDebounce();

      expect(onSearch.mock.calls).toEqual([['коньки'], ['коньки']]);
      expect(mockAddSearch).toHaveBeenCalledWith('коньки');
      expect(mockPush).not.toHaveBeenCalled();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    });

    it('выбор из истории не открывает товарный список', () => {
      const onSearch = vi.fn();
      render(
        <SearchAutocomplete
          onSearch={onSearch}
          products={PRODUCTS}
          productsQuery="кроссовки Nike"
        />
      );

      const input = screen.getByRole('combobox');
      act(() => {
        input.focus();
      });
      fireEvent.click(screen.getByRole('option', { name: /Выбрать запрос: кроссовки Nike/ }));
      flushPastDebounce();

      expect(onSearch).toHaveBeenCalledWith('кроссовки Nike');
      expect(input).toHaveValue('кроссовки Nike');
      expect(screen.queryByText('Товары')).not.toBeInTheDocument();
      expect(productOption(/Коньки/)).not.toBeInTheDocument();
    });
  });

  // Строки матрицы GH-506 (доработка) уровня компонента; debounce — на фейковых таймерах
  describe('Применённый поиск родителя (appliedQuery, GH-506)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const PRODUCTS = [{ id: 21, name: 'Кроссовки Nike Air', price: 9990, slug: 'nike-air' }];

    const typeText = (input: HTMLElement, value: string) => {
      fireEvent.change(input, { target: { value } });
    };

    const flushPastDebounce = () => {
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    };

    it('начальный appliedQuery — в поле с первого рендера, onSearch после debounce не вызван', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} appliedQuery="nike" />);

      const input = screen.getByRole('combobox');
      expect(input).toHaveValue('nike');

      flushPastDebounce();

      expect(onSearch).not.toHaveBeenCalled();
      expect(input).toHaveValue('nike');
    });

    it('пробелы по краям: в поле « nike », повторного применения нет', () => {
      const onSearch = vi.fn();
      render(<SearchAutocomplete onSearch={onSearch} appliedQuery=" nike " />);

      expect(screen.getByRole('combobox')).toHaveValue(' nike ');
      flushPastDebounce();

      expect(onSearch).not.toHaveBeenCalled();
    });

    it('смена appliedQuery извне переносит текст в поле без onSearch', () => {
      const onSearch = vi.fn();
      const { rerender } = render(<SearchAutocomplete onSearch={onSearch} appliedQuery="puma" />);
      flushPastDebounce();

      rerender(<SearchAutocomplete onSearch={onSearch} appliedQuery="nike" />);
      const input = screen.getByRole('combobox');
      expect(input).toHaveValue('nike');
      flushPastDebounce();

      rerender(<SearchAutocomplete onSearch={onSearch} appliedQuery="" />);
      expect(input).toHaveValue('');
      flushPastDebounce();

      expect(onSearch).not.toHaveBeenCalled();
    });

    it('тот же appliedQuery и новые products не перебивают набранное «n»', () => {
      const onSearch = vi.fn();
      const { rerender } = render(<SearchAutocomplete onSearch={onSearch} appliedQuery="nike" />);

      const input = screen.getByRole('combobox');
      typeText(input, 'n');
      flushPastDebounce();

      rerender(
        <SearchAutocomplete
          onSearch={onSearch}
          appliedQuery="nike"
          products={PRODUCTS}
          productsQuery="nike"
        />
      );
      flushPastDebounce();

      expect(input).toHaveValue('n');
      expect(onSearch).not.toHaveBeenCalled();
    });

    it('ввод поверх применённого поиска по-прежнему зовёт onSearch', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} initialApplied="nike" />);
      flushPastDebounce();

      const input = screen.getByRole('combobox');
      typeText(input, 'puma');
      flushPastDebounce();

      expect(onSearch.mock.calls).toEqual([['puma']]);
      expect(input).toHaveValue('puma');
    });

    it('хвостовой пробел: применён «puma», текст поля «puma » не перебивается', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'puma ');
      flushPastDebounce();

      expect(input).toHaveValue('puma ');
      expect(onSearch.mock.calls).toEqual([['puma']]);
    });

    it('× над применённым поиском снимает его: onSearch("")', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} initialApplied="nike" />);
      flushPastDebounce();

      const input = screen.getByRole('combobox');
      fireEvent.click(screen.getByLabelText('Очистить поиск'));
      flushPastDebounce();

      expect(onSearch.mock.calls).toEqual([['']]);
      expect(input).toHaveValue('');
    });

    it('× над неприменённым текстом onSearch не зовёт', () => {
      const onSearch = vi.fn();
      render(<AppliedHarness onSearch={onSearch} />);

      const input = screen.getByRole('combobox');
      typeText(input, 'n');
      fireEvent.click(screen.getByLabelText('Очистить поиск'));
      flushPastDebounce();

      expect(onSearch).not.toHaveBeenCalled();
      expect(input).toHaveValue('');
    });
  });
});
