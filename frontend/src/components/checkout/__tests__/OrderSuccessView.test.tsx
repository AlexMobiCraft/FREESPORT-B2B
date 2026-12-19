/**
 * Unit-тесты для OrderSuccessView
 * Story 15.4: Страница подтверждения заказа
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { OrderSuccessView } from '../OrderSuccessView';
import type { Order } from '@/types/order';

/**
 * Мок-данные заказа для тестов (контракт backend OrderDetailSerializer)
 */
const mockOrder: Order = {
  id: 123,
  order_number: '0462026007',
  user: 1,
  customer_display_name: 'Иван Иванов',
  customer_name: 'Иван Иванов',
  customer_email: 'ivan@example.com',
  customer_phone: '+7 999 123-45-67',
  status: 'pending',
  total_amount: '15000.00',
  discount_amount: '0.00',
  delivery_cost: '0.00',
  delivery_address: 'Москва, ул. Ленина, д. 10, кв. 25, 123456',
  delivery_method: 'courier',
  delivery_date: null,
  tracking_number: '',
  payment_method: 'card',
  payment_status: 'pending',
  payment_id: '',
  notes: '',
  created_at: '2024-12-14T12:00:00Z',
  updated_at: '2024-12-14T12:00:00Z',
  items: [
    {
      id: 1,
      product: { id: 101, name: 'Кроссовки Nike Air Max' },
      product_name: 'Кроссовки Nike Air Max',
      product_sku: 'NIKE-AM-001',
      quantity: 2,
      unit_price: '5000.00',
      total_price: '10000.00',
      variant: null,
      variant_info: 'Размер: 42, Цвет: Синий',
      variant_size: '42',
      variant_color: 'Синий',
    },
    {
      id: 2,
      product: { id: 102, name: 'Футболка Adidas' },
      product_name: 'Футболка Adidas',
      product_sku: 'ADIDAS-TS-001',
      quantity: 1,
      unit_price: '5000.00',
      total_price: '5000.00',
      variant: null,
      variant_info: '',
      variant_size: '',
      variant_color: '',
    },
  ],
  subtotal: '15000.00',
  total_items: 3,
  calculated_total: '15000.00',
  can_be_cancelled: true,
  // Story 34-1/34-2: поля 1С и VAT-split
  sent_to_1c: false,
  sent_to_1c_at: null,
  status_1c: '',
  is_master: true,
  vat_group: null,
};

describe('OrderSuccessView', () => {
  describe('Rendering', () => {
    it('должен отображать номер заказа', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Заказ успешно оформлен!')).toBeInTheDocument();
      expect(screen.getByText('4620-26007')).toBeInTheDocument();
    });

    it('должен отображать статус "Новый" для pending', () => {
      render(<OrderSuccessView order={mockOrder} />);

      // pending -> "Новый"
      expect(screen.getByText('Новый')).toBeInTheDocument();
    });

    it('должен отображать заголовок "Детали заказа"', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Детали заказа')).toBeInTheDocument();
    });
  });

  describe('Items List', () => {
    it('должен отображать список товаров', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Товары:')).toBeInTheDocument();
      expect(screen.getByText('Кроссовки Nike Air Max × 2')).toBeInTheDocument();
      expect(screen.getByText('Футболка Adidas × 1')).toBeInTheDocument();
    });

    it('должен отображать размер и цвет отдельными строками под позицией', () => {
      render(<OrderSuccessView order={mockOrder} />);

      const [withVariant, withoutVariant] = screen.getAllByTestId('order-success-item-variant');
      expect(withVariant).toHaveTextContent('Размер: 42');
      expect(withVariant).toHaveTextContent('Цвет: Синий');
      expect(withVariant.querySelectorAll('p')).toHaveLength(2);
      // Без характеристик — обе строки с «—»
      expect(withoutVariant.querySelectorAll('p')[0]).toHaveTextContent(/^Размер: —$/);
      expect(withoutVariant.querySelectorAll('p')[1]).toHaveTextContent(/^Цвет: —$/);
    });

    it('показывает «—» только в строке отсутствующего значения', () => {
      const [first] = mockOrder.items;
      render(
        <OrderSuccessView
          order={{ ...mockOrder, items: [{ ...first, variant_size: '32', variant_color: '' }] }}
        />
      );

      const lines = screen.getByTestId('order-success-item-variant').querySelectorAll('p');
      expect(lines[0]).toHaveTextContent(/^Размер: 32$/);
      expect(lines[1]).toHaveTextContent(/^Цвет: —$/);
    });

    it('строки размера и цвета переносят длинное слово', () => {
      const [first] = mockOrder.items;
      render(
        <OrderSuccessView
          order={{
            ...mockOrder,
            items: [{ ...first, variant_size: 'Универсальный-размер-без-пробелов', variant_color: '' }],
          }}
        />
      );

      const lines = screen.getByTestId('order-success-item-variant').querySelectorAll('p');
      expect(lines).toHaveLength(2);
      lines.forEach((line) => expect(line).toHaveClass('break-words'));
    });

    it('цена позиции не переносится', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('10 000 ₽')).toHaveClass('shrink-0', 'whitespace-nowrap');
    });

    it('название позиции переносит длинное слово и не заходит под сумму', () => {
      const [first] = mockOrder.items;
      const longName = 'Электромиостимуляционный многофункциональный тренажёр профессиональный';
      render(
        <OrderSuccessView
          order={{ ...mockOrder, items: [{ ...first, product_name: longName }] }}
        />
      );

      const name = screen.getByText(`${longName} × 2`);
      expect(name).toHaveClass('break-words');
      // Колонка названия сжимается: без min-w-0 длинное слово растянуло бы её
      expect(name.parentElement).toHaveClass('min-w-0');
      expect(name).not.toHaveClass('truncate');
    });

    it('должен отображать цены товаров', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('10 000 ₽')).toBeInTheDocument();
      expect(screen.getByText('5 000 ₽')).toBeInTheDocument();
    });

    it('должен показывать предупреждение если товаров нет', () => {
      const orderWithoutItems: Order = {
        ...mockOrder,
        items: [],
      };

      render(<OrderSuccessView order={orderWithoutItems} />);

      expect(screen.getByText('Информация о товарах недоступна')).toBeInTheDocument();
    });
  });

  describe('Delivery Address', () => {
    it('должен отображать адрес доставки (строкой)', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Адрес доставки:')).toBeInTheDocument();
      expect(screen.getByText('Москва, ул. Ленина, д. 10, кв. 25, 123456')).toBeInTheDocument();
    });

    it('адрес доставки переносит длинное слово', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Москва, ул. Ленина, д. 10, кв. 25, 123456')).toHaveClass(
        'break-words'
      );
    });
  });

  describe('Delivery Method', () => {
    it('должен отображать способ доставки (локализованный)', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Способ доставки:')).toBeInTheDocument();
      // courier -> "Курьерская доставка"
      expect(screen.getByText('Курьерская доставка')).toBeInTheDocument();
    });

    it('должен показывать что стоимость уточняется если delivery_cost = 0', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Стоимость: Уточняется после выбора способа доставки')).toBeInTheDocument();
    });

    it('должен показывать стоимость доставки если указана', () => {
      const orderWithDeliveryCost: Order = {
        ...mockOrder,
        delivery_cost: '500.00',
      };
      render(<OrderSuccessView order={orderWithDeliveryCost} />);

      expect(screen.getByText('Стоимость: 500 ₽')).toBeInTheDocument();
    });
  });

  describe('Total Amount', () => {
    it('должен отображать итоговую сумму', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Итого:')).toBeInTheDocument();
      expect(screen.getByText('15 000 ₽')).toBeInTheDocument();
    });
  });

  describe('Info Panel', () => {
    it('должен отображать информационный блок', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Что дальше?')).toBeInTheDocument();
      expect(
        screen.getByText(/Администратор свяжется с вами в течение 24 часов/)
      ).toBeInTheDocument();
    });

    it('должен отображать список уточнений', () => {
      render(<OrderSuccessView order={mockOrder} />);

      expect(screen.getByText('Способа оплаты')).toBeInTheDocument();
      expect(screen.getByText('Точной стоимости доставки')).toBeInTheDocument();
      expect(screen.getByText('Времени доставки')).toBeInTheDocument();
    });
  });

  describe('Navigation Buttons', () => {
    it('должен отображать кнопку "Продолжить покупки"', () => {
      render(<OrderSuccessView order={mockOrder} />);

      const continueButton = screen.getByRole('button', { name: 'Продолжить покупки' });
      expect(continueButton).toBeInTheDocument();
    });

    it('должен отображать кнопку "Личный кабинет"', () => {
      render(<OrderSuccessView order={mockOrder} />);

      const profileButton = screen.getByRole('button', { name: 'Личный кабинет' });
      expect(profileButton).toBeInTheDocument();
    });

    it('кнопка "Продолжить покупки" должна вести на /catalog', () => {
      render(<OrderSuccessView order={mockOrder} />);

      const catalogLink = screen.getByRole('link', { name: 'Продолжить покупки' });
      expect(catalogLink).toHaveAttribute('href', '/catalog');
    });

    it('кнопка "Личный кабинет" должна вести на /profile/orders', () => {
      render(<OrderSuccessView order={mockOrder} />);

      const profileLink = screen.getByRole('link', { name: 'Личный кабинет' });
      expect(profileLink).toHaveAttribute('href', '/profile/orders');
    });
  });

  describe('Status Labels (backend статусы)', () => {
    it('должен отображать статус "Новый" для pending', () => {
      const pendingOrder: Order = { ...mockOrder, status: 'pending' };
      render(<OrderSuccessView order={pendingOrder} />);

      expect(screen.getByText('Новый')).toBeInTheDocument();
    });

    it('должен отображать статус "Подтверждён" для confirmed', () => {
      const confirmedOrder: Order = { ...mockOrder, status: 'confirmed' };
      render(<OrderSuccessView order={confirmedOrder} />);

      expect(screen.getByText('Подтверждён')).toBeInTheDocument();
    });

    it('должен отображать статус "Передан на склад" для at_warehouse', () => {
      const atWarehouseOrder: Order = { ...mockOrder, status: 'at_warehouse' };
      render(<OrderSuccessView order={atWarehouseOrder} />);

      expect(screen.getByText('Передан на склад')).toBeInTheDocument();
    });

    it('должен отображать статус "Отправлен" для shipped', () => {
      const shippedOrder: Order = { ...mockOrder, status: 'shipped' };
      render(<OrderSuccessView order={shippedOrder} />);

      expect(screen.getByText('Отправлен')).toBeInTheDocument();
    });

    it('должен отображать статус "Доставлен" для delivered', () => {
      const deliveredOrder: Order = { ...mockOrder, status: 'delivered' };
      render(<OrderSuccessView order={deliveredOrder} />);

      expect(screen.getByText('Доставлен')).toBeInTheDocument();
    });

    it('должен отображать статус "Отменён" для cancelled', () => {
      const cancelledOrder: Order = { ...mockOrder, status: 'cancelled' };
      render(<OrderSuccessView order={cancelledOrder} />);

      expect(screen.getByText('Отменён')).toBeInTheDocument();
    });

    it('должен отображать статус "Возвращён" для refunded', () => {
      const refundedOrder: Order = { ...mockOrder, status: 'refunded' };
      render(<OrderSuccessView order={refundedOrder} />);

      expect(screen.getByText('Возвращён')).toBeInTheDocument();
    });
  });

  describe('Edge Cases', () => {
    it('должен обрабатывать заказ без адреса (пустая строка)', () => {
      const orderWithoutAddress: Order = {
        ...mockOrder,
        delivery_address: '',
      };

      render(<OrderSuccessView order={orderWithoutAddress} />);

      expect(screen.queryByText('Адрес доставки:')).not.toBeInTheDocument();
    });

    it('должен отображать разные способы доставки', () => {
      const pickupOrder: Order = { ...mockOrder, delivery_method: 'pickup' };
      render(<OrderSuccessView order={pickupOrder} />);
      expect(screen.getByText('Самовывоз')).toBeInTheDocument();
    });

    it('должен локализовать transport_company (Story 34-2 regression)', () => {
      const order: Order = { ...mockOrder, delivery_method: 'transport_company' };
      render(<OrderSuccessView order={order} />);
      expect(screen.getByText('Транспортная компания')).toBeInTheDocument();
    });

    it('должен локализовать transport_schedule (Story 34-2 regression)', () => {
      const order: Order = { ...mockOrder, delivery_method: 'transport_schedule' };
      render(<OrderSuccessView order={order} />);
      expect(screen.getByText('Доставка по расписанию')).toBeInTheDocument();
    });

    it('должен локализовать by_agreement', () => {
      const order: Order = { ...mockOrder, delivery_method: 'by_agreement' };
      render(<OrderSuccessView order={order} />);
      expect(screen.getByText('Согласуется с персональным специалистом')).toBeInTheDocument();
    });

    it('должен обрабатывать строковые Decimal значения', () => {
      const orderWithStringDecimals: Order = {
        ...mockOrder,
        total_amount: '25000.50',
        items: [
          {
            id: 1,
            product: { id: 101, name: 'Тестовый товар' },
            product_name: 'Тестовый товар',
            product_sku: 'TEST-001',
            quantity: 1,
            unit_price: '25000.50',
            total_price: '25000.50',
            variant: null,
            variant_info: '',
            variant_size: '',
            variant_color: '',
          },
        ],
      };

      render(<OrderSuccessView order={orderWithStringDecimals} />);

      // toLocaleString('ru-RU') форматирует с пробелами, проверяем что рендерится без ошибок
      expect(screen.getByText('Тестовый товар × 1')).toBeInTheDocument();
      expect(screen.getAllByText(/25.*000/).length).toBeGreaterThan(0);
    });
  });
});
