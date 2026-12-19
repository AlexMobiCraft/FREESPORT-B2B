/**
 * Страж типографики: каждый `text-<display|headline|title|body|caption>[-размер]` в разметке
 * обязан быть объявлен в `globals.css`. Иначе Tailwind класс не строит, он тихо ничего не делает,
 * а `cn()` ещё и может принять его за цвет текста.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '..');

const TYPOGRAPHY_CLASS = /(?<![\w-])(?:[\w[\]:-]+:)*(text-(?:display|headline|title|body|caption)(?:-[a-z]+)?)(?![\w-])/g;

function declaredTypographyClasses(): Set<string> {
  const css = readFileSync(join(SRC, 'app', 'globals.css'), 'utf8');
  const start = css.indexOf('@layer utilities');
  if (start === -1) throw new Error('В globals.css не найден `@layer utilities`');
  const layer = css.slice(start);
  return new Set([...layer.matchAll(/^\s*\.(text-[a-z]+(?:-[a-z]+)?)\s*\{/gm)].map(m => m[1]));
}

function sourceFiles(): string[] {
  return (readdirSync(SRC, { recursive: true }) as string[])
    .map(path => path.replace(/\\/g, '/'))
    .filter(path => /\.(ts|tsx)$/.test(path))
    .filter(path => !/(^|\/)__tests__\//.test(path) && !/\.(test|spec|stories)\.tsx?$/.test(path));
}

describe('типографические классы в разметке', () => {
  it('все объявлены в globals.css', () => {
    const declared = declaredTypographyClasses();
    // Страховка от пустой выборки: regexp не должен молча перестать находить классы
    expect(declared.size).toBeGreaterThanOrEqual(11);

    const undeclared: string[] = [];
    for (const file of sourceFiles()) {
      const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        for (const match of line.matchAll(TYPOGRAPHY_CLASS)) {
          if (!declared.has(match[1])) undeclared.push(`${file}:${index + 1} ${match[1]}`);
        }
      });
    }

    // Если упало: замени класс существующим токеном или объяви его в globals.css
    // (и добавь в FONT_SIZE_TOKENS в utils/cn.ts). Динамические имена (`text-body-${x}`) тест не видит.
    expect(undeclared).toEqual([]);
  });
});
