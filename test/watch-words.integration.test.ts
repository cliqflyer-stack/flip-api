/**
 * Watched words against a real Postgres: saving them, and today's deals for them.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const WORDS = '/api/v1/me/watch-words';
const MERGE = `${WORDS}/merge`;
const DEALS = '/api/v1/watch-words/deals';
const OFFERS = '/api/v1/search/offers';
const day = 86_400_000;

type Word = { id: string; word: string; minCents: number | null; maxCents: number | null; favoritesOnly: boolean; sort: string; addedAt: string };

describe.skipIf(!local)('watched words (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const { flyers, hotspots, merchants, products, storeLocations, watchWords } = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');

  let app: FastifyInstance;
  let ann: string;
  let bob: string;

  const call = (method: 'GET' | 'PATCH' | 'POST' | 'DELETE', path: string, token?: string, payload?: object) =>
    app.inject({ method, url: path, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const register = async (email: string) =>
    (await call('POST', '/api/v1/auth/register', undefined, { email, password: 'correct-horse', name: 'Shopper' })).json().token;
  const add = async (body: object, token = ann) => (await call('POST', WORDS, token, body)).json().word as Word;
  const words = async (token = ann) => (await call('GET', WORDS, token)).json().words as Word[];
  const refusal = async (res: ReturnType<typeof call>) => {
    const { statusCode, json } = await res;
    return [statusCode, json().error.code];
  };
  const deals = async (word: object, rest: object = {}) => {
    const res = await call('POST', DEALS, undefined, { words: [{ id: 'w', ...word }], ...rest });
    expect(res.statusCode).toBe(200);
    return res.json().words[0] as { id: string; total: number; offers: { productId: string }[] };
  };
  const found = async (word: object, rest?: object) => (await deals(word, rest)).offers.map((o) => o.productId);

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    delete process.env.TRUST_PROXY;
    delete process.env.S3_BUCKET;
    await db.execute(sql`truncate hotspots, products, flyers, store_locations, merchants restart identity cascade`);
    await db.insert(merchants).values(['north', 'salt', 'tool'].map((id) => ({ id, name: id, slug: id })));
    await db.insert(storeLocations).values({ id: 'markham', merchantId: 'salt', name: 'Salt', address: '1 Main', city: 'Markham', province: 'ON' });
    const flyer = (id: string, merchantId: string, over: object = {}) => ({
      id, merchantId, title: id, flyerImageUrl: '/f.jpg', status: 'published', validTo: new Date(Date.now() + 7 * day), ...over,
    });
    await db.insert(flyers).values([
      flyer('f_north', 'north'),
      flyer('f_salt', 'salt', { storeLocationId: 'markham', validTo: new Date(Date.now() + day) }),
      flyer('f_tool', 'tool'),
      flyer('f_ended', 'north', { validTo: new Date(Date.now() - day) }),
      flyer('f_upcoming', 'north', { validFrom: new Date(Date.now() + day) }),
      flyer('f_draft', 'north', { status: 'draft' }),
    ]);
    const rows: [id: string, flyer: string, merchant: string, name: string, price: string | null][] = [
      ['milk_n', 'f_north', 'north', '2% Milk', '4.49'],
      ['milk_s', 'f_salt', 'salt', 'Whole Milk', '5.00'],
      ['milk_choc', 'f_north', 'north', 'Chocolate Milk', '5.01'],
      ['milk_free', 'f_north', 'north', 'Oat Milk', null],
      ['milk_ended', 'f_ended', 'north', 'Milk', '1.00'],
      ['milk_upcoming', 'f_upcoming', 'north', 'Milk', '1.00'],
      ['milk_draft', 'f_draft', 'north', 'Milk', '1.00'],
      ['eggs', 'f_north', 'north', 'Large Brown Eggs', '3.99'],
      ['paint', 'f_tool', 'tool', 'Interior Eggshell Paint', '34.99'],
      ['hammer', 'f_tool', 'tool', 'Claw Hammer', '11.99'],
      ['shampoo', 'f_salt', 'salt', 'Moisture Shampoo', '6.99'],
      ['pepper', 'f_salt', 'salt', 'Jalapeño Peppers', '1.99'],
      ['candy', 'f_salt', 'salt', "M&M's Peanut", '2.99'],
      ['berries', 'f_salt', 'salt', 'Mixed Berries', '4.00'],
      ['knives', 'f_tool', 'tool', 'Steak Knives', '20.00'],
      ['potato', 'f_salt', 'salt', 'Russet Potato', '3.00'],
      ...Array.from({ length: 12 }, (_, i): [string, string, string, string, string] => [`soup_${i}`, 'f_north', 'north', `Soup ${i}`, `${i + 1}.00`]),
    ];
    await db.insert(products).values(
      rows.map(([id, flyerId, merchantId, name, offerPrice]) => ({ id, flyerId, merchantId, name, offerPrice, imageUrl: `/${id}.jpg` })),
    );
    await db.insert(hotspots).values(
      // Two areas for one product must not show it twice.
      [...rows, rows[0]!].map(([productId, flyerId], i) => ({ id: `h${i}`, flyerId, productId, x: 0, y: 0, width: 0.1, height: 0.1 })),
    );
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate users restart identity cascade`);
    app = await buildApp();
    ann = await register('ann@example.test');
    bob = await register('bob@example.test');
  });
  afterEach(async () => {
    await app.close();
  });

  describe('deals', () => {
    it('shows current deals without an account, cheapest first, missing prices last', async () => {
      const body = await deals({ word: 'milk' });
      expect(body).toMatchObject({ id: 'w', total: 4 });
      expect(body.offers.map((o) => o.productId)).toEqual(['milk_n', 'milk_s', 'milk_choc', 'milk_free']);
      expect(body.offers[0]).toMatchObject({ flyerId: 'f_north', priceCents: 449, merchantName: 'north', currency: 'CAD' });
      expect(await db.$count(watchWords)).toBe(0);
    });

    it('matches whole words, plurals, accents and apostrophes', async () => {
      expect(await found({ word: 'ham' })).toEqual([]);
      expect(await found({ word: 'egg' })).toEqual(['eggs']);
      expect(await found({ word: 'jalapeno pepper' })).toEqual(['pepper']);
      expect(await found({ word: 'Jalapeños' })).toEqual(['pepper']);
      expect(await found({ word: 'M&Ms' })).toEqual(['candy']);
      expect(await found({ word: 'berry' })).toEqual(['berries']);
      expect(await found({ word: 'knife' })).toEqual(['knives']);
      expect(await found({ word: 'potatoes' })).toEqual(['potato']);
      expect(await found({ word: '100% _' })).toEqual([]);
      expect(await found({ word: 'the' })).toEqual([]);
    });

    it('keeps to the price range, both ends included', async () => {
      expect(await found({ word: 'milk', maxCents: 500 })).toEqual(['milk_n', 'milk_s']);
      expect(await found({ word: 'milk', minCents: 500 })).toEqual(['milk_s', 'milk_choc']);
      expect(await found({ word: 'milk', minCents: 500, maxCents: 500 })).toEqual(['milk_s']);
    });

    it('sorts four ways', async () => {
      const favoriteIds = ['salt'];
      expect(await found({ word: 'milk', sort: 'favorites' }, { favoriteIds })).toEqual(['milk_s', 'milk_n', 'milk_choc', 'milk_free']);
      expect(await found({ word: 'milk', sort: 'favorites' })).toEqual(['milk_n', 'milk_s', 'milk_choc', 'milk_free']);
      expect((await found({ word: 'milk', sort: 'ending' }))[0]).toBe('milk_s');
      expect(await found({ word: 'milk', sort: 'relevance' })).toHaveLength(4);
    });

    it('keeps to the city and to favourite stores', async () => {
      expect(await found({ word: 'milk' }, { cityId: 'nowhere-on' })).toEqual(['milk_n', 'milk_choc', 'milk_free']);
      expect(await found({ word: 'milk' }, { cityId: 'markham-on' })).toHaveLength(4);
      expect(await found({ word: 'milk', favoritesOnly: true }, { favoriteIds: ['salt'] })).toEqual(['milk_s']);
      expect(await found({ word: 'milk', favoritesOnly: true })).toEqual([]);
    });

    it('sends ten deals and the total, each word with its own settings', async () => {
      const res = await call('POST', DEALS, undefined, {
        words: [{ id: 'a', word: 'soup' }, { id: 'b', word: 'gravel' }, { id: 'c', word: 'milk', maxCents: 450 }],
      });
      const [soup, gravel, milk] = res.json().words;
      expect([soup.id, soup.total, soup.offers.length]).toEqual(['a', 12, 10]);
      expect(gravel).toEqual({ id: 'b', total: 0, offers: [] });
      expect([milk.id, milk.total]).toEqual(['c', 1]);
    });

    it('finds the same deals on the results screen', async () => {
      const search = async (body: object) =>
        (await call('POST', OFFERS, undefined, body)).json().offers.map((o: { productId: string }) => o.productId);
      expect(await search({ query: 'egg', wholeWords: true })).toEqual(['eggs']);
      expect((await search({ query: 'egg' })).sort()).toEqual(['eggs', 'paint']);
      expect(await search({ query: 'milk', wholeWords: true, maxCents: 500, minCents: null, sort: 'price' })).toEqual(['milk_n', 'milk_s']);
      expect((await search({ query: 'milk', wholeWords: true, sort: 'price', firstMerchantIds: ['salt'] }))[0]).toBe('milk_s');
      expect(await search({ query: 'the', wholeWords: true })).toEqual([]);
    });

    it('refuses bad input', async () => {
      const status = async (body: object) => (await call('POST', DEALS, undefined, body)).statusCode;
      expect(await status({})).toBe(400);
      expect(await status({ words: [{ id: 'a', word: 'm' }] })).toBe(400);
      expect(await status({ words: [{ id: 'a', word: 'milk', minCents: 2, maxCents: 1 }] })).toBe(400);
      expect(await status({ words: [{ id: 'a', word: 'milk', sort: 'random' }] })).toBe(400);
      expect(await status({ words: [], email: 'x' })).toBe(400);
      expect(await status({ words: Array.from({ length: 31 }, (_, i) => ({ id: `${i}`, word: 'milk' })) })).toBe(400);
      expect(await status({ words: [] })).toBe(200);
    });
  });

  describe('saved words', () => {
    it('needs an account', async () => {
      for (const [method, path] of [
        ['GET', WORDS], ['POST', WORDS], ['POST', MERGE], ['PATCH', `${WORDS}/x`], ['DELETE', `${WORDS}/x`],
      ] as const) {
        expect(await refusal(call(method, path, undefined, method === 'GET' ? undefined : {}))).toEqual([401, 'UNAUTHENTICATED']);
      }
    });

    it('adds, changes and removes a word', async () => {
      const word = await add({ word: ' Milk ' });
      expect(word).toMatchObject({ word: 'Milk', minCents: null, maxCents: null, favoritesOnly: false, sort: 'price' });
      const res = await call('PATCH', `${WORDS}/${word.id}`, ann, { maxCents: 500, sort: 'favorites', favoritesOnly: true });
      expect(res.json().word).toEqual({ ...word, maxCents: 500, sort: 'favorites', favoritesOnly: true });
      await call('PATCH', `${WORDS}/${word.id}`, ann, { maxCents: null, word: 'Oat milk' });
      expect(await words()).toEqual([{ ...word, word: 'Oat milk', sort: 'favorites', favoritesOnly: true }]);
      expect((await call('DELETE', `${WORDS}/${word.id}`, ann)).statusCode).toBe(204);
      expect(await words()).toEqual([]);
    });

    it('refuses a word twice, words without letters and an upside-down range', async () => {
      const eggs = await add({ word: 'Eggs' });
      const milk = await add({ word: 'milk', minCents: 300 });
      expect(await refusal(call('POST', WORDS, ann, { word: 'egg' }))).toEqual([409, 'WORD_ALREADY_WATCHED']);
      expect(await refusal(call('PATCH', `${WORDS}/${milk.id}`, ann, { word: 'EGG' }))).toEqual([409, 'WORD_ALREADY_WATCHED']);
      expect((await call('PATCH', `${WORDS}/${eggs.id}`, ann, { word: 'egg' })).statusCode).toBe(200);
      expect(await refusal(call('POST', WORDS, ann, { word: '&&' }))).toEqual([422, 'WORD_NOT_SEARCHABLE']);
      expect(await refusal(call('PATCH', `${WORDS}/${milk.id}`, ann, { maxCents: 200 }))).toEqual([422, 'INVALID_PRICE_RANGE']);
      expect(await refusal(call('POST', WORDS, ann, { word: 'tea', minCents: 2, maxCents: 1 }))).toEqual([400, 'VALIDATION_ERROR']);
      expect(await refusal(call('PATCH', `${WORDS}/${milk.id}`, ann, {}))).toEqual([400, 'VALIDATION_ERROR']);
      expect(await refusal(call('POST', WORDS, ann, { word: 'tea', userId: 'x' }))).toEqual([400, 'VALIDATION_ERROR']);
    });

    it("cannot reach another person's words", async () => {
      const { id } = await add({ word: 'milk' });
      expect(await refusal(call('PATCH', `${WORDS}/${id}`, bob, { maxCents: 1 }))).toEqual([404, 'WATCH_WORD_NOT_FOUND']);
      await call('DELETE', `${WORDS}/${id}`, bob);
      expect(await words(bob)).toEqual([]);
      expect(await words()).toMatchObject([{ id, maxCents: null }]);
      expect((await add({ word: 'milk' }, bob)).word).toBe('milk');
    });

    it('stops at thirty and at one of each, also when requests arrive together', async () => {
      const same = await Promise.all(['tea', 'teas', 'Tea'].map((word) => call('POST', WORDS, ann, { word })));
      expect(same.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
      for (let i = 0; i < 28; i++) await add({ word: `thing ${i}` });
      const last = await Promise.all(['ham', 'jam', 'yam'].map((word) => call('POST', WORDS, ann, { word })));
      expect(last.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
      expect(await words()).toHaveLength(30);
    });

    it('moves words from a phone, safely when sent twice', async () => {
      const mine = await add({ word: 'Milk', maxCents: 500 });
      const guest = (id: string, word: string, over: object = {}) => ({ id, word, addedAt: '2026-12-01T00:00:00.000Z', ...over });
      const ahead = new Date(Date.now() + 365 * day).toISOString();
      const payload = { words: [guest('g1', 'milks', { maxCents: 1 }), guest('g2', 'Tea', { sort: 'ending' }), guest('g3', 'Rice', { addedAt: ahead })] };
      for (let i = 0; i < 2; i++) {
        const res = await call('POST', MERGE, ann, payload);
        expect(res.statusCode).toBe(200);
        expect(res.json().skipped).toEqual([]);
        expect(res.json().words).toHaveLength(3);
        expect(res.json().words).toContainEqual(mine);
      }
      const saved = await words();
      expect(saved.at(-1)).toMatchObject({ word: 'Tea', sort: 'ending', addedAt: '2026-12-01T00:00:00.000Z' });
      expect(Math.max(...saved.map((w) => Date.parse(w.addedAt)))).toBeLessThanOrEqual(Date.now());

      const many = Array.from({ length: 30 }, (_, i) => guest(`m${i}`, `item ${i}`));
      const full = await call('POST', MERGE, ann, { words: many });
      expect(full.json().words).toHaveLength(30);
      expect(full.json().skipped).toEqual(['m27', 'm28', 'm29']);
    });
  });
});
