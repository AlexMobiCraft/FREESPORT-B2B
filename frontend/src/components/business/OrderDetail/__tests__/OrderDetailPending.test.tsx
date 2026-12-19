/**
 * Ожидание заказа на клиенте (`OrderDetailPending`).
 *
 * Сервер получил 401 на всех способах авторизации, а у браузера есть refresh-токен: заказ
 * загружается через `ordersService.getById` после восстановления сессии. Итоги: заказ;
 * «Заказ не найден» (`notFound()` в рендере) на 404, ошибке и потолке 15 с при сохранённой
 * сессии; один `router.refresh()`, если сохранённой сессии нет — middleware уведёт на /login.
 *
 * `notFound` здесь не бросает: так видно, что он вызван в рендере, и проверяется поздний ответ,
 * пока компонент смонтирован.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import { notFound } from 'next/navigation';

import { OrderDetailPending } from '../OrderDetailPending';
import ordersService from '@/services/ordersService';
import { hasStoredSession } from '@/utils/storedSession';
import type { Order } from '@/types/order';

/** Один роутер на все рендеры: считаем вызовы router.refresh(). */
const mockRouter = vi.hoisted(() => ({ refresh: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => mockRouter,
  notFound: vi.fn(),
}));

vi.mock('@/services/ordersService', () => ({
  default: { getById: vi.fn() },
}));

vi.mock('@/utils/storedSession', () => ({
  hasStoredSession: vi.fn(),
}));

vi.mock('@/components/ui', () => ({
  Spinner: () => <div data-testid="spinner" />,
}));

vi.mock('../OrderDetailClient', () => ({
  OrderDetailClient: ({ order }: { order: Order }) => (
    <div data-testid="order-detail-client">{order.order_number}</div>
  ),
}));

const getById = vi.mocked(ordersService.getById);
const storedSession = vi.mocked(hasStoredSession);

/** Потолок из спеки — 15 с, независимо от константы реализации. */
const SPEC_TIMEOUT_MS = 15_000;

const order = (id: number, orderNumber: string) => ({ id, order_number: orderNumber }) as Order;
const ORDER_42 = order(42, 'FS-42');
const ORDER_43 = order(43, 'FS-43');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function httpError(status: number) {
  return new AxiosError(`Request failed with status code ${status}`, 'ERR_BAD_REQUEST', {
    headers: new AxiosHeaders({ Authorization: 'Bearer secret-token' }),
  }, undefined, {
    status,
    statusText: '',
    headers: {},
    config: { headers: new AxiosHeaders() },
    data: {},
  });
}

/** Даёт промисам загрузки завершиться внутри act. */
const flush = () =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

const shown = (testId: string) => screen.queryByTestId(testId) !== null;

describe('OrderDetailPending', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockRouter.refresh.mockClear();
    vi.mocked(notFound).mockClear();
    getById.mockReset();
    storedSession.mockReset();
    storedSession.mockReturnValue(true);
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    warn.mockRestore();
  });

  it('в ожидании — спиннер, затем заказ в OrderDetailClient', async () => {
    const request = deferred<Order>();
    getById.mockReturnValue(request.promise);

    render(<OrderDetailPending orderId="42" />);

    expect(shown('spinner')).toBe(true);
    expect(getById).toHaveBeenCalledWith('42');

    await act(async () => request.resolve(ORDER_42));

    expect(screen.getByTestId('order-detail-client')).toHaveTextContent('FS-42');
    expect(shown('spinner')).toBe(false);
    expect(notFound).not.toHaveBeenCalled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['404', httpError(404)],
    ['500', httpError(500)],
    ['сеть', new AxiosError('Network Error', 'ERR_NETWORK')],
  ])('ошибка %s при сохранённой сессии — «Заказ не найден», без router.refresh()', async (_c, e) => {
    getById.mockRejectedValue(e);

    render(<OrderDetailPending orderId="42" />);
    await flush();

    expect(notFound).toHaveBeenCalled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
    expect(shown('order-detail-client')).toBe(false);
  });

  it('в console.warn — сводка ошибки, без заголовков запроса с токеном', async () => {
    getById.mockRejectedValue(httpError(404));

    render(<OrderDetailPending orderId="42" />);
    await flush();

    expect(warn).toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret-token');
  });

  it('потолок ровно 15 с при сохранённой сессии — «Заказ не найден»', async () => {
    vi.useFakeTimers();
    getById.mockReturnValue(new Promise<Order>(() => undefined));

    render(<OrderDetailPending orderId="42" />);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPEC_TIMEOUT_MS - 1);
    });
    expect(notFound).not.toHaveBeenCalled();
    expect(shown('spinner')).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(notFound).toHaveBeenCalled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  it('сохранённой сессии нет при монтировании — ровно один router.refresh(), заказ не запрашивается', async () => {
    storedSession.mockReturnValue(false);

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    rerender(<OrderDetailPending orderId="42" />);
    await flush();

    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    expect(getById).not.toHaveBeenCalled();
    expect(notFound).not.toHaveBeenCalled();
    // До перехода на /login — спиннер, а не «Заказ не найден»
    expect(shown('spinner')).toBe(true);
  });

  it('refresh отвергнут (сессии после неудачи нет) — ровно один router.refresh(), не notFound()', async () => {
    vi.useFakeTimers();
    const request = deferred<Order>();
    getById.mockReturnValue(request.promise);

    render(<OrderDetailPending orderId="42" />);

    // api-client разлогинил клиента и удалил cookie, затем отдал ошибку
    storedSession.mockReturnValue(false);
    await act(async () => request.reject(httpError(401)));

    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    expect(notFound).not.toHaveBeenCalled();
    expect(shown('spinner')).toBe(true);

    // Потолок снят вместе с загрузкой: позже «Заказ не найден» не появляется
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPEC_TIMEOUT_MS);
    });
    expect(notFound).not.toHaveBeenCalled();
  });

  it('router.refresh() — один раз за монтирование, и при смене orderId', async () => {
    getById.mockRejectedValue(httpError(401));
    storedSession.mockReturnValueOnce(true).mockReturnValue(false);

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    await flush();
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);

    rerender(<OrderDetailPending orderId="43" />);
    await flush();

    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
  });

  it('поздний ответ того же orderId после потолка применяется', async () => {
    vi.useFakeTimers();
    const request = deferred<Order>();
    getById.mockReturnValue(request.promise);

    render(<OrderDetailPending orderId="42" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SPEC_TIMEOUT_MS);
    });
    expect(notFound).toHaveBeenCalled();

    vi.mocked(notFound).mockClear();
    await act(async () => request.resolve(ORDER_42));

    expect(screen.getByTestId('order-detail-client')).toHaveTextContent('FS-42');
    expect(notFound).not.toHaveBeenCalled();
  });

  it('ответ для прежнего orderId после смены заказа не применяется, ответ нового — применяется', async () => {
    const first = deferred<Order>();
    const second = deferred<Order>();
    getById.mockImplementation(id => (id === '42' ? first.promise : second.promise));

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    rerender(<OrderDetailPending orderId="43" />);
    expect(getById).toHaveBeenLastCalledWith('43');

    await act(async () => first.resolve(ORDER_42));
    expect(shown('order-detail-client')).toBe(false);
    expect(shown('spinner')).toBe(true);

    await act(async () => second.resolve(ORDER_43));
    expect(screen.getByTestId('order-detail-client')).toHaveTextContent('FS-43');
  });

  it('ответ прежнего orderId, пришедший позже нового, не затирает новый заказ', async () => {
    const first = deferred<Order>();
    const second = deferred<Order>();
    getById.mockImplementation(id => (id === '42' ? first.promise : second.promise));

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    rerender(<OrderDetailPending orderId="43" />);

    await act(async () => second.resolve(ORDER_43));
    await act(async () => first.resolve(ORDER_42));

    expect(screen.getByTestId('order-detail-client')).toHaveTextContent('FS-43');
  });

  it('ошибка прежнего orderId после смены заказа не даёт «Заказ не найден»', async () => {
    const first = deferred<Order>();
    getById.mockImplementation(id =>
      id === '42' ? first.promise : new Promise<Order>(() => undefined)
    );

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    rerender(<OrderDetailPending orderId="43" />);

    await act(async () => first.reject(httpError(404)));

    expect(notFound).not.toHaveBeenCalled();
    expect(shown('spinner')).toBe(true);
  });

  it('смена orderId сбрасывает состояние: заказ прежнего id не показывается, новый грузится', async () => {
    getById.mockResolvedValueOnce(ORDER_42);
    const second = deferred<Order>();
    getById.mockReturnValueOnce(second.promise);

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    await flush();
    expect(screen.getByTestId('order-detail-client')).toHaveTextContent('FS-42');

    rerender(<OrderDetailPending orderId="43" />);

    expect(shown('order-detail-client')).toBe(false);
    expect(shown('spinner')).toBe(true);
    expect(getById).toHaveBeenLastCalledWith('43');

    await act(async () => second.resolve(ORDER_43));
    expect(screen.getByTestId('order-detail-client')).toHaveTextContent('FS-43');
  });

  it('смена orderId после «Заказ не найден» сбрасывает его', async () => {
    getById.mockRejectedValueOnce(httpError(404));
    getById.mockReturnValueOnce(new Promise<Order>(() => undefined));

    const { rerender } = render(<OrderDetailPending orderId="42" />);
    await flush();
    expect(notFound).toHaveBeenCalled();

    vi.mocked(notFound).mockClear();
    rerender(<OrderDetailPending orderId="43" />);

    expect(notFound).not.toHaveBeenCalled();
    expect(shown('spinner')).toBe(true);
  });

  it('ответ после размонтирования не применяется и потолок снят', async () => {
    vi.useFakeTimers();
    const request = deferred<Order>();
    getById.mockReturnValue(request.promise);

    const { unmount } = render(<OrderDetailPending orderId="42" />);
    expect(getById).toHaveBeenCalledTimes(1);
    unmount();

    expect(vi.getTimerCount()).toBe(0);
    await act(async () => request.reject(httpError(404)));
    expect(notFound).not.toHaveBeenCalled();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });
});
