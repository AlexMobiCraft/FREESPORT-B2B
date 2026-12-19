import { clsx, type ClassValue } from 'clsx';
import { extendTailwindMerge } from 'tailwind-merge';

/**
 * Типографические классы проекта из `@layer utilities` в `globals.css`.
 * Без этого списка tailwind-merge принимает `text-body-m` за цвет текста и выбрасывает
 * его рядом с `text-text-primary`, `text-white`, `text-primary` — или сам выбрасывает цвет.
 * Список зеркалит `globals.css`: объявляешь новый `.text-*` размер — добавь его сюда.
 */
const FONT_SIZE_TOKENS = [
  'display-l',
  'display-m',
  'headline-l',
  'headline-m',
  'title-l',
  'title-m',
  'body-l',
  'body-m',
  'body-s',
  'body-xs',
  'caption',
];

const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      'font-size': [{ text: FONT_SIZE_TOKENS }],
    },
  },
});

/**
 * Utility function для объединения и нормализации Tailwind CSS классов
 * Использует clsx для условного объединения и tailwind-merge для разрешения конфликтов
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
