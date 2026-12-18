/**
 * Home search against a real Postgres: flyer status and validity, word matching and prices.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u@localhost:5432/db
 */
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

describe.skipIf(!local)('POST /api/v1/search (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { flyers, hotspots, merchants, products, storeLocations } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');

  let app: FastifyInstance;
  const day = 86_400_000;
  const past = new Date(Date.now() - 7 * day);
  const future = new Date(Date.now() + 7 * day);

  const search = async (query: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/search', payload: { query } });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    await db.execute(sql`truncate table hotspots, products, flyers, store_locations, merchants restart identity cascade`);

    await db.insert(merchants).values([{ id: 'nofrills', name: 'No Frills', slug: 'no-frills' }]);
    await db.insert(storeLocations).values([
      { id: 'sl_nf', merchantId: 'nofrills', name: 'Markham Village', address: '1 Main St', city: 'Markham' },
    ]);
    const flyer = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      merchantId: 'nofrills',
      title: 'Weekly savings',
      flyerImageUrl: `/uploads/${id}.png`,
      status: 'published',
      validFrom: past,
      validTo: future,
      ...over,
    });
    await db.insert(flyers).values([
      flyer('current'),
      flyer('ended', { validTo: past }),
      flyer('upcoming', { validFrom: future }),
      flyer('draft', { status: 'draft' }),
    ]);
    const product = (id: string, flyerId: string, name: string, offerPrice: string | null) => ({
      id,
      flyerId,
      merchantId: 'nofrills',
      name,
      offerPrice,
      imageUrl: `/uploads/${id}.png`,
    });
    await db.insert(products).values([
      product('syrup', 'current', "Children's Syrup 100%", '7.00'),
      product('cola', 'current', 'Cola Cans', '5.00'),
      product('old_cola', 'ended', 'Cola Cans', '1.00'),
      product('draft_cola', 'draft', 'Cola Cans', '1.00'),
      product('unlisted_cola', 'current', 'Cola Cans', '1.00'),
    ]);
    const spot = (id: string, productId: string, flyerId: string, priceOverride: string | null = null) => ({
      id,
      productId,
      flyerId,
      priceOverride,
      x: 0,
      y: 0,
      width: 0.1,
      height: 0.1,
    });
    await db.insert(hotspots).values([
      spot('h1', 'syrup', 'current'),
      spot('h2', 'cola', 'current', '4.50'),
      spot('h3', 'cola', 'current', '4.50'),
      spot('h4', 'old_cola', 'ended'),
      spot('h5', 'draft_cola', 'draft'),
    ]);
    app = await buildApp();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('finds franchises, stores and only current flyers by franchise name', async () => {
    const body = await search('frills');
    expect(ids(body.franchises)).toEqual(['nofrills']);
    expect(ids(body.stores)).toEqual(['sl_nf']);
    expect(ids(body.flyers)).toEqual(['current']);
  });

  it('finds a store by its city', async () => {
    expect(ids((await search('markham')).stores)).toEqual(['sl_nf']);
  });

  it('returns each product once, only when a current flyer shows it, at the price the list uses', async () => {
    const body = await search('cola');
    expect(body.products).toMatchObject([{ id: 'cola', flyerId: 'current', price: 5 }]);
  });

  it('ignores apostrophes and treats wildcards as text', async () => {
    expect(ids((await search('childrens 100%')).products)).toEqual(['syrup']);
    expect(ids((await search('0%')).products)).toEqual(['syrup']);
    expect((await search('%%')).products).toEqual([]);
    expect((await search('__')).franchises).toEqual([]);
  });
});
