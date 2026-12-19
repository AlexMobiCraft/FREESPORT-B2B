/**
 * CartPage Component
 *
 * Главный компонент страницы корзины:
 * - Интеграция с cartStore для данных корзины
 * - Hydration-safe паттерн для Zustand persist + SSR
 * - Loading/Error/Empty states
 * - Responsive двухколоночный layout
 * - Сводка «Позиций с проблемами: N» с переходом к первой проблемной позиции
 *   (проблемы приходят с сервером в `order_problem` каждой позиции)
 */

'use client';

import { useEffect, useRef, useState } from 'react';
import { useCartStore } from '@/stores/cartStore';
import { Breadcrumb } from '@/components/ui';
import { EmptyCart } from './EmptyCart';
import { CartSkeleton } from './CartSkeleton';
import { CartError } from './CartError';
import { CartItemCard } from './CartItemCard';
import { CartSummary } from './CartSummary';

const breadcrumbItems = [{ label: 'Главная', href: '/' }, { label: 'Корзина' }];

export const CartPage = () => {
  const [mounted, setMounted] = useState(false);
  const { items, isLoading, error, fetchCart, updateQuantity, removeItem } = useCartStore();
  const listRef = useRef<HTMLElement>(null);

  // Hydration: ждём монтирования на клиенте
  useEffect(() => {
    setMounted(true);
  }, []);

  // Загружаем корзину при монтировании (всегда синхронизируем с сервером)
  // ВАЖНО: Нельзя полагаться только на localStorage, т.к. там могут быть
  // устаревшие ID (optimistic updates), что приведёт к 404 при операциях
  useEffect(() => {
    if (mounted) {
      fetchCart();
    }
  }, [mounted, fetchCart]);

  // SSR: показываем skeleton до hydration
  if (!mounted) {
    return <CartSkeleton />;
  }

  // Loading state (только при первой загрузке, когда items пустые)
  if (isLoading && items.length === 0) {
    return <CartSkeleton />;
  }

  // Error state: только если не удалась загрузка корзины — отказы изменения
  // и удаления позиции `error` не ставят
  if (error) {
    return <CartError error={error} onRetry={fetchCart} />;
  }

  // Empty state
  if (items.length === 0) {
    return <EmptyCart />;
  }

  const problemCount = items.filter(item => item.order_problem).length;

  // Переход к первой проблемной позиции: прокрутка с отступом под липкую шапку
  // (`scroll-mt` у карточки) и фокус, чтобы клавиатура и скринридер продолжили с неё
  const showFirstProblem = () => {
    const card = listRef.current?.querySelector<HTMLElement>('[data-order-problem]');
    if (!card) return;
    card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    card.focus({ preventScroll: true });
  };

  // Main content. Единственный <main> страницы рендерит LayoutWrapper
  return (
    <div className="max-w-[1280px] mx-auto px-4 lg:px-6 py-6" data-testid="cart-page">
      <Breadcrumb items={breadcrumbItems} className="mb-6" data-testid="cart-breadcrumb" />

      <h1 className="text-display-m font-bold text-text-primary mb-8">Ваша корзина</h1>

      {problemCount > 0 && (
        <div
          role="status"
          className="mb-6 flex flex-wrap items-center gap-x-4 gap-y-1 rounded-[var(--radius-md)] border border-[var(--color-accent-danger)] bg-[var(--color-accent-danger-bg)] px-4 py-2"
          data-testid="cart-problems-summary"
        >
          <p className="py-2 text-body-m font-semibold text-[var(--color-accent-danger)]">
            {`Позиций с проблемами: ${problemCount}`}
          </p>
          <button
            type="button"
            onClick={showFirstProblem}
            className="min-h-11 text-body-m font-semibold text-[var(--color-text-primary)] underline hover:no-underline"
            data-testid="cart-problems-goto"
          >
            Перейти к первой
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Список товаров - 2 колонки на desktop */}
        <section
          ref={listRef}
          className="lg:col-span-2 space-y-4"
          aria-label="Товары в корзине"
          data-testid="cart-items-list"
        >
          {items.map(item => (
            <CartItemCard
              key={item.id}
              item={item}
              onQuantityChange={updateQuantity}
              onRemove={removeItem}
            />
          ))}
        </section>

        {/* Итоги - 1 колонка, sticky на desktop */}
        <div className="lg:col-span-1">
          <CartSummary />
        </div>
      </div>
    </div>
  );
};

CartPage.displayName = 'CartPage';
