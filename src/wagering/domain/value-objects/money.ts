import {
  CurrencyMismatchError,
  InvalidCurrencyCodeError,
  MoneyFormatError,
} from '../domain-error.js';
import type { MoneyProps } from './money.types.js';

const AMOUNT_PATTERN = /^(\d+)\.(\d{2})$/;
const ISO_4217_CURRENCIES = new Set(Intl.supportedValuesOf('currency'));
const MINOR_UNITS_PER_MAJOR = 100n;

export class Money {
  readonly #minorUnits: bigint;
  readonly currency: string;

  private constructor(minorUnits: bigint, currency: string) {
    if (!ISO_4217_CURRENCIES.has(currency)) {
      throw new InvalidCurrencyCodeError();
    }

    this.#minorUnits = minorUnits;
    this.currency = currency;
    Object.freeze(this);
  }

  static from(props: MoneyProps): Money {
    if (typeof props.amount !== 'string') {
      throw new MoneyFormatError();
    }

    const match = AMOUNT_PATTERN.exec(props.amount);
    if (!match) throw new MoneyFormatError();

    const [, whole, fractional] = match;
    const minorUnits =
      BigInt(whole) * MINOR_UNITS_PER_MAJOR + BigInt(fractional);

    return new Money(minorUnits, props.currency);
  }

  static zero(currency: string): Money {
    return new Money(0n, currency);
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#minorUnits + other.#minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.#minorUnits - other.#minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.#minorUnits, this.currency);
  }

  compareTo(other: Money): -1 | 0 | 1 {
    this.assertSameCurrency(other);
    if (this.#minorUnits < other.#minorUnits) return -1;
    if (this.#minorUnits > other.#minorUnits) return 1;
    return 0;
  }

  equals(other: Money): boolean {
    return this.compareTo(other) === 0;
  }

  isZero(): boolean {
    return this.#minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.#minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.#minorUnits < 0n;
  }

  toString(): string {
    const isNegative = this.#minorUnits < 0n;
    const absoluteMinorUnits = isNegative
      ? -this.#minorUnits
      : this.#minorUnits;
    const whole = absoluteMinorUnits / MINOR_UNITS_PER_MAJOR;
    const fractional = (absoluteMinorUnits % MINOR_UNITS_PER_MAJOR)
      .toString()
      .padStart(2, '0');

    return `${isNegative ? '-' : ''}${whole}.${fractional}`;
  }

  toJSON(): MoneyProps {
    return { amount: this.toString(), currency: this.currency };
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError();
    }
  }
}
