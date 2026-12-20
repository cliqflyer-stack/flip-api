/**
 * A watch list kept on the phone of someone without an account, against a real Postgres.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GuestWatch } from '../src/services/price-watch/watchlist.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const DAY = 24 * 60 * 60_000;
const MERGE = '/api/v1/me/watchlist/merge';
const PREVIEW = '/api/v1/watchlist/preview';
const START = '/api/v1/watchlist/start';

describe.skipIf(!local)('guest watch list (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { merchants, flyers, products, hotspots, priceWatches } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');

  let app: FastifyInstance;
  let ann: string;

  const call = (method: 'GET' | 'PATCH' | 'POST' | 'DELETE', path: string, token?: string, payload?: object) =>
    app.inject({ method, url: path, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });

  async function addFlyer(id: string, merchantId: string, values: Partial<typeof flyers.$inferInsert> = {}) {
    await db.insert(flyers).values({ id, merchantId, title: id, flyerImageUrl: '/f.jpg', ...values });
  }
  async function addProduct(id: string, flyerId: string, merchantId: string, name: string, price: string | null, unit = '12 x 355 mL') {
    await db.insert(products).values({ id, flyerId, merchantId, name, unit, offerPrice: price, regularPrice: price, imageUrl: `/${id}.jpg` });
    await db.insert(hotspots).values({ id: `h_${id}`, flyerId, productId: id, x: 0, y: 0, width: 0.1, height: 0.1 });
  }
  const start = async (productId = 'pepsi') => {
    const res = await call('POST', START, undefined, { productId });
    expect(res.statusCode).toBe(200);
    return res.json() as { watch: GuestWatch; item: Record<string, unknown> };
  };
  const preview = async (watches: GuestWatch[]) => (await call('POST', PREVIEW, undefined, { watches })).json().items;

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    delete process.env.TRUST_PROXY;
    delete process.env.S3_BUCKET;
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate users, merchants, flyers, products restart identity cascade`);
    await db.insert(merchants).values({ id: 'nofrills', name: 'No Frills', slug: 'no-frills' });
    await addFlyer('f1', 'nofrills', { validTo: new Date(Date.now() + DAY) });
    await addFlyer('draft', 'nofrills', { status: 'draft' });
    await addProduct('pepsi', 'f1', 'nofrills', 'Pepsi Original', '7.99');
    await addProduct('bread', 'f1', 'nofrills', 'Bread', null, 'each');
    await addProduct('secret', 'draft', 'nofrills', 'Unreleased', '1.00');
    app = await buildApp();
    const res = await call('POST', '/api/v1/auth/register', undefined, {
      email: 'ann@example.test', password: 'correct-horse', name: 'Shopper',
    });
    ann = res.json().token;
  });
  afterEach(async () => {
    await app.close();
  });

  it('starts a watch without an account and stores nothing', async () => {
    const { watch, item } = await start();
    expect(watch).toMatchObject({ productId: 'pepsi', merchantId: 'nofrills', baselineCents: 799 });
    expect(item).toMatchObject({
      id: 'pepsi', productIds: ['pepsi'], flyerId: 'f1', merchantName: 'No Frills', imageUrl: '/pepsi.jpg',
      baselineCents: 799, currentCents: 799, status: 'same', notify: false,
    });
    expect(await db.$count(priceWatches)).toBe(0);
  });

  it('refuses products without a price, unknown ones, drafts and bad input', async () => {
    const code = async (body: object) => {
      const res = await call('POST', START, undefined, body);
      return [res.statusCode, res.json().error.code];
    };
    expect(await code({ productId: 'bread' })).toEqual([422, 'PRODUCT_HAS_NO_PRICE']);
    expect(await code({ productId: 'gone' })).toEqual([404, 'PRODUCT_NOT_FOUND']);
    expect(await code({ productId: 'secret' })).toEqual([404, 'PRODUCT_NOT_FOUND']);
    expect(await code({ productId: 'no such' })).toEqual([400, 'VALIDATION_ERROR']);
    expect(await code({ productId: 'pepsi', userId: 'x' })).toEqual([400, 'VALIDATION_ERROR']);
  });

  it('follows the product into the next flyer, also when the first one is deleted', async () => {
    const { watch } = await start();
    await db.delete(flyers).where(eq(flyers.id, 'f1'));
    expect(await preview([watch])).toMatchObject([
      { id: 'pepsi', name: 'Pepsi Original', status: 'unavailable', currentCents: null, flyerId: null, baselineCents: 799 },
    ]);
    await addFlyer('f2', 'nofrills', { validTo: new Date(Date.now() + 7 * DAY) });
    await addProduct('pepsi_2', 'f2', 'nofrills', 'PEPSI original', '6.49', '12x355ml');
    expect(await preview([watch])).toMatchObject([
      { id: 'pepsi', productId: 'pepsi_2', productIds: ['pepsi', 'pepsi_2'], flyerId: 'f2', baselineCents: 799, currentCents: 649, changeCents: 150, status: 'drop' },
    ]);
  });

  it('refuses a preview that is malformed or too long, and leaves out unknown chains', async () => {
    const { watch } = await start();
    const status = async (watches: unknown) => (await call('POST', PREVIEW, undefined, { watches })).statusCode;
    expect(await status('x')).toBe(400);
    expect(await status([{ ...watch, baselineCents: -1 }])).toBe(400);
    expect(await status([{ ...watch, imageUrl: 'https://evil.test/x.png' }])).toBe(400);
    expect(await status(Array.from({ length: 101 }, () => watch))).toBe(400);
    expect(await preview([])).toEqual([]);
    expect(await preview([{ ...watch, merchantId: 'closed' }])).toEqual([]);
  });

  it('merges into the account with the first price kept, also when it is sent twice', async () => {
    const { watch } = await start();
    await db.update(products).set({ offerPrice: '6.99' }).where(eq(products.id, 'pepsi'));
    const unknown = { ...watch, productId: 'x', merchantId: 'closed' };
    for (let i = 0; i < 2; i++) {
      const res = await call('POST', MERGE, ann, { watches: [watch, unknown] });
      expect(res.statusCode).toBe(200);
      expect(res.json().skipped).toEqual(['x']);
      expect(res.json().items).toMatchObject([
        { productId: 'pepsi', imageUrl: '/pepsi.jpg', baselineCents: 799, currentCents: 699, status: 'drop', notify: false, addedAt: watch.addedAt },
      ]);
    }
  });

  it('merges a watch whose product is gone', async () => {
    const { watch } = await start();
    await db.delete(flyers).where(eq(flyers.id, 'f1'));
    const res = await call('POST', MERGE, ann, { watches: [watch] });
    expect(res.json()).toMatchObject({ skipped: [], items: [{ name: 'Pepsi Original', status: 'unavailable', baselineCents: 799 }] });
  });

  it("keeps the account's own price and alert setting", async () => {
    const { item } = (await call('POST', '/api/v1/me/watchlist', ann, { productId: 'pepsi' })).json();
    await call('PATCH', `/api/v1/me/watchlist/${item.id}`, ann, { notify: true });
    const { watch } = await start();
    const res = await call('POST', MERGE, ann, { watches: [{ ...watch, baselineCents: 999 }] });
    expect(res.json()).toMatchObject({ skipped: [], items: [{ id: item.id, baselineCents: 799, notify: true }] });
  });

  it('stops at the size limit and does not trust a clock that runs ahead', async () => {
    const { watch } = await start();
    const many = Array.from({ length: 100 }, (_, i) => ({ ...watch, productId: `p${i}`, matchKey: `key ${i}` }));
    const ahead = new Date(Date.now() + 365 * DAY).toISOString();
    expect((await call('POST', MERGE, ann, { watches: [{ ...watch, addedAt: ahead }] })).json().skipped).toEqual([]);
    const res = await call('POST', MERGE, ann, { watches: many });
    expect(res.json().skipped).toEqual(['p99']);
    expect(res.json().items).toHaveLength(100);
    const times = res.json().items.map((i: { addedAt: string }) => Date.parse(i.addedAt));
    expect(Math.max(...times)).toBeLessThanOrEqual(Date.now());
  });

  it('needs an account to merge', async () => {
    const res = await call('POST', MERGE, undefined, { watches: [] });
    expect([res.statusCode, res.json().error.code]).toEqual([401, 'UNAUTHENTICATED']);
  });
});
