import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cn } from '../cn';

describe('cn', () => {
  it('склеивает классы и отбрасывает ложные значения', () => {
    expect(cn('p-4', false && 'hidden', undefined, ['mt-2'])).toBe('p-4 mt-2');
  });

  it('оставляет из конфликтующих утилит последнюю', () => {
    expect(cn('p-2', 'p-4')).toBe('p-4');
    expect(cn('text-red-500', 'text-blue-500')).toBe('text-blue-500');
  });

  describe('типографические классы проекта', () => {
    it('не отбрасывает text-body-m рядом с цветом текста', () => {
      expect(cn('text-body-m text-text-primary select-none')).toBe(
        'text-body-m text-text-primary select-none'
      );
      expect(cn('text-body-m', 'text-text-secondary')).toBe('text-body-m text-text-secondary');
    });

    it('не отбрасывает цвет, если размер идёт после него', () => {
      expect(cn('text-text-primary', 'text-body-m')).toBe('text-text-primary text-body-m');
    });

    it('не путает размер с цветом в произвольном значении и в text-white / text-primary', () => {
      expect(cn('text-title-m text-[var(--color-text-primary)]')).toBe(
        'text-title-m text-[var(--color-text-primary)]'
      );
      expect(cn('text-body-s font-medium text-white')).toBe('text-body-s font-medium text-white');
      expect(cn('text-body-m sm:text-body-l text-primary')).toBe(
        'text-body-m sm:text-body-l text-primary'
      );
    });

    it('считает размеры проекта конфликтующими между собой и со стандартными', () => {
      expect(cn('text-body-m', 'text-body-s')).toBe('text-body-s');
      expect(cn('text-sm', 'text-body-m')).toBe('text-body-m');
      expect(cn('text-body-m', 'text-lg')).toBe('text-lg');
    });

    it('не склеивает размеры на разных брейкпоинтах', () => {
      expect(cn('text-body-s', 'sm:text-body-l')).toBe('text-body-s sm:text-body-l');
    });

    it('знает каждый .text-* размер, объявленный в globals.css', () => {
      const css = readFileSync(resolve(__dirname, '../../app/globals.css'), 'utf8');
      const layer = css.slice(css.indexOf('@layer utilities'));
      const classes = [
        ...new Set(
          [...layer.matchAll(/^\s*\.(text-[a-z]+(?:-[a-z]+)?)\s*\{/gm)].map((match) => match[1])
        ),
      ];

      // Страховка от пустой выборки: regexp не должен молча перестать находить классы
      expect(classes.length).toBeGreaterThanOrEqual(11);
      for (const className of classes) {
        expect(cn(className, 'text-text-primary'), className).toBe(`${className} text-text-primary`);
      }
    });
  });
});
