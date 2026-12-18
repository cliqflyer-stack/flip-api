import { describe, expect, it } from 'vitest';
import { unitPrice } from '../src/services/unit-price.js';

const price = (unit: string | null, cents: number | null = 649, name = 'Pepsi Original') => unitPrice({ name, unit }, cents);

describe('unitPrice', () => {
  it('reads a multipack per piece and per litre', () => {
    const expected = { each: { cents: 54, label: 'can' }, measure: { cents: 152, label: 'L' } };
    expect(price('12 × 355 mL cans')).toEqual(expected);
    expect(price('12x355ml', 649, 'Pepsi cans')).toEqual(expected);
    expect(price('6 x 710 mL bottles')?.each?.label).toBe('bottle');
    expect(price('6 x 710 mL')?.each?.label).toBe('each');
  });

  it('reads a single size, also from the name', () => {
    expect(price('500 g', 500)).toEqual({ each: null, measure: { cents: 100, label: '100 g' } });
    expect(price('1.5 L', 300)?.measure).toEqual({ cents: 200, label: 'L' });
    expect(price('each', 400, 'Milk 4L 2%')?.measure).toEqual({ cents: 100, label: 'L' });
    expect(price('1 kg', 450)?.measure).toEqual({ cents: 45, label: '100 g' });
  });

  it.each([
    ['a range', '400-500 g'],
    ['a range with units', '400 g - 1 kg'],
    ['a range in words', '400 to 500 g'],
    ['several sizes', '355 mL or 591 mL'],
    ['a price per weight', '/kg'],
    ['a price per 100 g', 'per 100 g'],
    ['a multi-buy', '2 for $5, 500 g'],
    ['packs of packs', '355 mL x 12'],
    ['a dose', '500 mg'],
    ['a decimal comma', '1,5 L'],
    ['nothing', null],
  ])('gives nothing for %s', (_name, unit) => {
    expect(price(unit)).toBeNull();
  });

  it('gives nothing without a price', () => {
    expect(price('500 g', null)).toBeNull();
    expect(price('500 g', 0)).toBeNull();
  });
});
