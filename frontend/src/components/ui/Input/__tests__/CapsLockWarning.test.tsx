import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Input } from '../Input';

const WARNING = 'Включён ВЕРХНИЙ РЕГИСТР';

/**
 * Событие с заданным состоянием Caps Lock: jsdom не заполняет
 * getModifierState из init-словаря, поэтому метод подменяется на экземпляре.
 */
function fireWithCaps(
  element: Element,
  type: 'keydown' | 'keyup' | 'mousedown',
  caps: boolean
): void {
  const event =
    type === 'mousedown'
      ? new MouseEvent(type, { bubbles: true, cancelable: true })
      : new KeyboardEvent(type, { bubbles: true, cancelable: true, key: caps ? 'A' : 'CapsLock' });
  Object.defineProperty(event, 'getModifierState', {
    value: (key: string) => key === 'CapsLock' && caps,
  });
  fireEvent(element, event);
}

describe('Input: предупреждение о Caps Lock', () => {
  it.each(['email', 'password'])('поле %s показывает и скрывает надпись', type => {
    render(<Input label="Поле" type={type} />);
    const input = screen.getByLabelText('Поле');

    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();

    fireWithCaps(input, 'keydown', true);
    expect(screen.getByText(WARNING)).toBeInTheDocument();
    expect(screen.getByText(WARNING)).toHaveAttribute('aria-live', 'polite');

    fireWithCaps(input, 'keyup', false);
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();

    fireWithCaps(input, 'mousedown', true);
    expect(screen.getByText(WARNING)).toBeInTheDocument();

    fireEvent.blur(input);
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('у type="text" надписи нет', () => {
    render(<Input label="Имя" type="text" />);
    fireWithCaps(screen.getByLabelText('Имя'), 'keydown', true);
    expect(screen.queryByText(WARNING)).not.toBeInTheDocument();
  });

  it('обработчики потребителя вызываются', () => {
    const onBlur = vi.fn();
    const onKeyDown = vi.fn();
    const onKeyUp = vi.fn();
    const onMouseDown = vi.fn();
    render(
      <Input
        label="Email"
        type="email"
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onMouseDown={onMouseDown}
      />
    );
    const input = screen.getByLabelText('Email');

    fireWithCaps(input, 'keydown', true);
    fireWithCaps(input, 'keyup', true);
    fireWithCaps(input, 'mousedown', true);
    fireEvent.blur(input);

    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onKeyUp).toHaveBeenCalledTimes(1);
    expect(onMouseDown).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it('aria-describedby склеивает описание, предупреждение и значение потребителя', () => {
    render(
      <Input
        id="pwd"
        label="Пароль"
        type="password"
        helper="Не меньше 8 символов"
        aria-describedby="external-hint"
      />
    );
    const input = screen.getByLabelText('Пароль');

    expect(input).toHaveAttribute('aria-describedby', 'pwd-description external-hint');

    fireWithCaps(input, 'keydown', true);
    expect(input).toHaveAttribute('aria-describedby', 'pwd-description pwd-capslock external-hint');
    expect(document.getElementById('pwd-capslock')).toHaveTextContent(WARNING);
  });

  it('без описаний aria-describedby не ставится', () => {
    render(<Input label="Email" type="email" />);
    expect(screen.getByLabelText('Email')).not.toHaveAttribute('aria-describedby');
  });

  it('надпись не внутри контейнера поля с кнопкой «глаз»', () => {
    render(<Input id="pwd2" label="Пароль" type="password" />);
    const input = screen.getByLabelText('Пароль');
    fireWithCaps(input, 'keydown', true);

    const warning = screen.getByText(WARNING);
    const eye = screen.getByRole('button', { name: /показать пароль/i });
    expect(input.parentElement?.contains(warning)).toBe(false);
    expect(input.parentElement?.contains(eye)).toBe(true);
  });
});
