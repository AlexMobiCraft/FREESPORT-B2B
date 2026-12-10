'use client';

/**
 * useCapsLock — состояние Caps Lock в поле ввода.
 *
 * Состояние берётся из `getModifierState('CapsLock')` самого события, а не из
 * кода клавиши: на macOS CapsLock шлёт `keydown` при включении и `keyup` при
 * выключении, поэтому по коду клавиши нельзя понять, в какую сторону
 * переключился режим. До первого события клавиатуры или мыши в поле
 * состояние неизвестно (`null`) — надписи нет; `blur` сбрасывает его снова.
 *
 * Обработчики хука вызываются после обработчиков потребителя (`compose`),
 * чтобы `onBlur` из `register()` react-hook-form срабатывал как раньше.
 */

import { useCallback, useMemo, useState } from 'react';
import type React from 'react';

/** Текст предупреждения под полем email или пароля. */
export const CAPS_LOCK_WARNING_TEXT = 'Включён ВЕРХНИЙ РЕГИСТР';

type ModifierEvent = { getModifierState?: (key: 'CapsLock') => boolean };

export interface CapsLockHandlers<T extends Element = HTMLInputElement> {
  onKeyDown: React.KeyboardEventHandler<T>;
  onKeyUp: React.KeyboardEventHandler<T>;
  onMouseDown: React.MouseEventHandler<T>;
  onBlur: React.FocusEventHandler<T>;
}

export interface UseCapsLockReturn<T extends Element = HTMLInputElement> {
  /** true — включён, false — выключен, null — ещё неизвестно. */
  capsLock: boolean | null;
  handlers: CapsLockHandlers<T>;
}

export function useCapsLock<T extends Element = HTMLInputElement>(
  enabled = true
): UseCapsLockReturn<T> {
  const [capsLock, setCapsLock] = useState<boolean | null>(null);

  const update = useCallback(
    (event: ModifierEvent) => {
      if (!enabled || typeof event.getModifierState !== 'function') return;
      setCapsLock(event.getModifierState('CapsLock'));
    },
    [enabled]
  );

  const handlers = useMemo<CapsLockHandlers<T>>(
    () => ({
      onKeyDown: event => update(event),
      onKeyUp: event => update(event),
      onMouseDown: event => update(event),
      onBlur: () => setCapsLock(null),
    }),
    [update]
  );

  return { capsLock: enabled ? capsLock : null, handlers };
}

/**
 * Склеивает обработчик потребителя с обработчиком хука: сначала потребитель,
 * затем хук. Ни один не заменяет другой.
 */
export function composeHandlers<E>(
  consumer: ((event: E) => unknown) | undefined,
  own: (event: E) => void
): (event: E) => void {
  return (event: E) => {
    consumer?.(event);
    own(event);
  };
}
