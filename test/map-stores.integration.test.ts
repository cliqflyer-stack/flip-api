/**
 * Map stores against a real Postgres: which stores and flyers a shopper is allowed to see.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u@localhost:5432/db
 */
import type { FastifyInstance } from 'fastify';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

describe.skipIf(!local)('GET /api/v1/locations/stores (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { flyers, hotspots, merchants, products, storeLocations } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');

  let app: FastifyInstance;
  const day = 86_400_000;
  const past = new Date(Date.now() - 7 * day);
  const future = new Date(Date.now() + 7 * day);
  const get = (query = '') => app.inject({ method: 'GET', url: `/api/v1/locations/stores${query}` });

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    await db.execute(sql`truncate table hotspots, products, flyers, store_locations, merchants restart identity cascade`);

    await db.insert(merchants).values([
      { id: 'nofrills', name: 'No Frills', slug: 'no-frills' },
      { id: 'longos', name: "Longo's", slug: 'longos' },
    ]);
    const store = (id: string, merchantId: string, name: string, point: boolean) => ({
      id,
      merchantId,
      name,
      address: '1 Main St',
      city: 'Brantford',
      latitude: point ? 43.14 : null,
      longitude: point ? -80.26 : null,
    });
    await db.insert(storeLocations).values([
      store('a', 'nofrills', 'A', true),
      store('b', 'nofrills', 'B', true),
      store('c', 'longos', 'C', true),
      store('unplaced', 'longos', 'D', false),
    ]);
    const flyer = (id: string, merchantId: string, over: Record<string, unknown> = {}) => ({
      id,
      merchantId,
      title: id,
      flyerImageUrl: `/uploads/${id}.png`,
      status: 'published',
      validFrom: past,
      validTo: future,
      ...over,
    });
    await db.insert(flyers).values([
      flyer('everywhere', 'nofrills'),
      flyer('only_b', 'nofrills', { storeLocationId: 'b' }),
      flyer('draft', 'longos', { status: 'draft' }),
      flyer('ended', 'longos', { validTo: past }),
      flyer('upcoming', 'longos', { validFrom: future }),
    ]);
    await db.insert(products).values([
      { id: 'p1', flyerId: 'everywhere', merchantId: 'nofrills', name: 'Cola', imageUrl: '/uploads/p1.png' },
    ]);
    const spot = (id: string) => ({ id, productId: 'p1', flyerId: 'everywhere', x: 0, y: 0, width: 0.1, height: 0.1 });
    await db.insert(hotspots).values([spot('h1'), spot('h2')]);

    app = await buildApp();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
  });

  it('returns only stores that have coordinates', async () => {
    const { stores, nextOffset } = (await get()).json();
    expect(stores.map((s: { id: string }) => s.id)).toEqual(['a', 'b', 'c']);
    expect(stores[0]).toMatchObject({ merchantName: 'No Frills', cityId: 'brantford-on', latitude: 43.14 });
    expect(nextOffset).toBeNull();
  });

  it("gives each store its own flyer first, then the franchise's", async () => {
    const [a, b] = (await get()).json().stores;
    expect(a.flyer).toMatchObject({ id: 'everywhere', dealCount: 1 });
    expect(b.flyer).toMatchObject({ id: 'only_b', dealCount: 0 });
  });

  it('never shows draft, ended or upcoming flyers', async () => {
    const c = (await get()).json().stores[2];
    expect(c.flyer).toBeNull();
  });

  it('pages the list', async () => {
    const first = (await get('?limit=2')).json();
    expect(first.stores).toHaveLength(2);
    expect(first.nextOffset).toBe(2);
    expect((await get('?limit=2&offset=2')).json().stores).toHaveLength(1);
  });

  it('rejects bad paging and unknown parameters', async () => {
    for (const query of ['?limit=0', '?limit=501', '?offset=-1', '?latitude=43']) {
      const res = await get(query);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });
});
