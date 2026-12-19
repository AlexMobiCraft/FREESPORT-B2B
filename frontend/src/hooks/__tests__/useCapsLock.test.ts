import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { composeHandlers, useCapsLock } from '../useCapsLock';

const event = (caps: boolean) =>
  ({ getModifierState: (key: string) => key === 'CapsLock' && caps }) as never;

describe('useCapsLock', () => {
  it('до первого события состояние неизвестно', () => {
    const { result } = renderHook(() => useCapsLock());
    expect(result.current.capsLock).toBeNull();
  });

  it('берёт состояние из keydown, keyup и mousedown', () => {
    const { result } = renderHook(() => useCapsLock());

    act(() => result.current.handlers.onKeyDown(event(true)));
    expect(result.current.capsLock).toBe(true);

    // macOS: выключение CapsLock приходит keyup — состояние из события
    act(() => result.current.handlers.onKeyUp(event(false)));
    expect(result.current.capsLock).toBe(false);

    act(() => result.current.handlers.onMouseDown(event(true)));
    expect(result.current.capsLock).toBe(true);
  });

  it('blur сбрасывает состояние', () => {
    const { result } = renderHook(() => useCapsLock());
    act(() => result.current.handlers.onKeyDown(event(true)));
    act(() => result.current.handlers.onBlur({} as never));
    expect(result.current.capsLock).toBeNull();
  });

  it('выключенный хук ничего не показывает', () => {
    const { result } = renderHook(() => useCapsLock(false));
    act(() => result.current.handlers.onKeyDown(event(true)));
    expect(result.current.capsLock).toBeNull();
  });

  it('composeHandlers вызывает обработчик потребителя, затем свой', () => {
    const calls: string[] = [];
    const handler = composeHandlers(
      vi.fn(() => calls.push('consumer')),
      () => calls.push('own')
    );
    handler('e');
    expect(calls).toEqual(['consumer', 'own']);
    expect(() => composeHandlers(undefined, () => undefined)('e')).not.toThrow();
  });
});
