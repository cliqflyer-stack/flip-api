/**
 * Deal results and deal details against a real Postgres: validity, city, filters, paging, prices.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u@localhost:5432/db
 */
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

describe.skipIf(!local)('deals (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { flyers, hotspots, merchants, products, storeLocations } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');

  let app: FastifyInstance;
  const day = 86_400_000;
  const past = new Date(Date.now() - 7 * day);
  const soon = new Date(Date.now() + day);
  const later = new Date(Date.now() + 7 * day);

  const search = async (body: Record<string, unknown>) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/search/offers', payload: body });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  const found = async (body: Record<string, unknown>) =>
    (await search({ query: 'pepsi', ...body })).offers.map((o: { productId: string }) => o.productId);
  const deal = async (path: string) => app.inject({ method: 'GET', url: `/api/v1/offers/${path}` });

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    await db.execute(sql`truncate table hotspots, products, flyers, store_locations, merchants restart identity cascade`);
    await db.insert(merchants).values([
      { id: 'nofrills', name: 'No Frills', slug: 'no-frills' },
      { id: 'rexall', name: 'Rexall', slug: 'rexall' },
      { id: 'walmart', name: 'Walmart', slug: 'walmart' },
    ]);
    await db.insert(storeLocations).values([
      { id: 'markham', merchantId: 'rexall', name: 'Rexall Markham', address: '1 Main St', city: 'markham ', province: 'ON' },
      { id: 'brantford', merchantId: 'walmart', name: 'Walmart Brantford', address: '2 King St', city: 'Brantford', province: 'ON' },
    ]);
    const flyer = (id: string, merchantId: string, over: Record<string, unknown> = {}) => ({
      id, merchantId, title: 'Weekly', flyerImageUrl: `/uploads/${id}.png`, status: 'published', validFrom: past, validTo: later, ...over,
    });
    await db.insert(flyers).values([
      flyer('f_nf', 'nofrills'),
      flyer('f_rx', 'rexall', { storeLocationId: 'markham', validTo: soon }),
      flyer('f_wm', 'walmart', { storeLocationId: 'brantford' }),
      flyer('f_ended', 'nofrills', { validTo: past }),
      flyer('f_upcoming', 'nofrills', { validFrom: later, validTo: null }),
      flyer('f_draft', 'nofrills', { status: 'draft' }),
    ]);
    const product = (id: string, flyerId: string, merchantId: string, offerPrice: string | null, over: Record<string, unknown> = {}) => ({
      id, flyerId, merchantId, name: 'Pepsi Original', unit: '12 x 355 mL', offerPrice, imageUrl: `/uploads/${id}.png`, ...over,
    });
    await db.insert(products).values([
      product('nf', 'f_nf', 'nofrills', '6.49', { regularPrice: '7.99' }),
      product('rx', 'f_rx', 'rexall', '6.99', { name: 'PEPSI Original 12x355ml', unit: 'each' }),
      product('wm', 'f_wm', 'walmart', '5.00'),
      product('unpriced', 'f_nf', 'nofrills', null, { name: 'Pepsi Zero' }),
      product('ended', 'f_ended', 'nofrills', '1.00'),
      product('upcoming', 'f_upcoming', 'nofrills', '1.00'),
      product('draft', 'f_draft', 'nofrills', '1.00'),
    ]);
    const spot = (id: string, productId: string, flyerId: string, priceOverride: string | null = null) => ({
      id, productId, flyerId, priceOverride, x: 0, y: 0, width: 0.1, height: 0.1,
    });
    await db.insert(hotspots).values([
      spot('h1', 'nf', 'f_nf', '3.00'),
      spot('h2', 'nf', 'f_nf'),
      spot('h3', 'rx', 'f_rx'),
      spot('h4', 'wm', 'f_wm'),
      spot('h5', 'unpriced', 'f_nf'),
      spot('h6', 'ended', 'f_ended'),
      spot('h7', 'upcoming', 'f_upcoming'),
      spot('h8', 'draft', 'f_draft'),
    ]);
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('lists each product of the current flyers once, at the price the list uses', async () => {
    const body = await search({ query: 'pepsi', sort: 'price' });
    expect(body.total).toBe(4);
    expect(body.offers.map((o: { productId: string }) => o.productId)).toEqual(['wm', 'nf', 'rx', 'unpriced']);
    expect(body.offers[1]).toMatchObject({ priceCents: 649, regularPriceCents: 799, currency: 'CAD', flyerId: 'f_nf' });
    expect(body.offers[3].priceCents).toBeNull();
  });

  it('keeps a city to its own stores and to chain-wide flyers', async () => {
    expect(await found({ sort: 'price', cityId: 'markham-on' })).toEqual(['nf', 'rx', 'unpriced']);
    expect(await found({ sort: 'price', cityId: 'nowhere-on' })).toEqual(['nf', 'unpriced']);
  });

  it('filters by store and by sale, and still names the other stores', async () => {
    const body = await search({ query: 'pepsi', merchantIds: ['rexall'] });
    expect(body.offers).toHaveLength(1);
    expect(body.stores).toEqual([
      { merchantId: 'nofrills', name: 'No Frills', count: 2 },
      { merchantId: 'rexall', name: 'Rexall', count: 1 },
      { merchantId: 'walmart', name: 'Walmart', count: 1 },
    ]);
    expect(await found({ onSale: true })).toEqual(['nf']);
  });

  it('sorts by end date and pages without overlap', async () => {
    expect((await found({ sort: 'ending' }))[0]).toBe('rx');
    const first = await search({ query: 'pepsi', sort: 'price', limit: 3 });
    expect(first.nextOffset).toBe(3);
    const second = await search({ query: 'pepsi', sort: 'price', limit: 3, offset: 3 });
    expect(second.offers.map((o: { productId: string }) => o.productId)).toEqual(['unpriced']);
    expect(second.nextOffset).toBeNull();
  });

  it('describes a deal and compares the same product at other chains', async () => {
    const { offer } = (await deal('nf?flyerId=f_nf')).json();
    expect(offer).toMatchObject({
      priceCents: 649,
      saveCents: 150,
      offerStatus: 'current',
      unitPrice: { each: { cents: 54 }, measure: { cents: 152, label: 'L' } },
      compared: 3,
      isLowest: false,
    });
    // Rexall's flyer is for Markham only, so the Brantford price does not count there.
    expect((await deal('rx')).json().offer).toMatchObject({ compared: 2, isLowest: false });
    expect((await deal('wm')).json().offer).toMatchObject({ compared: 2, isLowest: true });
  });

  it('says when a deal has ended or not begun, and hides drafts', async () => {
    expect((await deal('ended')).json().offer).toMatchObject({ offerStatus: 'ended', compared: 1, isLowest: false });
    expect((await deal('upcoming')).json().offer.offerStatus).toBe('upcoming');
    expect((await deal('draft')).statusCode).toBe(404);
    expect((await deal('nf?flyerId=f_rx')).statusCode).toBe(404);
  });
});
