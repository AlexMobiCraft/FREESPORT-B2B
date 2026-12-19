/**
 * Directions Service — направления экипировки каталога (GH-461)
 */

import apiClient from './api-client';
import type { ProductDirection } from '@/types/api';
import type { ProductFilters } from './productsService';

class DirectionsService {
  /** Видимые направления: «Показывать» и хотя бы один активный товар; без пагинации */
  async getAll(): Promise<ProductDirection[]> {
    const response = await apiClient.get<ProductDirection[]>('/directions/');
    return Array.isArray(response.data) ? response.data : [];
  }

  /**
   * ID направлений, в которых есть товары по текущим фильтрам каталога.
   * direction и category_id не отправляются: строки направлений, как и дерево
   * категорий, сужаются глобальными фильтрами (бренд, цена, наличие, поиск).
   */
  async getVisibleDirections(filters: Partial<ProductFilters>): Promise<number[]> {
    const params = { ...filters };
    delete params.direction;
    delete params.category_id;
    const response = await apiClient.get<{ direction_ids: number[] }>(
      '/products/visible-directions/',
      { params }
    );
    return Array.isArray(response.data.direction_ids) ? response.data.direction_ids : [];
  }
}

const directionsService = new DirectionsService();
export default directionsService;
