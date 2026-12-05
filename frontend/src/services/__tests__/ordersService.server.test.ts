/**
 * Серверная загрузка заказа: цепочка кандидатов авторизации «Bearer → sessionid → аноним».
 *
 * Каждый запрос несёт ровно одного кандидата: DRF первым проверяет JWT и на просроченный или
 * отозванный Bearer отвечает 401, не глядя на живую сессию. Итог «все получили 401» отличается
 * от 404 и сбоя: на нём страница заказа ждёт восстановления сессии в браузере.
 *
 * Окружение node, как у серверного рендера: в happy-dom fetch срезает запрещённый заголовок Cookie.
 *
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { cookies } from 'next/headers';
import { server } from '@/__mocks__/api/server';
import { getOrderByIdServer, getOrdersServer } from '../ordersService.server';

vi.mock('next/headers', () => ({
  cookies: vi.fn(),
}));

const API_BASE_URL = 'http://localhost:8001/api/v1';
const SESSION_ID = 'live-session';

const b64url = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
const jwt = (exp: number, signature = 'c2ln') =>
  `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp, user_id: 4630 }))}.${signature}`;
const now = () => Math.floor(Date.now() / 1000);

/** Живой JWT клиента. */
const LIVE_TOKEN = jwt(now() + 3600);
/** Валиден по exp, но backend его отверг (jti в blacklist). */
const REVOKED_TOKEN = jwt(now() + 3600, 'cmV2b2tlZA');
/** Просрочен: не отправляется вовсе. */
const EXPIRED_TOKEN = jwt(now() - 60);

const ORDER = { id: 42, order_number: 'FS-42', items: [] };

type SeenRequest = { authorization: string | null; cookie: string | null };

/** Заголовки авторизации каждого запроса заказа. */
let seen: SeenRequest[] = [];

/**
 * Backend: заказ отдаётся живому Bearer и живой сессии; отвергнутому Bearer, чужой сессии и
 * анониму — 401; запросу с Bearer и sessionid разом — 400 (так не шлём).
 */
function serveOrder(overrides: { status?: number } = {}) {
  seen = [];
  server.use(
    http.get(`${API_BASE_URL}/orders/:id/`, ({ request }) => {
      const authorization = request.headers.get('authorization');
      const cookie = request.headers.get('cookie');
      seen.push({ authorization, cookie });
      if (overrides.status) return HttpResponse.json({}, { status: overrides.status });
      if (authorization && cookie) return HttpResponse.json({}, { status: 400 });
      if (authorization === `Bearer ${LIVE_TOKEN}`) return HttpResponse.json(ORDER);
      if (cookie === `sessionid=${SESSION_ID}`) return HttpResponse.json(ORDER);
      return HttpResponse.json({ detail: 'unauthorized' }, { status: 401 });
    })
  );
}

function openCookies(values: Record<string, string>) {
  vi.mocked(cookies).mockResolvedValue({
    get: (name: string) => (name in values ? { name, value: values[name] } : undefined),
    // Все cookie разом сервис больше не читает: getAll в моке нет
  } as unknown as Awaited<ReturnType<typeof cookies>>);
}

describe('getOrderByIdServer — цепочка кандидатов авторизации', () => {
  beforeEach(() => {
    serveOrder();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('просроченный accessToken и живая sessionid — запрос по sessionid без Authorization', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, sessionid: SESSION_ID, refreshToken: 'r' });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: ORDER, unauthorized: false });
    expect(seen).toEqual([{ authorization: null, cookie: `sessionid=${SESSION_ID}` }]);
  });

  it('годный Bearer — запрос без Cookie', async () => {
    openCookies({ accessToken: LIVE_TOKEN, sessionid: SESSION_ID, refreshToken: 'r' });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: ORDER, unauthorized: false });
    expect(seen).toEqual([{ authorization: `Bearer ${LIVE_TOKEN}`, cookie: null }]);
  });

  it('401 на Bearer — повтор по sessionid, без Bearer', async () => {
    openCookies({ accessToken: REVOKED_TOKEN, sessionid: SESSION_ID });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: ORDER, unauthorized: false });
    expect(seen).toEqual([
      { authorization: `Bearer ${REVOKED_TOKEN}`, cookie: null },
      { authorization: null, cookie: `sessionid=${SESSION_ID}` },
    ]);
  });

  it.each([
    ['два сегмента', `${b64url('{"alg":"HS256"}')}.${b64url(`{"exp":${now() + 3600}}`)}`],
    ['нет exp', `${b64url('{"alg":"HS256"}')}.${b64url('{"user_id":1}')}.c2ln`],
    ['кириллица в подписи', `${LIVE_TOKEN.slice(0, LIVE_TOKEN.lastIndexOf('.'))}.подпись`],
    ['строка undefined', 'undefined'],
  ])('нечитаемый accessToken (%s) не отправляется', async (_case, token) => {
    openCookies({ accessToken: token, sessionid: SESSION_ID });

    const result = await getOrderByIdServer('42');

    expect(result.order).toEqual(ORDER);
    expect(seen).toEqual([{ authorization: null, cookie: `sessionid=${SESSION_ID}` }]);
  });

  it('все кандидаты и аноним получили 401 — итог unauthorized, в конце анонимный запрос', async () => {
    openCookies({ accessToken: REVOKED_TOKEN, sessionid: 'dead-session', refreshToken: 'r' });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: null, unauthorized: true });
    expect(seen).toEqual([
      { authorization: `Bearer ${REVOKED_TOKEN}`, cookie: null },
      { authorization: null, cookie: 'sessionid=dead-session' },
      { authorization: null, cookie: null },
    ]);
  });

  it('просроченный JWT без сессии — один анонимный запрос, итог unauthorized', async () => {
    openCookies({ accessToken: EXPIRED_TOKEN, refreshToken: 'r' });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: null, unauthorized: true });
    expect(seen).toEqual([{ authorization: null, cookie: null }]);
  });

  it('404 — order null без unauthorized, следующий кандидат не запрашивается', async () => {
    serveOrder({ status: 404 });
    openCookies({ accessToken: LIVE_TOKEN, sessionid: SESSION_ID });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: null, unauthorized: false });
    expect(seen).toHaveLength(1);
  });

  it('сбой backend (500) — order null без unauthorized', async () => {
    serveOrder({ status: 500 });
    openCookies({ sessionid: SESSION_ID });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: null, unauthorized: false });
    expect(seen).toHaveLength(1);
  });

  it('сбой сети — order null без unauthorized, следующий кандидат не запрашивается', async () => {
    let calls = 0;
    server.use(
      http.get(`${API_BASE_URL}/orders/:id/`, () => {
        calls += 1;
        return HttpResponse.error();
      })
    );
    openCookies({ accessToken: LIVE_TOKEN, sessionid: SESSION_ID });

    const result = await getOrderByIdServer('42');

    expect(result).toEqual({ order: null, unauthorized: false });
    expect(calls).toBe(1);
  });
});

describe('getOrdersServer — та же цепочка', () => {
  it('просроченный accessToken и живая sessionid — список по sessionid', async () => {
    const lists: SeenRequest[] = [];
    server.use(
      http.get(`${API_BASE_URL}/orders/`, ({ request }) => {
        lists.push({
          authorization: request.headers.get('authorization'),
          cookie: request.headers.get('cookie'),
        });
        return HttpResponse.json({ count: 0, next: null, previous: null, results: [] });
      })
    );
    openCookies({ accessToken: EXPIRED_TOKEN, sessionid: SESSION_ID });

    const result = await getOrdersServer({ page: 1 });

    expect(result?.count).toBe(0);
    expect(lists).toEqual([{ authorization: null, cookie: `sessionid=${SESSION_ID}` }]);
  });
});
