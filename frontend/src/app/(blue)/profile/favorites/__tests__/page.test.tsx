/**
 * Страница избранного: артикул и доступность (spec-article-from-product).
 * Доступность берётся из `is_available`, а не из наличия артикула.
 */

import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import FavoritesPage from '../page';
import { useFavoritesStore } from '@/stores/favoritesStore';
import type { Favorite } from '@/types/favorite';

vi.mock('next/image', () => ({
  default: () => <div data-testid="next-image-mock" />,
}));

const initialState = useFavoritesStore.getState();

function renderFavorite(overrides: Partial<Favorite>) {
  const favorite: Favorite = {
    id: 1,
    product: 10,
    product_name: 'Защита голени',
    product_price: '2500.00',
    product_image: null,
    product_slug: 'zashchita-goleni',
    product_sku: 'BBS340',
    is_available: true,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
  useFavoritesStore.setState({
    favorites: [favorite],
    isLoading: false,
    error: null,
    fetchFavorites: vi.fn().mockResolvedValue(undefined),
  });
  render(<FavoritesPage />);
}

describe('FavoritesPage: артикул и доступность', () => {
  afterEach(() => {
    useFavoritesStore.setState(initialState, true);
  });

  it('пустой артикул — «—», товар с активным вариантом доступен', () => {
    renderFavorite({ product_sku: '', is_available: true });

    expect(screen.getByText('Артикул: —')).toBeInTheDocument();
    expect(screen.queryByTestId('out-of-stock-badge')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Выбрать Защита голени' })).toBeInTheDocument();
  });

  it('без активных вариантов артикул виден, товар помечен недоступным', () => {
    renderFavorite({ product_sku: 'BBS340', is_available: false, product_price: '' });

    expect(screen.getByText('Артикул: BBS340')).toBeInTheDocument();
    expect(screen.getByTestId('out-of-stock-badge')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Выбрать/ })).not.toBeInTheDocument();
  });
});
