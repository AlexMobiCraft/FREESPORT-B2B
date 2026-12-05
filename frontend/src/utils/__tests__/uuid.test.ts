import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateUuid, uuidFromRandomValues } from '../uuid';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('generateUuid', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('в защищённом контексте берёт crypto.randomUUID', () => {
    const randomUUID = vi.fn(() => '11111111-2222-4333-8444-555555555555');
    vi.stubGlobal('crypto', { randomUUID, getRandomValues: vi.fn() });

    expect(generateUuid()).toBe('11111111-2222-4333-8444-555555555555');
    expect(randomUUID).toHaveBeenCalledOnce();
  });

  it('без randomUUID (HTTP по IP) собирает v4 из getRandomValues', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: <T extends ArrayBufferView>(array: T) => array,
    });

    // Нули: видны только биты версии и варианта
    expect(generateUuid()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('запасной вариант даёт корректный v4 на случайных байтах', () => {
    const fallback = uuidFromRandomValues({
      getRandomValues: <T extends ArrayBufferView>(array: T) => {
        new Uint8Array(array.buffer).fill(0xff);
        return array;
      },
    });

    expect(fallback).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(fallback).toMatch(UUID_V4);
    expect(uuidFromRandomValues(globalThis.crypto)).toMatch(UUID_V4);
  });
});
