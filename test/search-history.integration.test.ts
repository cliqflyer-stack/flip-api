/**
 * SwippeAI search history against a real Postgres.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const DAY = 24 * 60 * 60_000;
const PATH = '/api/v1/me/search-history';

describe.skipIf(!local)('AI search history (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { merchants, flyers, products, users, aiSearchHistory } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');

  let app: FastifyInstance;
  let ann: string;
  let bob: string;

  const call = (method: 'GET' | 'POST' | 'DELETE', path: string, token?: string, payload?: object) =>
    app.inject({ method, url: path, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const history = async (token = ann) => (await call('GET', PATH, token)).json().searches;
  const search = (query: string, productIds: string[] = [], minutesAgo = 0, id: string = randomUUID()) => ({
    id,
    query,
    productIds,
    searchedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });
  const save = (searches: object[], token = ann) => call('POST', PATH, token, { searches });
  const register = async (email: string) =>
    (await call('POST', '/api/v1/auth/register', undefined, { email, password: 'correct-horse', name: 'Shopper' })).json()
      .token as string;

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
    const flyer = { merchantId: 'nofrills', flyerImageUrl: '/f.jpg' };
    await db.insert(flyers).values([
      { ...flyer, id: 'now', title: 'Now', validTo: new Date(Date.now() + DAY) },
      { ...flyer, id: 'draft', title: 'Draft', status: 'draft' },
    ]);
    const product = { merchantId: 'nofrills', imageUrl: '/p.jpg' };
    await db.insert(products).values([
      { ...product, id: 'pepsi', flyerId: 'now', name: 'Pepsi', offerPrice: '7.99' },
      { ...product, id: 'milk', flyerId: 'now', name: 'Milk', offerPrice: '4.49' },
      { ...product, id: 'secret', flyerId: 'draft', name: 'Unreleased', offerPrice: '1.00' },
    ]);
    app = await buildApp();
    ann = await register('ann@example.test');
    bob = await register('bob@example.test');
  });
  afterEach(async () => {
    await app.close();
  });

  it('needs a signed-in user on every route', async () => {
    for (const [method, path] of [['GET', PATH], ['POST', PATH], ['DELETE', PATH], ['DELETE', `${PATH}/${randomUUID()}`]] as const) {
      const res = await call(method, path);
      expect([method, path, res.statusCode]).toEqual([method, path, 401]);
      expect(res.json().error.code).toBe('UNAUTHENTICATED');
    }
  });

  it('returns saved searches newest first, the same on a second sign-in', async () => {
    expect((await save([search('milk', ['milk'], 5)])).statusCode).toBe(204);
    await save([search('Pepsi and milk', ['pepsi', 'milk'])]);
    await save([search('caviar')]);

    const otherPhone = (
      await call('POST', '/api/v1/auth/login', undefined, { email: 'ann@example.test', password: 'correct-horse' })
    ).json().token;
    const searches = await history(otherPhone);
    expect(searches).toEqual(await history());
    expect(searches.map((s: { query: string }) => s.query)).toEqual(['caviar', 'Pepsi and milk', 'milk']);
    expect(searches[0].products).toEqual([]);
    expect(searches[1].products).toMatchObject([
      { productId: 'pepsi', flyerId: 'now', merchantName: 'No Frills', priceCents: 799, currency: 'CAD', offerStatus: 'current' },
      { productId: 'milk', priceCents: 449 },
    ]);
  });

  it('shows a product as ended once its flyer ends, is archived or is deleted', async () => {
    await save([search('pepsi', ['pepsi'])]);
    const status = async () => (await history())[0].products[0];

    await db.update(flyers).set({ validTo: new Date(Date.now() - DAY) }).where(eq(flyers.id, 'now'));
    expect(await status()).toMatchObject({ offerStatus: 'ended', flyerId: 'now' });
    await db.update(flyers).set({ validTo: null, status: 'archived' }).where(eq(flyers.id, 'now'));
    expect(await status()).toMatchObject({ offerStatus: 'ended' });
    await db.update(flyers).set({ status: 'published' }).where(eq(flyers.id, 'now'));
    expect(await status()).toMatchObject({ offerStatus: 'current' });
    await db.update(flyers).set({ status: 'draft' }).where(eq(flyers.id, 'now'));
    expect(await status()).toMatchObject({ offerStatus: 'ended', flyerId: null });
    await db.delete(flyers).where(eq(flyers.id, 'now'));
    expect(await status()).toEqual({
      productId: 'pepsi', flyerId: null, merchantId: 'nofrills', merchantName: 'No Frills', city: null, name: 'Pepsi',
      brand: '', unit: 'each', imageUrl: '/p.jpg', priceCents: 799, currency: 'CAD', offerStatus: 'ended',
    });
  });

  it('stores a repeated request once, and the same words once', async () => {
    const first = search('Pepsi', ['pepsi'], 10);
    await save([first]);
    await save([first]);
    expect(await history()).toHaveLength(1);

    const again = search('  pepsi ', ['pepsi', 'milk'], 1);
    await save([again]);
    expect(await history()).toMatchObject([{ id: again.id, query: 'pepsi', products: [{}, {}] }]);
    // An older search that arrives late, from a phone that was offline, does not replace it.
    await save([search('PEPSI', [], 30)]);
    expect(await history()).toMatchObject([{ id: again.id }]);
  });

  it('keeps the newest 50', async () => {
    await save(Array.from({ length: 50 }, (_, i) => search(`item ${i}`, [], 100 + i)));
    await save([search('newest'), search('too old', [], 999)]);
    const queries = (await history()).map((s: { query: string }) => s.query);
    expect(queries).toHaveLength(50);
    expect(queries[0]).toBe('newest');
    expect(queries).not.toContain('item 49');
    expect(queries).not.toContain('too old');
  });

  it('leaves out unknown and unreleased products, and does not trust a clock that is ahead', async () => {
    await save([search('pepsi', ['pepsi', 'nope', 'secret', 'pepsi'], -600)]);
    const [entry] = await history();
    expect(entry.products.map((p: { productId: string }) => p.productId)).toEqual(['pepsi']);
    expect(Date.parse(entry.searchedAt)).toBeLessThanOrEqual(Date.now());
  });

  it("keeps each person's history to themselves", async () => {
    const mine = search('pepsi', ['pepsi']);
    await save([mine]);
    expect(await history(bob)).toEqual([]);
    expect((await call('DELETE', `${PATH}/${mine.id}`, bob)).statusCode).toBe(204);
    expect((await call('DELETE', PATH, bob)).statusCode).toBe(204);
    // The same id on another account is a separate entry.
    await save([{ ...mine, query: 'other' }], bob);
    expect(await history()).toMatchObject([{ query: 'pepsi' }]);
  });

  it('removes one search, or all of them, and goes with the account', async () => {
    const [a, b, c] = [search('a1'), search('b1'), search('c1')];
    await save([a, b, c]);
    expect((await call('DELETE', `${PATH}/${b.id}`, ann)).statusCode).toBe(204);
    expect((await call('DELETE', `${PATH}/${b.id}`, ann)).statusCode).toBe(204);
    expect(await history()).toHaveLength(2);
    expect((await call('DELETE', PATH, ann)).statusCode).toBe(204);
    expect(await history()).toEqual([]);

    await save([a]);
    await db.delete(users).where(eq(users.email, 'ann@example.test'));
    expect(await db.$count(aiSearchHistory)).toBe(0);
  });

  it('refuses bad input', async () => {
    const ok = search('pepsi');
    const bad = [
      {},
      { searches: [] },
      { searches: [{ ...ok, id: 'x' }] },
      { searches: [{ ...ok, query: '  ' }] },
      { searches: [{ ...ok, query: 'a\0b' }] },
      { searches: [{ ...ok, query: 'x'.repeat(301) }] },
      { searches: [{ ...ok, searchedAt: 'yesterday' }] },
      { searches: [{ ...ok, productIds: ['no such'] }] },
      { searches: [{ ...ok, productIds: Array.from({ length: 13 }, (_, i) => `p${i}`) }] },
      { searches: [{ ...ok, userId: 'someone' }] },
      { searches: Array.from({ length: 51 }, () => search('x')) },
    ];
    for (const body of bad) expect((await call('POST', PATH, ann, body)).statusCode).toBe(400);
    expect((await call('DELETE', `${PATH}/not-a-uuid`, ann)).statusCode).toBe(400);
    expect(await history()).toEqual([]);
  });
});
