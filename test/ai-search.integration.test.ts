/**
 * Natural-language search against a real Postgres: flyer validity, city and store filters, and
 * price ranking in SQL. Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u@localhost:5432/db
 */
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

describe.skipIf(!local)('POST /api/v1/ai/search (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { flyers, merchants, products, storeLocations } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');
  const { resetParseState } = await import('../src/services/ai-search/parse.js');

  let app: FastifyInstance;
  const day = 86_400_000;
  const past = new Date(Date.now() - 7 * day);
  const future = new Date(Date.now() + 7 * day);

  const search = async (payload: Record<string, unknown>) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/ai/search', payload });
    expect(res.statusCode).toBe(200);
    return res.json();
  };

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    delete process.env.GEMINI_API_KEY;
    resetParseState();
    await db.execute(sql`truncate table products, flyers, store_locations, merchants restart identity cascade`);

    await db.insert(merchants).values([
      { id: 'nofrills', name: 'No Frills', slug: 'no-frills' },
      { id: 'freshco', name: 'FreshCo', slug: 'freshco' },
      { id: 'walmart', name: 'Walmart', slug: 'walmart' },
    ]);
    await db.insert(storeLocations).values([
      { id: 'sl_nf', merchantId: 'nofrills', name: 'No Frills Markham', address: '1 Main', city: 'Markham', province: 'ON', latitude: 43.86, longitude: -79.3 },
      { id: 'sl_fc', merchantId: 'freshco', name: 'FreshCo Markham', address: '2 Main', city: 'Markham', province: 'ON' },
      { id: 'sl_wm', merchantId: 'walmart', name: 'Walmart Brantford', address: '3 Main', city: 'Brantford', province: 'ON' },
    ]);
    const flyer = (id: string, merchantId: string, storeLocationId: string | null, over: Record<string, unknown> = {}) => ({
      id,
      merchantId,
      storeLocationId,
      title: `${merchantId} weekly`,
      flyerImageUrl: `/uploads/${id}.png`,
      status: 'published',
      validFrom: past,
      validTo: future,
      ...over,
    });
    await db.insert(flyers).values([
      flyer('f_nf', 'nofrills', 'sl_nf'),
      flyer('f_fc', 'freshco', 'sl_fc'),
      flyer('f_wm', 'walmart', 'sl_wm'),
      flyer('f_old', 'nofrills', 'sl_nf', { validTo: past }),
      flyer('f_draft', 'freshco', 'sl_fc', { status: 'draft' }),
      flyer('f_any', 'walmart', null),
    ]);
    const p = (id: string, flyerId: string, merchantId: string, name: string, offer: string | null, extra: Record<string, unknown> = {}) => ({
      id,
      flyerId,
      merchantId,
      name,
      offerPrice: offer,
      regularPrice: offer ? String(Number(offer) + 1) : null,
      imageUrl: `/uploads/${id}.png`,
      ...extra,
    });
    await db.insert(products).values([
      p('pepsi_nf', 'f_nf', 'nofrills', 'Pepsi 12 x 355 mL', '5.99', { brand: 'Pepsi', unit: '12 pack' }),
      p('pepsi_fc', 'f_fc', 'freshco', 'Pepsi 12 x 355 mL', '6.49', { brand: 'Pepsi' }),
      p('pepsi_old', 'f_old', 'nofrills', 'Pepsi 12 x 355 mL', '1.00', { brand: 'Pepsi' }),
      p('pepsi_draft', 'f_draft', 'freshco', 'Pepsi 12 x 355 mL', '1.00', { brand: 'Pepsi' }),
      p('coke_fc', 'f_fc', 'freshco', 'Coca-Cola Original 12 x 355 mL', '6.49', { brand: 'Coca-Cola' }),
      p('milk_nf', 'f_nf', 'nofrills', 'Sealtest 2% Partly Skimmed Milk 4 L', '5.89', { category: 'Dairy' }),
      p('milk_wm', 'f_wm', 'walmart', 'Great Value 2% Milk 4 L', '4.99', { category: 'Dairy' }),
      p('eggs_any', 'f_any', 'walmart', 'Large White Eggs 12 pack', '3.29'),
      p('bread_noprice', 'f_nf', 'nofrills', 'Wonder White Bread', null),
      p('sale_sign', 'f_nf', 'nofrills', 'Clearance 100% Off Sign_Board', '2.00'),
    ]);
    app = await buildApp();
  });
  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it('answers the example sentence from the design with the lowest current prices', async () => {
    const body = await search({
      query: 'I want to buy Pepsi, Coke, milk, bread and eggs. Find the best deals near me.',
      cityId: 'markham-on',
    });
    expect(body.items.map((i: { label: string }) => i.label)).toEqual(['Pepsi', 'Coke', 'Milk', 'Bread', 'Eggs']);
    const byLabel = Object.fromEntries(body.matches.map((m: { label: string }) => [m.label, m]));

    // Cheapest current Pepsi; the expired $1.00 flyer and the draft are ignored.
    expect(byLabel.Pepsi).toMatchObject({ priceCents: 599, best: { merchantName: 'No Frills', flyerId: 'f_nf' }, isLowest: true });
    expect(byLabel.Pepsi.alternatives).toMatchObject([{ merchantName: 'FreshCo', priceCents: 649 }]);
    expect(byLabel.Pepsi.product).toMatchObject({ id: 'pepsi_nf', unit: '12 pack' });

    // "Coke" finds Coca-Cola through the synonym.
    expect(byLabel.Coke.product.id).toBe('coke_fc');
    // Brantford's cheaper milk is outside Markham; the franchise-wide Walmart flyer is not.
    expect(byLabel.Milk.best.merchantName).toBe('No Frills');
    expect(byLabel.Eggs.best.flyerId).toBe('f_any');
    // A product printed without a price still shows, with no price.
    expect(byLabel.Bread).toMatchObject({ priceCents: null, product: { id: 'bread_noprice' } });

    expect(body.status).toBe('ok');
    expect(body.basket).toMatchObject({ itemCount: 4, totalCents: 599 + 649 + 589 + 329 });
    expect(body.notFound).toEqual([]);
  });

  it('searches every city when none is given', async () => {
    const body = await search({ query: 'milk' });
    expect(body.matches[0]).toMatchObject({ priceCents: 499, best: { merchantName: 'Walmart', city: 'Brantford' } });
    expect(body.matches[0].alternatives).toMatchObject([{ merchantName: 'No Frills', priceCents: 589 }]);
  });

  it('restricts the search to one store when asked', async () => {
    const body = await search({ query: 'pepsi and milk', merchantId: 'freshco' });
    expect(body.matches.map((m: { best: { merchantId: string } }) => m.best.merchantId)).toEqual(['freshco']);
    expect(body.notFound).toMatchObject([{ label: 'Milk' }]);
    expect(body.status).toBe('partial');
  });

  it('says plainly when nothing matches', async () => {
    const body = await search({ query: 'unicorn meat', cityId: 'markham-on' });
    expect(body).toMatchObject({ status: 'none', matches: [], basket: null, notFound: [{ label: 'Unicorn Meat' }] });
  });

  it('treats % and _ in the sentence as plain text, not wildcards', async () => {
    const body = await search({ query: '100% off sign_board' });
    expect(body.matches.map((m: { product: { id: string } }) => m.product.id)).toEqual(['sale_sign']);
    const wildcard = await search({ query: '%%' });
    expect(wildcard.matches).toEqual([]);
  });

  it('shows distances only when a position is sent', async () => {
    const without = await search({ query: 'pepsi', cityId: 'markham-on' });
    expect(without.matches[0].best.distanceKm).toBeNull();
    const withPosition = await search({ query: 'pepsi', cityId: 'markham-on', latitude: 43.87, longitude: -79.3 });
    expect(withPosition.matches[0].best.distanceKm).toBeGreaterThan(0.5);
    expect(withPosition.matches[0].best.distanceKm).toBeLessThan(3);
  });
});
