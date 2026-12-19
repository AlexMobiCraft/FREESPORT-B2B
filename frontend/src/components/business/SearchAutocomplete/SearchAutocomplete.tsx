/**
 * SearchAutocomplete Component
 * Бизнес-компонент поля поиска с историей запросов и товарными подсказками
 *
 * Товары сам компонент не запрашивает: подсказки приходят от родителя пропсом
 * `products`. В каталоге это первые товары той же выдачи, что и сетка, со всеми
 * фильтрами, включая «В наличии» (GH-500, GH-505). Подсказки показываются, только
 * пока текст поля совпадает с поиском, по которому они получены (`productsQuery`).
 * Без `products` выпадающий список поля — только история поиска.
 *
 * @see Story 18.1 - Интеграция поиска в Header
 * @see Story 18.3 - История и автодополнение поиска
 */

'use client';

import React, { useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { SearchField } from '@/components/ui/SearchField/SearchField';
import { SearchHistory } from '@/components/business/SearchHistory';
import { useSearchHistory } from '@/hooks/useSearchHistory';
import { cn } from '@/utils/cn';

/**
 * Props для компонента SearchAutocomplete
 */
export interface SearchAutocompleteProps {
  /** Дополнительные CSS классы */
  className?: string;
  /** Мобильный режим отображения */
  isMobile?: boolean;
  /** Callback для закрытия мобильного меню после навигации */
  onNavigate?: () => void;
  /** Placeholder для поля ввода */
  placeholder?: string;
  /**
   * Callback применения поиска: после debounce, по Enter и после выбора из
   * истории; '' — поиск снят. Если не задан, Enter и история ведут на /search.
   */
  onSearch?: (query: string) => void;
  /** Минимальная длина запроса */
  minLength?: number;
  /** Задержка bounce */
  debounceMs?: number;
  /**
   * Товарные подсказки по поиску `productsQuery`; их число ограничивает родитель.
   * Показываются, только если обрезанный текст поля равен `productsQuery`; выбор товара
   * ведёт на /product/{slug}
   */
  products?: SearchAutocompleteProduct[];
  /** Применённый поиск, по которому получены `products` и идёт `isProductsLoading` */
  productsQuery?: string;
  /** Подсказки по `productsQuery` ещё загружаются: под полем скелетон */
  isProductsLoading?: boolean;
  /**
   * Применённый поиск родителя (в каталоге — `searchQuery` из URL). Поле показывает
   * его с первого рендера и при каждой его смене извне («назад», «Сбросить»), если
   * текст поля не совпадает с ним с точностью до пробелов по краям. Подстановка
   * не применяет поиск повторно: debounce и × не вызывают `onSearch` со значением,
   * равным уже применённому. Enter зовёт `onSearch` напрямую и применяет поиск
   * заново намеренно. По умолчанию `''`
   */
  appliedQuery?: string;
}

/**
 * Товар для выпадающего списка поля: цену считает родитель (как в карточке)
 */
export interface SearchAutocompleteProduct {
  id: number;
  name: string;
  price: number;
  slug: string;
}

const NO_PRODUCTS: SearchAutocompleteProduct[] = [];

/**
 * SearchAutocomplete - поле поиска с историей запросов
 *
 * Функциональность:
 * - Ввод → onSearch после debounce, если запрос отличается от применённого
 *   (`appliedQuery`); стирание до пустого поля или × → onSearch(''), только если
 *   поиск был применён
 * - Enter: с onSearch — применение поиска на месте, без onSearch — переход на /search?q=...
 * - История поиска при фокусе на пустом поле; выбор ставит текст в поле,
 *   дальше поиск применяется обычным debounce (без onSearch — переход на /search)
 * - Товарные подсказки от родителя (`products`), пока текст поля равен
 *   `productsQuery`; выбор товара (клик или ↓ + Enter) — запрос в историю и переход
 *   на /product/{slug}, текст поля и применённый поиск не меняются
 * - Текст поля следует применённому поиску родителя (`appliedQuery`): при
 *   монтировании и при его смене извне. Набор поверх не перебивается, пока
 *   применённый поиск не сменится; повторно применённый поиск не отправляется
 * - Поддержка desktop и mobile режимов
 */
export const SearchAutocomplete: React.ForwardRefExoticComponent<
  SearchAutocompleteProps & React.RefAttributes<HTMLInputElement>
> = React.forwardRef<HTMLInputElement, SearchAutocompleteProps>(
  (
    {
      className,
      isMobile = false,
      onNavigate,
      placeholder = 'Поиск товаров...',
      onSearch,
      minLength = 2,
      debounceMs = 300,
      products = NO_PRODUCTS,
      productsQuery = '',
      isProductsLoading = false,
      appliedQuery = '',
    },
    ref
  ) => {
    const router = useRouter();
    const { history, addSearch, removeSearch, clearHistory } = useSearchHistory();
    // Поле сразу показывает применённый поиск: без мигания пустым полем после F5
    const [query, setQuery] = useState(appliedQuery);
    const [prevAppliedQuery, setPrevAppliedQuery] = useState(appliedQuery);
    const [isFocused, setIsFocused] = useState(false);

    // Смена применённого поиска извне переносит его в поле. Только при смене:
    // пока пользователь набирает текст (в т.ч. короче minLength), поле не
    // перебивается. Свой же поиск (debounce, Enter) уже совпадает с полем
    if (appliedQuery !== prevAppliedQuery) {
      setPrevAppliedQuery(appliedQuery);
      if (query.trim() !== appliedQuery.trim()) {
        setQuery(appliedQuery);
      }
    }

    /**
     * Обработчик изменения input - обновляет query сразу
     */
    const handleChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
      setQuery(e.target.value);
    }, []);

    /**
     * Обработчик поиска - вызывается из SearchField после debounce и по ×.
     * × не зовёт onChange, поэтому пустой запрос сбрасывает query здесь:
     * иначе Enter после × применил бы старый текст.
     *
     * Уже применённый поиск не отправляется: текст, подставленный из
     * appliedQuery, debounce поля шлёт как новый, а повторное применение
     * сбросило бы страницу каталога и добавило запись в историю браузера.
     * По той же причине × над неприменённым текстом onSearch не зовёт.
     */
    const handleSearch = useCallback(
      (searchQuery: string) => {
        if (searchQuery === '') {
          setQuery('');
        }
        if (searchQuery === appliedQuery.trim()) {
          return;
        }
        onSearch?.(searchQuery);
      },
      [onSearch, appliedQuery]
    );

    /**
     * Обработчик нажатия клавиши Enter.
     * С onSearch поиск применяется на месте (SearchField уже снял debounce),
     * без него — переход на страницу результатов поиска.
     * Добавляет запрос в историю.
     */
    const handleKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter' && query.trim().length >= minLength) {
          e.preventDefault();
          const trimmedQuery = query.trim();
          addSearch(trimmedQuery); // Добавить в историю
          if (onSearch) {
            onSearch(trimmedQuery);
          } else {
            router.push(`/search?q=${encodeURIComponent(trimmedQuery)}`);
          }
          onNavigate?.(); // Закрыть мобильное меню если открыто
          setIsFocused(false);
        } else if (e.key === 'Escape') {
          setIsFocused(false);
        }
      },
      [query, minLength, router, onNavigate, addSearch, onSearch]
    );

    /**
     * Обработчик выбора элемента из истории.
     * С onSearch текст уходит в поле, а поиск применяет debounce поля;
     * без onSearch — переход на страницу результатов поиска.
     */
    const handleHistorySelect = useCallback(
      (selectedQuery: string) => {
        setQuery(selectedQuery);
        addSearch(selectedQuery);
        if (!onSearch) {
          router.push(`/search?q=${encodeURIComponent(selectedQuery)}`);
        }
        onNavigate?.();
        setIsFocused(false);
      },
      [router, onNavigate, addSearch, onSearch]
    );

    /**
     * Подсказки относятся к тексту поля, только если он совпадает с поиском, по
     * которому они получены. Пустой productsQuery совпал бы с полем из пробелов
     */
    const productsMatchQuery = productsQuery !== '' && query.trim() === productsQuery;
    const visibleProducts = productsMatchQuery ? products : NO_PRODUCTS;

    /**
     * Выбор товара (клик или ↓ + Enter): запрос в историю и переход на товар.
     * Текст поля и применённый поиск не трогаются: onSearch('') через
     * router.push каталога перебил бы переход на товар (GH-505)
     */
    const handleProductClick = useCallback(
      (productId: number) => {
        const product = visibleProducts.find(p => p.id === productId);
        if (!product) {
          return;
        }
        addSearch(query.trim());
        router.push(`/product/${product.slug}`);
        onNavigate?.(); // Закрыть мобильное меню если открыто
      },
      [visibleProducts, query, addSearch, router, onNavigate]
    );

    /**
     * Обработчик фокуса на поле поиска
     */
    const handleFocus = useCallback(() => {
      setIsFocused(true);
    }, []);

    /**
     * Обработчик потери фокуса
     */
    const handleBlur = useCallback(() => {
      // Задержка для обработки кликов по истории
      setTimeout(() => setIsFocused(false), 200);
    }, []);

    return (
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions
      <div
        className={cn(
          'relative',
          // Desktop: ограниченная ширина для гармоничного UI
          !isMobile && 'w-full max-w-[300px]',
          // Mobile: полная ширина
          isMobile && 'w-full',
          className
        )}
        data-testid="search-field"
        onKeyDown={e => {
          if (e.key === 'Escape') {
            setIsFocused(false);
          }
        }}
      >
        <SearchField
          ref={ref}
          data-testid="search-input"
          placeholder={placeholder}
          value={query}
          onSearch={handleSearch}
          onChange={handleChange}
          minLength={minLength}
          debounceMs={debounceMs}
          onKeyDown={handleKeyDown}
          products={visibleProducts}
          isLoading={productsMatchQuery && isProductsLoading}
          onProductClick={handleProductClick}
          onFocus={handleFocus}
          onBlur={handleBlur}
          aria-label="Поиск товаров"
        />

        {/* История поиска - показывается при фокусе на пустом поле */}
        {isFocused && query.trim().length === 0 && history.length > 0 && (
          <SearchHistory
            history={history}
            onSelect={handleHistorySelect}
            onRemove={removeSearch}
            onClear={clearHistory}
          />
        )}
      </div>
    );
  }
);

SearchAutocomplete.displayName = 'SearchAutocomplete';

export default SearchAutocomplete;
