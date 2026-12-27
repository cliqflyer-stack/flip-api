import { describe, expect, it } from 'vitest';
import { offerStatus, toCents } from '../src/services/list-products.js';
import { alertMessage, decide, isDaytime, type Drop } from '../src/services/price-watch/alerts.js';
import { isSameProduct, matchKey, normalizeUpc } from '../src/services/price-watch/match.js';
import { inCity } from '../src/services/price-watch/offers.js';
import { priceStatus } from '../src/services/price-watch/watchlist.js';

const key = (name: string, brand = '', unit: string | null = 'each') => matchKey({ name, brand, unit });

describe('matchKey', () => {
  // Names as the flyer reader really returned them.
  it.each([
    ['brand in its own field or not', key('Garnier Fructis Clean Fresh Shampoo', '', '370mL'), key('Fructis Clean Fresh Shampoo', 'Garnier', '370ml')],
    ['size in the name or in the unit', key("Children's Suspension Berry Dye Free 100mL", 'Advil'), key('Advil Children’s Suspension Berry Dye Free', 'Advil', '100 ml')],
    ['two sizes split across fields', key('TUMS Ultra Strength Peppermint 1000mg 72s', 'TUMS', '1000mg 72s'), key('Ultra Strength Peppermint 1000 mg 72s', 'Tums')],
    ['a misread unit next to a real size', key('Advil Ibuprofen Liqui-Gel 200mg 32s', 'Advil', 'kg'), key('Ibuprofen Liqui Gel 200mg 32s', 'Advil', 'each')],
    ['pack notation', key('Pepsi Original', '', '12 × 355 mL'), key('Pepsi Original', '', '12x355ml')],
    ['accents', key('Crème Brûlée'), key('Creme Brulee')],
  ])('matches: %s', (_, a, b) => expect(a).toBe(b));

  it.each([
    ['another size', key('Pepsi Original', '', '12 x 355 mL'), key('Pepsi Original', '', '2 L')],
    ['a decimal size', key('Pepsi', '', '1.5 L'), key('Pepsi', '', '15 L')],
    ['per pound or per kilogram', key('Bananas', '', 'lb'), key('Bananas', '', 'kg')],
    ['another strength', key('Tums Extra Strength', '', '72s'), key('Tums Ultra Strength', '', '72s')],
    ['a strength in the name with another count in the unit', key('Vitamin D 1000IU', 'Jamieson', '200s'), key('Vitamin D 1000IU', 'Jamieson', '90s')],
  ])('keeps apart: %s', (_, a, b) => expect(a).not.toBe(b));
});

describe('isSameProduct', () => {
  it('lets codes decide when both have one, and words otherwise', () => {
    expect(isSameProduct({ matchKey: 'a', upc: '123456' }, { matchKey: 'b', upc: '123456' })).toBe(true);
    expect(isSameProduct({ matchKey: 'a', upc: '123456' }, { matchKey: 'a', upc: '999999' })).toBe(false);
    expect(isSameProduct({ matchKey: 'a', upc: '123456' }, { matchKey: 'a', upc: null })).toBe(true);
  });
  it('never matches two products without any words', () => {
    expect(isSameProduct({ matchKey: '', upc: null }, { matchKey: '', upc: null })).toBe(false);
  });
  it('cleans codes', () => {
    expect(normalizeUpc('0 12345-67890')).toBe('1234567890');
    expect(normalizeUpc('n/a')).toBeNull();
  });
});

describe('prices and dates', () => {
  it('compares with the price when the watch was added', () => {
    expect(priceStatus(799, 649)).toBe('drop');
    expect(priceStatus(799, 899)).toBe('up');
    expect(priceStatus(799, 799)).toBe('same');
    expect(priceStatus(799, null)).toBe('unavailable');
  });

  it('converts to cents without rounding errors', () => {
    expect(toCents('19.99')).toBe(1999);
    expect(toCents('1.10')).toBe(110);
    expect(toCents(null)).toBeNull();
  });

  it('reads the state of a flyer', () => {
    const now = new Date('2026-12-17T12:00:00Z');
    const flyer = { status: 'published', validFrom: null, validTo: null };
    expect(offerStatus(flyer, now)).toBe('current');
    expect(offerStatus({ ...flyer, validTo: now }, now)).toBe('ended');
    expect(offerStatus({ ...flyer, status: 'archived' }, now)).toBe('ended');
    expect(offerStatus({ ...flyer, validFrom: new Date('2026-12-18T00:00:00Z') }, now)).toBe('upcoming');
  });
});

describe('alerts', () => {
  it('announces only new lows, and starts over once the price is back', () => {
    expect(decide({ baselineCents: 799, lastNotifiedCents: null }, 649)).toBe('notify');
    expect(decide({ baselineCents: 799, lastNotifiedCents: 649 }, 649)).toBe('nothing');
    expect(decide({ baselineCents: 799, lastNotifiedCents: 649 }, 699)).toBe('nothing');
    expect(decide({ baselineCents: 799, lastNotifiedCents: 649 }, 599)).toBe('notify');
    expect(decide({ baselineCents: 799, lastNotifiedCents: 649 }, 799)).toBe('reset');
    expect(decide({ baselineCents: 799, lastNotifiedCents: null }, 899)).toBe('nothing');
  });

  it('keeps to daytime in Toronto, in winter and summer', () => {
    expect(isDaytime(new Date('2026-12-17T13:59:00Z'))).toBe(false); // 8:59
    expect(isDaytime(new Date('2026-12-17T14:00:00Z'))).toBe(true); // 9:00
    expect(isDaytime(new Date('2026-12-18T01:00:00Z'))).toBe(false); // 20:00
    expect(isDaytime(new Date('2026-07-01T13:00:00Z'))).toBe(true); // 9:00
  });
});

describe('alertMessage', () => {
  const drop = (name: string, priceCents: number, watchId = name): Drop => ({
    watchId,
    name,
    merchantName: 'No Frills',
    priceCents,
    baselineCents: 999,
    flyerId: `f_${name}`,
    productId: `p_${name}`,
  });

  it('names the store and both prices for one drop', () => {
    expect(alertMessage('t', [drop('Pepsi', 649)])).toEqual({
      to: 't',
      title: 'Price drop: Pepsi',
      body: 'Now $6.49 at No Frills. It was $9.99 when you added it.',
      data: { flyerId: 'f_Pepsi', productId: 'p_Pepsi' },
    });
  });
  it('groups several, and counts those it does not name', () => {
    const two = alertMessage('t', [drop('Pepsi', 649), drop('Bread', 200)]);
    expect([two.title, two.body]).toEqual(['2 price drops on your watch list', 'Pepsi $6.49 and Bread $2.00.']);
    const four = alertMessage('t', [drop('Pepsi', 649), drop('Bread', 200), drop('Milk', 300), drop('Eggs', 400)]);
    expect(four.body).toBe('Pepsi $6.49, Bread $2.00 and 2 more.');
    expect(four.data).toEqual({ flyerId: 'f_Pepsi', productId: 'p_Pepsi', view: 'watchlist' });
  });
  it('tells a product that fell twice only once, at its lowest price', () => {
    const message = alertMessage('t', [drop('Pepsi', 649), drop('Pepsi', 599)]);
    expect(message.body).toContain('Now $5.99');
  });
});

describe('inCity', () => {
  const offers = [{ cityId: 'markham-on' }, { cityId: 'brantford-on' }, { cityId: null }];
  it('keeps the own city and flyers for the whole chain', () => {
    expect(inCity(offers, 'markham-on')).toEqual([{ cityId: 'markham-on' }, { cityId: null }]);
  });
  it('keeps everything when no city was picked', () => {
    expect(inCity(offers, null)).toEqual(offers);
  });
});
