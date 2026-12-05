import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cookieValues = new Map<string, string>();
vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) =>
      cookieValues.has(name) ? { name, value: cookieValues.get(name) } : undefined,
  })),
}));

const redirect = vi.hoisted(() =>
  vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  })
);
vi.mock('next/navigation', () => ({ redirect }));

import RootPage from '../page';

/** JWT с заданным exp; подпись произвольная — фронт её не проверяет */
const jwt = (exp: number) => {
  const b64url = (value: string) =>
    btoa(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify({ exp }))}.c2ln`;
};
const nowSec = () => Math.floor(Date.now() / 1000);

describe('RootPage: вошедшие обходят заглушку coming_soon', () => {
  beforeEach(() => {
    cookieValues.clear();
    redirect.mockClear();
    vi.stubEnv('ACTIVE_THEME', 'coming_soon');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const redirectTarget = async () => {
    await expect(RootPage()).rejects.toThrow('NEXT_REDIRECT');
    expect(redirect).toHaveBeenCalledTimes(1);
    return redirect.mock.calls[0][0];
  };

  it('действующий accessToken без refreshToken → /home', async () => {
    cookieValues.set('accessToken', jwt(nowSec() + 3600));

    expect(await redirectTarget()).toBe('/home');
  });

  it('просроченный accessToken без refreshToken → /coming-soon', async () => {
    cookieValues.set('accessToken', jwt(nowSec() - 60));

    expect(await redirectTarget()).toBe('/coming-soon');
  });

  it('refreshToken → /home', async () => {
    cookieValues.set('refreshToken', 'token');

    expect(await redirectTarget()).toBe('/home');
  });
});
