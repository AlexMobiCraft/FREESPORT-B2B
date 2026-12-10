/**
 * Склонение слова "товар" в зависимости от количества
 */
export function getItemsLabel(count: number): string {
  const lastDigit = count % 10;
  const lastTwoDigits = count % 100;

  if (lastTwoDigits >= 11 && lastTwoDigits <= 19) {
    return 'товаров';
  }
  if (lastDigit === 1) {
    return 'товар';
  }
  if (lastDigit >= 2 && lastDigit <= 4) {
    return 'товара';
  }
  return 'товаров';
}

/**
 * Слово "товар" в родительном падеже — после «из»: «из 21 товара», «из 3 товаров»
 */
export function getItemsLabelGenitive(count: number): string {
  return count % 10 === 1 && count % 100 !== 11 ? 'товара' : 'товаров';
}
