/**
 * Серверная авторизация страницы товара: кандидаты из cookie и роль по выбранному заголовку.
 *
 * Неизвестная роль превращается в `retail`, поэтому каждая новая роль обязана быть в списке
 * допустимых: иначе VIP-клиент увидит розницу при серверном рендеринге.
 *
 * Токен, который нельзя отправить (мусор, не JWT, без числового `exp`, просрочен, символы вне
 * ASCII), признаком сессии не считается и до заголовка `Authorization` не доходит: иначе
 * Node бросил бы TypeError на заголовке, и страница товара отвечала бы 404.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cookieGet = vi.fn();

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ get: cookieGet })),
}));

import { inspect } from 'node:util';
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from 'axios';
import {
  describeServerRequestError,
  getServerAuthCandidates,
  getUserRole,
  isUsableAccessToken,
} from '../server-auth';

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0);
const nowSec = Math.floor(NOW / 1000);

const b64url = (value: string) => Buffer.from(value, 'utf8').toString('base64url');
const HEADER = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));

/** JWT с заданным payload; подпись произвольная — фронт её не проверяет. */
function jwt(payload: unknown, signature = 'c2lnbmF0dXJl') {
  return `${HEADER}.${b64url(JSON.stringify(payload))}.${signature}`;
}

function setCookies(values: Record<string, string>) {
  cookieGet.mockImplementation((name: string) =>
    name in values ? { name, value: values[name] } : undefined
  );
}

describe('isUsableAccessToken', () => {
  it('годен токен с exp в будущем', () => {
    expect(isUsableAccessToken(jwt({ exp: nowSec + 3600 }), NOW)).toBe(true);
  });

  it('просроченный токен не годен', () => {
    expect(isUsableAccessToken(jwt({ exp: nowSec - 1 }), NOW)).toBe(false);
  });

  it('токен, истекающий в пределах запаса 30 с, не годен', () => {
    expect(isUsableAccessToken(jwt({ exp: nowSec + 29 }), NOW)).toBe(false);
    expect(isUsableAccessToken(jwt({ exp: nowSec + 31 }), NOW)).toBe(true);
  });

  it.each([
    ['отсутствует', undefined],
    ['пустая строка', ''],
    ['пробелы', '   '],
    ['"undefined"', 'undefined'],
    ['"null"', 'null'],
  ])('мусор (%s) не годен', (_label, value) => {
    expect(isUsableAccessToken(value, NOW)).toBe(false);
  });

  it.each([
    ['два сегмента', `${HEADER}.${b64url(JSON.stringify({ exp: nowSec + 3600 }))}`],
    ['четыре сегмента', `${jwt({ exp: nowSec + 3600 })}.extra`],
    ['битый base64 в payload', `${HEADER}.abc.c2ln`],
    ['payload не JSON', `${HEADER}.${b64url('not json')}.c2ln`],
    ['payload — число, а не объект', `${HEADER}.${b64url('42')}.c2ln`],
    ['payload — null', `${HEADER}.${b64url('null')}.c2ln`],
    ['нет exp', jwt({ user_id: 1 })],
    ['exp строкой', jwt({ exp: String(nowSec + 3600) })],
    ['exp не число', jwt({ exp: null })],
    ['символы вне base64url', `${HEADER}.${b64url(JSON.stringify({ exp: nowSec + 3600 }))}.a+b/c=`],
  ])('нечитаемый токен (%s) не годен', (_label, token) => {
    expect(isUsableAccessToken(token, NOW)).toBe(false);
  });

  /**
   * Сегмент длины, кратной 4, плюс один символ: остаток 1 невозможен для base64url. Декодер
   * молча отбрасывает лишние 6 бит, поэтому без проверки длины payload распарсился бы.
   */
  function overlongSegment(json: string) {
    let padded = json;
    while (padded.length % 3 !== 0) padded += ' ';
    return `${b64url(padded)}A`;
  }

  it.each([
    ['заголовок', () => `${overlongSegment('{"alg":"HS256"}')}.${b64url(`{"exp":${nowSec + 3600}}`)}.c2ln`],
    ['payload', () => `${HEADER}.${overlongSegment(`{"exp":${nowSec + 3600}}`)}.c2ln`],
    ['подпись', () => jwt({ exp: nowSec + 3600 }, 'c2lnb')],
  ])('сегмент (%s) невозможной для base64url длины не годен', (_label, makeToken) => {
    const token = makeToken();
    expect(token.split('.').some(segment => segment.length % 4 === 1)).toBe(true);
    expect(isUsableAccessToken(token, NOW)).toBe(false);
  });

  it('сегменты всех возможных длин (остаток 0, 2, 3) годны', () => {
    for (const signature of ['c2ln', 'c2lnbg', 'c2lnbmE']) {
      expect(isUsableAccessToken(jwt({ exp: nowSec + 3600 }, signature), NOW)).toBe(true);
    }
  });

  it('кириллица в подписи при валидных заголовке и payload не годна', () => {
    expect(isUsableAccessToken(jwt({ exp: nowSec + 3600 }, 'подпись'), NOW)).toBe(false);
  });
});

describe('getServerAuthCandidates', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    cookieGet.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('живой JWT и сессия: сначала Bearer, затем sessionid — отдельными кандидатами', async () => {
    const token = jwt({ exp: nowSec + 3600 });
    setCookies({ accessToken: token, sessionid: 's-1', refreshToken: 'r-1' });

    expect(await getServerAuthCandidates()).toEqual({
      candidates: [{ Authorization: `Bearer ${token}` }, { Cookie: 'sessionid=s-1' }],
      hasRefreshCookie: true,
    });
  });

  it('просроченный JWT не отправляется, остаётся sessionid', async () => {
    setCookies({ accessToken: jwt({ exp: nowSec - 60 }), sessionid: 's-1' });

    expect(await getServerAuthCandidates()).toEqual({
      candidates: [{ Cookie: 'sessionid=s-1' }],
      hasRefreshCookie: false,
    });
  });

  it('просроченный JWT без сессии с refreshToken: кандидатов нет, refresh-cookie есть', async () => {
    setCookies({ accessToken: jwt({ exp: nowSec - 60 }), refreshToken: 'r-1' });

    expect(await getServerAuthCandidates()).toEqual({ candidates: [], hasRefreshCookie: true });
  });

  it('гость без cookie: кандидатов нет, refresh-cookie нет', async () => {
    setCookies({});

    expect(await getServerAuthCandidates()).toEqual({ candidates: [], hasRefreshCookie: false });
  });

  it.each(['undefined', 'null', ''])(
    'мусорные accessToken и refreshToken (%j) — как без токенов',
    async garbage => {
      setCookies({ accessToken: garbage, refreshToken: garbage });

      expect(await getServerAuthCandidates()).toEqual({ candidates: [], hasRefreshCookie: false });
    }
  );

  it('нечитаемый accessToken с кириллицей не доходит до Authorization', async () => {
    setCookies({ accessToken: jwt({ exp: nowSec + 3600 }, 'подпись'), sessionid: 's-1' });

    const { candidates } = await getServerAuthCandidates();

    expect(candidates).toEqual([{ Cookie: 'sessionid=s-1' }]);
  });

  it('fs_session не читается: эту cookie никто не ставит', async () => {
    setCookies({ fs_session: 'legacy' });

    expect(await getServerAuthCandidates()).toEqual({ candidates: [], hasRefreshCookie: false });
    expect(cookieGet).not.toHaveBeenCalledWith('fs_session');
  });
});

describe('getUserRole', () => {
  const fetchMock = vi.fn();

  function mockProfile(body: unknown, ok = true) {
    fetchMock.mockImplementation(async () => ({ ok, json: async () => body }));
  }

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    'retail',
    'wholesale_level1',
    'wholesale_level4',
    'trainer',
    'federation_rep',
    'vip',
    'special_price',
    'dealer',
    'admin',
    'unregistered',
  ])('отдаёт роль %s из профиля', async role => {
    mockProfile({ role });

    expect(await getUserRole({ Cookie: 'sessionid=s-1' })).toBe(role);
  });

  it('неизвестная роль превращается в retail', async () => {
    mockProfile({ role: 'no_such_role' });

    expect(await getUserRole({ Cookie: 'sessionid=s-1' })).toBe('retail');
  });

  it('шлёт ровно выбранный заголовок: Bearer без Cookie', async () => {
    mockProfile({ role: 'vip' });

    await getUserRole({ Authorization: 'Bearer t-1' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:8001/api/v1/users/profile/');
    expect(init.headers).toEqual({
      'Content-Type': 'application/json',
      Authorization: 'Bearer t-1',
    });
  });

  it('шлёт ровно выбранный заголовок: Cookie без Bearer', async () => {
    mockProfile({ role: 'vip' });

    await getUserRole({ Cookie: 'sessionid=s-1' });

    expect(fetchMock.mock.calls[0][1].headers).toEqual({
      'Content-Type': 'application/json',
      Cookie: 'sessionid=s-1',
    });
  });

  it('без заголовков — guest, без запроса к API', async () => {
    mockProfile({ role: 'vip' });

    expect(await getUserRole()).toBe('guest');
    expect(await getUserRole({})).toBe('guest');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ошибка профиля (401) — guest', async () => {
    mockProfile({ role: 'vip' }, false);

    expect(await getUserRole({ Authorization: 'Bearer revoked' })).toBe('guest');
  });

  it('сбой сети — guest', async () => {
    fetchMock.mockRejectedValue(new Error('network'));

    expect(await getUserRole({ Cookie: 'sessionid=s-1' })).toBe('guest');
  });
});

describe('describeServerRequestError', () => {
  it('ошибка Axios: статус, метод и путь без заголовков запроса', () => {
    const config = {
      method: 'get',
      baseURL: 'http://backend:8000/api/v1',
      url: '/products/missing/',
      headers: new AxiosHeaders({ Authorization: 'Bearer secret-jwt', Cookie: 'sessionid=s-1' }),
    } as InternalAxiosRequestConfig;
    const error = new AxiosError('Request failed with status code 404', 'ERR_BAD_REQUEST', config);
    error.response = {
      status: 404,
      statusText: 'Not Found',
      data: {},
      headers: {},
      config,
    };

    const summary = describeServerRequestError(error);

    expect(summary).toEqual({
      name: 'AxiosError',
      code: 'ERR_BAD_REQUEST',
      status: 404,
      method: 'GET',
      baseURL: 'http://backend:8000/api/v1',
      url: '/products/missing/',
      message: 'Request failed with status code 404',
    });
    const logged = inspect(summary, { depth: Infinity });
    expect(logged).not.toContain('secret-jwt');
    expect(logged).not.toContain('sessionid');
  });

  it('прочая ошибка: имя и сообщение; не ошибка — только её тип', () => {
    expect(describeServerRequestError(new TypeError('boom'))).toEqual({
      name: 'TypeError',
      message: 'boom',
    });
    expect(describeServerRequestError({ headers: { Authorization: 'Bearer x' } })).toEqual({
      error: 'object',
    });
  });
});
