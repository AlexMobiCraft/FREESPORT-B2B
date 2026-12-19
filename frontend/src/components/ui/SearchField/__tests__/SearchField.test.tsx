/**
 * SearchField Component Tests
 * Покрытие минимальной длины запроса, пустого результата и edge cases
 */

import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { SearchField } from '../SearchField';

describe('SearchField', () => {
  // Базовый рендеринг
  it('renders search field with default placeholder', () => {
    render(<SearchField />);

    const input = screen.getByRole('combobox');
    expect(input).toBeInTheDocument();
    expect(input).toHaveAttribute('placeholder', 'Поиск');
  });

  it('renders with custom placeholder', () => {
    render(<SearchField placeholder="Search products..." />);

    const input = screen.getByRole('combobox');
    expect(input).toHaveAttribute('placeholder', 'Search products...');
  });

  // onChange callback
  it('calls onChange handler when value changes', () => {
    const handleChange = vi.fn();
    render(<SearchField onChange={handleChange} />);

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'test query' } });

    expect(handleChange).toHaveBeenCalledTimes(1);
  });

  // Edge Case: Минимальная длина запроса
  describe('Minimum Length Validation', () => {
    it('shows warning when input is less than minLength (default 2)', () => {
      render(<SearchField />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'a' } });

      expect(screen.getByText(/введите минимум 2 символа/i)).toBeInTheDocument();
      expect(screen.getByText(/введите минимум 2 символа/i)).toHaveClass('text-accent-warning');
    });

    it('hides warning when input meets minLength', () => {
      render(<SearchField />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'a' } });
      expect(screen.getByText(/введите минимум 2 символа/i)).toBeInTheDocument();

      fireEvent.change(input, { target: { value: 'ab' } });
      expect(screen.queryByText(/введите минимум 2 символа/i)).not.toBeInTheDocument();
    });

    it('respects custom minLength prop', () => {
      render(<SearchField minLength={3} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'ab' } });

      expect(screen.getByText(/введите минимум 3 символа/i)).toBeInTheDocument();
    });

    it('does not show warning for empty input', () => {
      render(<SearchField />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: '' } });

      expect(screen.queryByText(/введите минимум/i)).not.toBeInTheDocument();
    });
  });

  // onSearch callback (с debounce)
  describe('onSearch Callback', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('calls onSearch when input meets minLength after debounce', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} debounceMs={300} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'ab' } });

      // onSearch вызывается после debounce (300ms)
      expect(handleSearch).not.toHaveBeenCalled();

      vi.advanceTimersByTime(300);
      expect(handleSearch).toHaveBeenCalledWith('ab');
    });

    it('does not call onSearch when input is below minLength', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'a' } });

      vi.advanceTimersByTime(300);
      expect(handleSearch).not.toHaveBeenCalled();
    });

    it('does not call onSearch for empty input', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: '' } });

      vi.advanceTimersByTime(300);
      expect(handleSearch).not.toHaveBeenCalled();
    });
  });

  // GH-500: onSearch только при смене текста, без повторов отправленного
  describe('onSearch — смена текста, стирание, Enter, ×', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const flush = () => {
      act(() => {
        vi.advanceTimersByTime(300);
      });
    };

    it('не вызывает onSearch при монтировании', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      flush();
      expect(handleSearch).not.toHaveBeenCalled();
    });

    it('стирание до пустого поля шлёт onSearch("") один раз', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      flush();
      fireEvent.change(input, { target: { value: 'м' } });
      fireEvent.change(input, { target: { value: '' } });
      flush();
      flush();

      expect(handleSearch.mock.calls).toEqual([['мяч'], ['']]);
    });

    it('стирание до 1 символа onSearch не вызывает и показывает предупреждение', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      flush();
      fireEvent.change(input, { target: { value: 'м' } });
      flush();

      expect(handleSearch.mock.calls).toEqual([['мяч']]);
      expect(screen.getByText(/введите минимум 2 символа/i)).toBeInTheDocument();
    });

    it('не повторяет уже отправленное значение', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      flush();
      fireEvent.change(input, { target: { value: 'мячи' } });
      fireEvent.change(input, { target: { value: 'мяч' } });
      flush();

      expect(handleSearch).toHaveBeenCalledTimes(1);
    });

    it('новая идентичность onSearch не перезапускает debounce', () => {
      const handleSearch = vi.fn();
      const { rerender } = render(<SearchField onSearch={handleSearch} />);

      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'мяч' } });
      flush();

      const nextHandleSearch = vi.fn();
      rerender(<SearchField onSearch={nextHandleSearch} />);
      flush();

      expect(handleSearch).toHaveBeenCalledTimes(1);
      expect(nextHandleSearch).not.toHaveBeenCalled();
    });

    it('× шлёт onSearch("") один раз, debounce его не повторяет', () => {
      const handleSearch = vi.fn();
      const handleChange = vi.fn();
      render(<SearchField onSearch={handleSearch} onChange={handleChange} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      flush();
      fireEvent.click(screen.getByLabelText('Очистить поиск'));
      flush();
      flush();

      expect(handleSearch.mock.calls).toEqual([['мяч'], ['']]);
      expect(input).toHaveValue('');
    });

    it('Enter до debounce снимает таймер и передаёт событие onKeyDown', () => {
      const handleSearch = vi.fn();
      const handleKeyDown = vi.fn();
      render(<SearchField onSearch={handleSearch} onKeyDown={handleKeyDown} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      flush();
      flush();

      expect(handleKeyDown).toHaveBeenCalledTimes(1);
      // Запрос применяет обработчик Enter у родителя, debounce его не дублирует
      expect(handleSearch).not.toHaveBeenCalled();
    });

    it('Enter после × и стирание после Enter: onSearch("") без повторов', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} onKeyDown={vi.fn()} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.change(input, { target: { value: '' } });
      flush();
      expect(handleSearch.mock.calls).toEqual([['']]);

      fireEvent.change(input, { target: { value: 'шлем' } });
      flush();
      fireEvent.click(screen.getByLabelText('Очистить поиск'));
      fireEvent.keyDown(input, { key: 'Enter' });
      flush();

      expect(handleSearch.mock.calls).toEqual([[''], ['шлем'], ['']]);
    });

    it('Enter сразу после стирания до пустого поля не теряет снятие поиска', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} onKeyDown={vi.fn()} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      flush();
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      flush();

      expect(handleSearch.mock.calls).toEqual([['мяч'], ['']]);
    });

    it('пробелы в начале и в конце не уходят в onSearch', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      fireEvent.change(screen.getByRole('combobox'), { target: { value: '  кроссовки  ' } });
      flush();

      expect(handleSearch.mock.calls).toEqual([['кроссовки']]);
    });

    it('текст из одних пробелов не отправляется', () => {
      const handleSearch = vi.fn();
      render(<SearchField onSearch={handleSearch} />);

      fireEvent.change(screen.getByRole('combobox'), { target: { value: '   ' } });
      flush();
      flush();

      expect(handleSearch).not.toHaveBeenCalled();
    });

    it('текст, пауза и Enter не дают второго, отличающегося вызова', () => {
      const handleSearch = vi.fn();
      const handleKeyDown = vi.fn();
      render(<SearchField onSearch={handleSearch} onKeyDown={handleKeyDown} />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'кроссовки ' } });
      flush();
      fireEvent.keyDown(input, { key: 'Enter' });
      flush();
      flush();

      expect(handleSearch.mock.calls).toEqual([['кроссовки']]);
      expect(handleKeyDown).toHaveBeenCalledTimes(1);
    });

    it('внешний value переносится в поле и отправляется обычным debounce один раз', () => {
      const handleSearch = vi.fn();
      const { rerender } = render(<SearchField onSearch={handleSearch} value="" />);

      rerender(<SearchField onSearch={handleSearch} value="кроссовки Nike" />);
      expect(screen.getByRole('combobox')).toHaveValue('кроссовки Nike');

      flush();
      flush();
      expect(handleSearch.mock.calls).toEqual([['кроссовки Nike']]);
    });

    it('подстановка value снимает предупреждение и список прежнего набора, debounce шлёт новый текст (GH-506)', () => {
      const handleSearch = vi.fn();
      const { rerender } = render(<SearchField onSearch={handleSearch} value="" isLoading />);

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'n' } });
      expect(screen.getByText(/введите минимум 2 символа/i)).toBeInTheDocument();
      expect(screen.getByRole('status', { name: 'Загрузка результатов' })).toBeInTheDocument();
      expect(input).toHaveClass('border-accent-warning');

      rerender(<SearchField onSearch={handleSearch} value="nike" isLoading />);

      expect(input).toHaveValue('nike');
      expect(screen.queryByText(/введите минимум 2 символа/i)).not.toBeInTheDocument();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(input).not.toHaveClass('border-accent-warning');

      flush();
      flush();
      expect(handleSearch.mock.calls).toEqual([['nike']]);
    });
  });

  // GH-505: выбор товара уводит со страницы — отложенный debounce снимается,
  // иначе onSearch после перехода вернул бы пользователя в каталог
  describe('выбор товара при отложенном debounce', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const products = [
      { id: 1, name: 'Мяч футбольный', price: 1500 },
      { id: 2, name: 'Мяч волейбольный', price: 1200 },
    ];

    /** Список товаров открыт, затем текст изменён, а таймер debounce ещё не истёк */
    const renderWithPendingDebounce = () => {
      const handleSearch = vi.fn();
      const handleProductClick = vi.fn();
      render(
        <SearchField
          onSearch={handleSearch}
          onProductClick={handleProductClick}
          products={products}
          onKeyDown={vi.fn()}
        />
      );

      const input = screen.getByRole('combobox');
      fireEvent.change(input, { target: { value: 'мяч' } });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(screen.getAllByRole('option')).toHaveLength(2);
      handleSearch.mockClear();

      fireEvent.change(input, { target: { value: 'мячи' } });
      return { input, handleSearch, handleProductClick };
    };

    it('клик по товару: onProductClick, onSearch после debounce не вызывается', () => {
      const { handleSearch, handleProductClick } = renderWithPendingDebounce();

      fireEvent.click(screen.getByRole('option', { name: /Мяч волейбольный/ }));
      act(() => {
        vi.advanceTimersByTime(1000);
      });

      expect(handleProductClick).toHaveBeenCalledTimes(1);
      expect(handleProductClick).toHaveBeenCalledWith(2);
      expect(handleSearch).not.toHaveBeenCalled();
    });

    it('↓ + Enter по товару: onProductClick, onSearch после debounce не вызывается', () => {
      const { input, handleSearch, handleProductClick } = renderWithPendingDebounce();

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });
      act(() => {
        vi.advanceTimersByTime(1000);
      });

      expect(handleProductClick).toHaveBeenCalledTimes(1);
      expect(handleProductClick).toHaveBeenCalledWith(1);
      expect(handleSearch).not.toHaveBeenCalled();
    });
  });

  // Warning state styling
  it('applies warning border when showing warning', () => {
    render(<SearchField />);

    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'a' } });

    expect(input).toHaveClass('border-accent-warning');
  });

  // Accessibility
  describe('Accessibility', () => {
    it('has aria-label for screen readers', () => {
      render(<SearchField />);

      const input = screen.getByRole('combobox');
      expect(input).toHaveAttribute('aria-label', 'Поиск');
    });

    it('has focus ring on focus', () => {
      render(<SearchField />);

      const input = screen.getByRole('combobox');
      // SearchField использует focus:border-primary вместо focus:ring
      expect(input).toHaveClass('focus:border-primary');
    });

    it('forwards ref correctly', () => {
      const ref = React.createRef<HTMLInputElement>();
      render(<SearchField ref={ref} />);

      expect(ref.current).toBeInstanceOf(HTMLInputElement);
    });

    it('has aria-hidden on search icon', () => {
      const { container } = render(<SearchField />);

      const icon = container.querySelector('svg');
      expect(icon).toHaveAttribute('aria-hidden', 'true');
    });
  });

  // Custom className
  it('accepts custom className', () => {
    render(<SearchField className="custom-class" />);

    const input = screen.getByRole('combobox');
    expect(input).toHaveClass('custom-class');
  });

  // Controlled value
  it('updates value when typing', () => {
    render(<SearchField />);

    const input = screen.getByRole('combobox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'test' } });

    expect(input.value).toBe('test');
  });
});
