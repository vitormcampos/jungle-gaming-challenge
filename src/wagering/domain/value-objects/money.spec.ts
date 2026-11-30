import {
  CurrencyMismatchError,
  InvalidCurrencyCodeError,
  MoneyFormatError,
} from '../domain-error.js';
import { Money } from './money.js';

describe('Money', () => {
  it('parses and serializes fixed-scale decimal values', () => {
    const money = Money.from({ amount: '25.00', currency: 'BRL' });

    expect(money.toString()).toBe('25.00');
    expect(money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
    expect(JSON.stringify(money)).toBe('{"amount":"25.00","currency":"BRL"}');
  });

  it('supports zero, negative arithmetic results, and multiple currencies', () => {
    const zero = Money.zero('USD');
    const negative = zero.subtract(
      Money.from({ amount: '0.01', currency: 'USD' }),
    );

    expect(zero.toString()).toBe('0.00');
    expect(zero.isZero()).toBe(true);
    expect(zero.isPositive()).toBe(false);
    expect(zero.isNegative()).toBe(false);
    expect(negative.toString()).toBe('-0.01');
    expect(negative.isNegative()).toBe(true);
    expect(Money.from({ amount: '0.01', currency: 'EUR' }).currency).toBe(
      'EUR',
    );
  });

  it('uses exact arbitrary-precision minor-unit arithmetic', () => {
    const amount = Money.from({
      amount: '90071992547409931234567890.12',
      currency: 'BRL',
    });
    const oneCent = Money.from({ amount: '0.01', currency: 'BRL' });

    expect(amount.add(oneCent).toString()).toBe(
      '90071992547409931234567890.13',
    );
    expect(amount.subtract(oneCent).toString()).toBe(
      '90071992547409931234567890.11',
    );
    expect(amount.negate().toString()).toBe('-90071992547409931234567890.12');
  });

  it('compares values and leaves original instances unchanged', () => {
    const original = Money.from({ amount: '1.20', currency: 'BRL' });
    const larger = Money.from({ amount: '2.00', currency: 'BRL' });

    expect(original.compareTo(larger)).toBe(-1);
    expect(larger.compareTo(original)).toBe(1);
    expect(
      original.equals(Money.from({ amount: '1.20', currency: 'BRL' })),
    ).toBe(true);
    expect(original.add(larger).toString()).toBe('3.20');
    expect(original.toString()).toBe('1.20');
    expect(Object.isFrozen(original)).toBe(true);
  });

  it.each([
    '',
    '25',
    '25.0',
    '25.000',
    '1e2',
    'NaN',
    'Infinity',
    '+25.00',
    '25.00x',
    ' 25.00',
    '-0.01',
  ])('rejects invalid amount %j', (amount) => {
    expect(() => Money.from({ amount, currency: 'BRL' })).toThrow(
      MoneyFormatError,
    );
  });

  it.each(['brl', 'BR', 'BRL1', '1RL', 'B R', 'ZZZ'])(
    'rejects invalid currency %j',
    (currency) => {
      expect(() => Money.zero(currency)).toThrow(InvalidCurrencyCodeError);
    },
  );

  it('rejects cross-currency arithmetic and comparison', () => {
    const brl = Money.from({ amount: '1.00', currency: 'BRL' });
    const usd = Money.from({ amount: '1.00', currency: 'USD' });

    expect(() => brl.add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.compareTo(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl.equals(usd)).toThrow(CurrencyMismatchError);
  });
});
