/**
 * Directions Service Tests — направления экипировки (GH-461)
 */
import directionsService from '../directionsService';
import { API_URL_PUBLIC } from '../api-client';
import { server } from '../../__mocks__/api/server';
import { http, HttpResponse } from 'msw';

const API_BASE_URL = API_URL_PUBLIC;

const DIRECTIONS = [
  { id: 1, name: 'Экипировка для бокса', slug: 'ekipirovka-dlja-boksa', has_stock: true },
  { id: 2, name: 'Экипировка для ММА', slug: 'ekipirovka-dlja-mma', has_stock: false },
];

describe('directionsService', () => {
  describe('getAll', () => {
    test('возвращает список видимых направлений без пагинации', async () => {
      server.use(http.get(`${API_BASE_URL}/directions/`, () => HttpResponse.json(DIRECTIONS)));

      await expect(directionsService.getAll()).resolves.toEqual(DIRECTIONS);
    });

    test('тело не массив — пустой список', async () => {
      server.use(
        http.get(`${API_BASE_URL}/directions/`, () => HttpResponse.json({ results: DIRECTIONS }))
      );

      await expect(directionsService.getAll()).resolves.toEqual([]);
    });

    test('ошибка API пробрасывается', async () => {
      server.use(
        http.get(`${API_BASE_URL}/directions/`, () => new HttpResponse(null, { status: 404 }))
      );

      await expect(directionsService.getAll()).rejects.toThrow();
    });
  });

  describe('getVisibleDirections', () => {
    test('шлёт фильтры каталога без direction и category_id', async () => {
      let query: URLSearchParams | null = null;
      server.use(
        http.get(`${API_BASE_URL}/products/visible-directions/`, ({ request }) => {
          query = new URL(request.url).searchParams;
          return HttpResponse.json({ direction_ids: [1] });
        })
      );

      const ids = await directionsService.getVisibleDirections({
        direction: 'ekipirovka-dlja-boksa',
        category_id: 5,
        brand: '3',
        in_stock: true,
      });

      expect(ids).toEqual([1]);
      expect(query).not.toBeNull();
      const params = query as unknown as URLSearchParams;
      expect(params.has('direction')).toBe(false);
      expect(params.has('category_id')).toBe(false);
      expect(params.get('brand')).toBe('3');
      expect(params.get('in_stock')).toBe('true');
    });

    test('ответ без direction_ids — пустой список', async () => {
      server.use(
        http.get(`${API_BASE_URL}/products/visible-directions/`, () => HttpResponse.json({}))
      );

      await expect(directionsService.getVisibleDirections({})).resolves.toEqual([]);
    });
  });
});
