import Link from 'next/link';
import type { OrderCartItemProblem } from '@/services/ordersService';

/**
 * Название строки: товар, затем в скобках цвет / размер и артикул товара
 * (пустые опускаются). Артикул один на товар и варианты не различает.
 */
export function cartProblemLabel(item: OrderCartItemProblem): string {
  const traits = [item.color_name, item.size_value].filter(Boolean).join(' / ');
  const details = [traits, item.sku ? `арт. ${item.sku}` : ''].filter(Boolean).join(', ');
  return details ? `${item.product_name} (${details})` : item.product_name;
}

/** Что не так с позицией — по порядку проверки из ответа `cart_items_unavailable`. */
export function cartProblemText(item: OrderCartItemProblem): string {
  if (item.problem === 'unavailable') {
    return 'товар больше недоступен';
  }
  if (item.problem === 'insufficient_stock') {
    if (item.available === 0) {
      return `нет в наличии, запрошено ${item.requested} шт.`;
    }
    if (item.min_quantity !== null) {
      return `доступно ${item.available} шт. при минимуме ${item.min_quantity} шт. — позицию не заказать, удалите её`;
    }
    return `доступно ${item.available} шт., запрошено ${item.requested} шт.`;
  }
  return `минимум ${item.min_quantity} шт., в корзине ${item.requested} шт.`;
}

export interface CartProblemsMessageProps {
  /** Вводный абзац над списком */
  intro: string;
  items: OrderCartItemProblem[];
}

/**
 * Позиции корзины, которые нельзя заказать (ответ 400 `cart_items_unavailable`).
 * Выводится на чекауте; список выводится полностью, под ним — ссылка «Перейти в корзину».
 * Страница корзины вместо него подсвечивает сами позиции по `order_problem`.
 *
 * Ссылка — Next `Link`, а не `<a>`: черновик формы чекаута живёт в памяти модуля
 * и пережил бы только клиентский переход.
 */
export function CartProblemsMessage({ intro, items }: CartProblemsMessageProps) {
  return (
    <>
      <p>{intro}</p>
      {items.length > 0 && (
        <ul className="mt-2 list-disc space-y-1 pl-5" aria-label="Проблемные позиции">
          {items.map(item => (
            <li key={item.variant_id}>{`${cartProblemLabel(item)}: ${cartProblemText(item)}`}</li>
          ))}
        </ul>
      )}
      <p className="mt-2">
        <Link href="/cart" className="font-semibold text-primary underline hover:no-underline">
          Перейти в корзину
        </Link>
      </p>
    </>
  );
}
