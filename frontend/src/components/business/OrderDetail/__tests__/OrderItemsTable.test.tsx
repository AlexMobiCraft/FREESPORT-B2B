/**
 * OrderItemsTable: размер и цвет из снимка заказа (spec-variant-attributes-in-order-and-cart)
 *
 * jsdom рисует обе разметки сразу — desktop-таблицу и mobile-карточки,
 * поэтому строк размера и цвета по две на позицию.
 */

import { render, screen, within } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import { OrderItemsTable } from '../OrderItemsTable';
import type { OrderItem } from '@/types/order';

function makeItem(overrides: Partial<OrderItem>): OrderItem {
  return {
    id: 1,
    product: { id: 101, name: 'Товар' },
    variant: null,
    product_name: 'Товар',
    product_sku: 'SKU-1',
    variant_info: '',
    variant_size: '',
    variant_color: '',
    quantity: 1,
    unit_price: '100',
    total_price: '100',
    ...overrides,
  };
}

const items: OrderItem[] = [
  makeItem({
    id: 1,
    product_name: 'Кроссовки',
    product_sku: 'SKU-BOTH',
    variant_info: 'Размер: L, Цвет: Черный',
    variant_size: 'L',
    variant_color: 'Черный',
  }),
  makeItem({
    id: 2,
    product_name: 'Брюки',
    product_sku: 'SKU-SIZE',
    variant_info: 'Размер: 32',
    variant_size: '32',
  }),
  makeItem({ id: 3, product_name: 'Мяч', product_sku: 'SKU-NONE' }),
];

describe('OrderItemsTable — размер и цвет', () => {
  it('desktop: колонка «Размер / Цвет» вместо «Артикул»', () => {
    render(<OrderItemsTable items={items} />);

    expect(screen.getByRole('columnheader', { name: 'Размер / Цвет' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Артикул' })).not.toBeInTheDocument();
  });

  it('по две строки размера и цвета на позицию (desktop + mobile)', () => {
    render(<OrderItemsTable items={items} />);

    const sizes = screen.getAllByTestId('order-item-size').map(el => el.textContent);
    const colors = screen.getAllByTestId('order-item-color').map(el => el.textContent);

    expect(sizes).toHaveLength(items.length * 2);
    expect(colors).toHaveLength(items.length * 2);
    // Первая половина — desktop-таблица, вторая — mobile-карточки, порядок позиций тот же
    const expectedSizes = ['Размер: L', 'Размер: 32', 'Размер: —'];
    const expectedColors = ['Цвет: Черный', 'Цвет: —', 'Цвет: —'];
    expect(sizes).toEqual([...expectedSizes, ...expectedSizes]);
    expect(colors).toEqual([...expectedColors, ...expectedColors]);
  });

  it('desktop: артикул «Арт: …» под названием, строки варианта — в своей ячейке', () => {
    render(<OrderItemsTable items={items} />);

    const row = screen.getByRole('row', { name: /Брюки/ });
    const [productCell, variantCell] = within(row).getAllByRole('cell');

    expect(within(productCell).getByText('Брюки')).toBeInTheDocument();
    expect(within(productCell).getByText('Арт: SKU-SIZE')).toBeInTheDocument();
    expect(variantCell).toHaveClass('whitespace-nowrap');
    expect(within(variantCell).getByTestId('order-item-size')).toHaveTextContent('Размер: 32');
    expect(within(variantCell).getByTestId('order-item-color')).toHaveTextContent('Цвет: —');
  });

  it('пустой артикул — «Арт: —»', () => {
    render(<OrderItemsTable items={[makeItem({ product_sku: '' })]} />);

    expect(screen.getByText('Арт: —')).toBeInTheDocument();
  });

  it('артикул есть только в desktop-разметке', () => {
    render(<OrderItemsTable items={items} />);

    for (const sku of ['SKU-BOTH', 'SKU-SIZE', 'SKU-NONE']) {
      const nodes = screen.getAllByText(new RegExp(sku));
      expect(nodes).toHaveLength(1);
      expect(nodes[0]).toHaveTextContent(`Арт: ${sku}`);
      expect(nodes[0].closest('table')).not.toBeNull();
    }
    expect(screen.queryByText(/Артикул:/)).not.toBeInTheDocument();
  });

  it('текст варианта выводится как данные, без разметки', () => {
    render(
      <OrderItemsTable
        items={[makeItem({ variant_size: '<b>XL</b>', variant_color: '<i>Синий</i>' })]}
      />
    );

    expect(screen.getAllByText('Размер: <b>XL</b>')).toHaveLength(2);
    expect(document.querySelector('b')).toBeNull();
  });
});
