import { Money } from './money.js';

// The wagering contract allows 18 integer digits and exactly two decimal digits.
const MAX_AMOUNT = '999999999999999999.99';

export function exceedsWageringMoneyLimit(money: Money): boolean {
  return (
    money.compareTo(
      Money.from({ amount: MAX_AMOUNT, currency: money.currency }),
    ) > 0
  );
}
