/**
 * Shopping list, watch list and price alerts against a real Postgres.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PushMessage, PushSender } from '../src/services/price-watch/push.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const DAY = 24 * 60 * 60_000;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;

describe.skipIf(!local)('lists and price alerts (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const schema = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');
  const { queueAlerts, sendAlerts, checkReceipts } = await import('../src/services/price-watch/alerts.js');
  const { PushRetryableError } = await import('../src/services/price-watch/push.js');
  const { merchants, flyers, products, hotspots, users, priceWatches, priceAlerts, pushDevices, storeLocations } = schema;

  let app: FastifyInstance;
  let ann: string;
  let annRefresh: string;
  let bob: string;

  const call = (method: 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE', path: string, token?: string, payload?: object) =>
    app.inject({ method, url: path, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });

  async function addFlyer(id: string, merchantId: string, values: Partial<typeof flyers.$inferInsert> = {}) {
    await db.insert(flyers).values({ id, merchantId, title: id, flyerImageUrl: '/f.jpg', ...values });
  }
  async function addProduct(id: string, flyerId: string, merchantId: string, name: string, price: string | null, unit = '12 x 355 mL') {
    await db.insert(products).values({ id, flyerId, merchantId, name, unit, offerPrice: price, regularPrice: price, imageUrl: `/${id}.jpg` });
    await db.insert(hotspots).values({ id: `h_${id}`, flyerId, productId: id, x: 0, y: 0, width: 0.1, height: 0.1 });
  }
  const register = async (email: string) => {
    const res = await call('POST', '/api/v1/auth/register', undefined, { email, password: 'correct-horse', name: 'Shopper' });
    return res.json() as { token: string; refreshToken: string };
  };

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    delete process.env.TRUST_PROXY;
    delete process.env.S3_BUCKET;
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate users, merchants, flyers, products, shopping_list_items restart identity cascade`);
    await db.insert(merchants).values([
      { id: 'nofrills', name: 'No Frills', slug: 'no-frills' },
      { id: 'walmart', name: 'Walmart', slug: 'walmart' },
    ]);
    await addFlyer('f1', 'nofrills', { validTo: new Date(Date.now() + DAY) });
    await addFlyer('old', 'walmart', { validTo: new Date(Date.now() - DAY) });
    await addFlyer('draft', 'walmart', { status: 'draft' });
    await addProduct('pepsi', 'f1', 'nofrills', 'Pepsi Original', '7.99');
    await addProduct('bread', 'f1', 'nofrills', 'Bread', null, 'each');
    await addProduct('coke', 'old', 'walmart', 'Coca-Cola', '6.99');
    await addProduct('secret', 'draft', 'walmart', 'Unreleased', '1.00');
    app = await buildApp();
    const a = await register('ann@example.test');
    ann = a.token;
    annRefresh = a.refreshToken;
    bob = (await register('bob@example.test')).token;
  });
  afterEach(async () => {
    await app.close();
  });

  describe('shopping list', () => {
    const list = async (token = ann) => (await call('GET', '/api/v1/me/list', token)).json().items;

    it('needs a signed-in user on every route', async () => {
      for (const [method, path] of [
        ['GET', '/api/v1/me/list'],
        ['PUT', '/api/v1/me/list/pepsi'],
        ['PUT', '/api/v1/me/list/custom/x'],
        ['PATCH', '/api/v1/me/list/pepsi'],
        ['DELETE', '/api/v1/me/list/pepsi'],
        ['POST', '/api/v1/me/list/merge'],
        ['GET', '/api/v1/me/watchlist'],
        ['POST', '/api/v1/me/watchlist'],
        ['PATCH', '/api/v1/me/watchlist/x'],
        ['DELETE', '/api/v1/me/watchlist/x'],
        ['PUT', '/api/v1/me/push-device'],
        ['DELETE', '/api/v1/me/push-device'],
      ] as const) {
        const res = await call(method, path);
        expect([path, res.statusCode]).toEqual([path, 401]);
        expect(res.json().error.code).toBe('UNAUTHENTICATED');
      }
    });

    it('adds, changes, completes and removes a product', async () => {
      const added = await call('PUT', '/api/v1/me/list/pepsi', ann);
      expect(added.statusCode).toBe(200);
      expect(added.json().item).toMatchObject({
        productId: 'pepsi', flyerId: 'f1', merchantName: 'No Frills', priceCents: 799, currency: 'CAD',
        quantity: 1, completed: false, source: 'flyer', offerStatus: 'current',
      });

      await call('PATCH', '/api/v1/me/list/pepsi', ann, { quantity: 3 });
      await call('PATCH', '/api/v1/me/list/pepsi', ann, { completed: true });
      // A repeated add (a retry, or a second phone) must not reset anything.
      await call('PUT', '/api/v1/me/list/pepsi', ann);
      expect(await list()).toMatchObject([{ productId: 'pepsi', quantity: 3, completed: true }]);

      expect((await call('DELETE', '/api/v1/me/list/pepsi', ann)).statusCode).toBe(204);
      expect((await call('DELETE', '/api/v1/me/list/pepsi', ann)).statusCode).toBe(204);
      expect(await list()).toEqual([]);
    });

    it("keeps each person's list to themselves", async () => {
      await call('PUT', '/api/v1/me/list/pepsi', ann);
      expect(await list(bob)).toEqual([]);
      expect((await call('PATCH', '/api/v1/me/list/pepsi', bob, { quantity: 9 })).statusCode).toBe(404);
      await call('DELETE', '/api/v1/me/list/pepsi', bob);
      expect(await list()).toMatchObject([{ quantity: 1 }]);
    });

    it('refuses bad input', async () => {
      await call('PUT', '/api/v1/me/list/pepsi', ann);
      for (const body of [{ quantity: 0 }, { quantity: 100 }, { quantity: 1.5 }, {}, { userId: 'x', quantity: 2 }]) {
        expect((await call('PATCH', '/api/v1/me/list/pepsi', ann, body)).statusCode).toBe(400);
      }
      expect((await call('PUT', '/api/v1/me/list/no%20such', ann)).statusCode).toBe(400);
      expect((await call('PUT', '/api/v1/me/list/nope', ann)).json().error.code).toBe('PRODUCT_NOT_FOUND');
      expect((await call('PUT', '/api/v1/me/list/secret', ann)).statusCode).toBe(404);
    });

    it('keeps an item whose flyer has ended or been deleted', async () => {
      await call('PUT', '/api/v1/me/list/coke', ann);
      expect(await list()).toMatchObject([{ productId: 'coke', flyerId: 'old', offerStatus: 'ended' }]);
      await db.delete(flyers).where(eq(flyers.id, 'old'));
      expect(await list()).toMatchObject([
        { productId: 'coke', flyerId: null, name: 'Coca-Cola', priceCents: 699, offerStatus: 'ended' },
      ]);
      expect((await call('PATCH', '/api/v1/me/list/coke', ann, { completed: true })).statusCode).toBe(200);
    });

    it('merges a list from the phone, also when it is sent twice', async () => {
      await call('PUT', '/api/v1/me/list/pepsi', ann, { quantity: 2 });
      const guest = {
        items: [
          { productId: 'pepsi', quantity: 5, completed: true, source: 'flyer' },
          { productId: 'bread', quantity: 1, completed: true, source: 'ai' },
          { productId: 'gone', quantity: 1, completed: false, source: 'flyer' },
        ],
      };
      for (let i = 0; i < 2; i++) {
        const res = await call('POST', '/api/v1/me/list/merge', ann, guest);
        expect(res.json().skipped).toEqual(['gone']);
        expect(res.json().items).toMatchObject([
          { productId: 'pepsi', quantity: 5, completed: false },
          { productId: 'bread', quantity: 1, completed: true, source: 'ai', priceCents: null },
        ]);
      }
    });

    it('describes products for a list kept on the phone, without an account', async () => {
      const res = await call('POST', '/api/v1/list/preview', undefined, { productIds: ['pepsi', 'coke', 'secret', 'gone'] });
      const found = Object.fromEntries(res.json().products.map((p: any) => [p.productId, p.offerStatus]));
      expect(found).toEqual({ pepsi: 'current', coke: 'ended' });
      expect((await call('POST', '/api/v1/list/preview', undefined, { productIds: 'x' })).statusCode).toBe(400);
    });

    describe('typed items', () => {
      const MILK = 'custom_11111111-1111-4111-8111-111111111111';
      const EGGS = 'custom_22222222-2222-4222-8222-222222222222';
      const putCustom = (id: string, body: object, token = ann) => call('PUT', `/api/v1/me/list/custom/${id}`, token, body);

      it('adds, completes, reopens and removes one on the own list', async () => {
        const added = await putCustom(MILK, { name: '  Oat \n milk ', merchantId: null });
        expect(added.statusCode).toBe(200);
        expect(added.json().item).toMatchObject({
          productId: MILK, name: 'Oat milk', source: 'custom', merchantId: null, merchantName: '', flyerId: null,
          priceCents: null, quantity: 1, completed: false, offerStatus: 'current',
        });
        await call('PATCH', `/api/v1/me/list/${MILK}`, ann, { completed: true, quantity: 2 });
        // A retry must not reset anything.
        await putCustom(MILK, { name: 'Oat milk', merchantId: null });
        expect(await list()).toMatchObject([{ productId: MILK, quantity: 2, completed: true, offerStatus: 'current' }]);
        const reopened = await call('PATCH', `/api/v1/me/list/${MILK}`, ann, { completed: false });
        expect(reopened.json().item).toMatchObject({ name: 'Oat milk', completed: false });
        await call('DELETE', `/api/v1/me/list/${MILK}`, ann);
        expect(await list()).toEqual([]);
      });

      it('files one under a store, and on the own list when the store is unknown', async () => {
        const inStore = await putCustom(MILK, { name: 'Milk', merchantId: 'nofrills', quantity: 3 });
        expect(inStore.json().item).toMatchObject({ merchantId: 'nofrills', merchantName: 'No Frills', quantity: 3 });
        const unknown = await putCustom(EGGS, { name: 'Eggs', merchantId: 'closed' });
        expect(unknown.json().item).toMatchObject({ merchantId: null, merchantName: '' });
      });

      it("cannot reach another person's item, even with the same id", async () => {
        await putCustom(MILK, { name: 'Milk', merchantId: null });
        await putCustom(MILK, { name: 'Soy milk', merchantId: null }, bob);
        expect(await list()).toMatchObject([{ name: 'Milk' }]);
        expect(await list(bob)).toMatchObject([{ name: 'Soy milk' }]);
      });

      it('refuses bad input', async () => {
        for (const body of [
          { merchantId: null },
          { name: '   ', merchantId: null },
          { name: 'x'.repeat(101), merchantId: null },
          { name: 'Milk' },
          { name: 'Milk', merchantId: null, quantity: 0 },
          { name: 'Milk', merchantId: null, priceCents: 1 },
        ]) {
          expect((await putCustom(MILK, body)).statusCode).toBe(400);
        }
        expect((await putCustom('pepsi', { name: 'Milk', merchantId: null })).statusCode).toBe(400);
        expect(await list()).toEqual([]);
      });

      it('stops at the size limit', async () => {
        const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, 'ann@example.test'));
        await db.insert(schema.shoppingListItems).values(
          Array.from({ length: 200 }, (_, i) => ({ userId: user!.id, productId: `p${i}`, merchantName: '', name: 'x', imageUrl: '' })),
        );
        const res = await putCustom(MILK, { name: 'Milk', merchantId: null });
        expect([res.statusCode, res.json().error.code]).toEqual([409, 'LIST_FULL']);
      });

      it('merges them from the phone with products, also when sent twice', async () => {
        const guest = {
          items: [
            { productId: MILK, quantity: 2, completed: true, source: 'custom', name: 'Milk', merchantId: null },
            { productId: 'pepsi', quantity: 1, completed: false, source: 'flyer' },
            { productId: EGGS, quantity: 1, completed: false, source: 'custom', name: 'Eggs', merchantId: 'nofrills' },
          ],
        };
        for (let i = 0; i < 2; i++) {
          const res = await call('POST', '/api/v1/me/list/merge', ann, guest);
          expect(res.json().skipped).toEqual([]);
          expect(res.json().items).toMatchObject([
            { productId: MILK, name: 'Milk', quantity: 2, completed: true, merchantId: null },
            { productId: 'pepsi', source: 'flyer' },
            { productId: EGGS, name: 'Eggs', merchantName: 'No Frills', completed: false },
          ]);
        }
        const nameless = { items: [{ productId: MILK, quantity: 1, completed: false, source: 'custom' }] };
        expect((await call('POST', '/api/v1/me/list/merge', ann, nameless)).statusCode).toBe(400);
      });
    });

    it('answers a browser preflight for PATCH', async () => {
      const res = await app.inject({
        method: 'OPTIONS', url: '/api/v1/me/list/pepsi',
        headers: { origin: 'https://app.example.test', 'access-control-request-method': 'PATCH' },
      });
      expect(res.headers['access-control-allow-methods']).toContain('PATCH');
    });
  });

  /** Next week's flyer: the same Pepsi as a new product row, written slightly differently. */
  async function nextFlyer(price: string, id = 'f2') {
    await db.update(flyers).set({ validTo: new Date(Date.now() - 1000) }).where(eq(flyers.merchantId, 'nofrills'));
    await addFlyer(id, 'nofrills', { validTo: new Date(Date.now() + 7 * DAY) });
    await addProduct(`pepsi_${id}`, id, 'nofrills', 'PEPSI original', price, '12x355ml');
  }
  const watch = async (token = ann) =>
    (await call('POST', '/api/v1/me/watchlist', token, { productId: 'pepsi' })).json().item;
  const watchlist = async (token = ann) => (await call('GET', '/api/v1/me/watchlist', token)).json().items;

  describe('watch list', () => {
    it('follows a product into the next flyer of the same chain', async () => {
      const first = await call('POST', '/api/v1/me/watchlist', ann, { productId: 'pepsi' });
      expect(first.statusCode).toBe(201);
      expect(first.json().item).toMatchObject({ baselineCents: 799, currentCents: 799, status: 'same', notify: false });

      await nextFlyer('6.49');
      // Cheaper still, but at another chain.
      await addFlyer('w2', 'walmart', {});
      await addProduct('pepsi_w', 'w2', 'walmart', 'Pepsi Original', '4.99');

      expect(await watchlist()).toMatchObject([
        { productId: 'pepsi_f2', flyerId: 'f2', productIds: ['pepsi', 'pepsi_f2'], merchantName: 'No Frills', baselineCents: 799, currentCents: 649, changeCents: 150, status: 'drop' },
      ]);
      // Watching it from the new flyer is the same watch, with the first price kept.
      const again = await call('POST', '/api/v1/me/watchlist', ann, { productId: 'pepsi_f2' });
      expect(again.statusCode).toBe(200);
      expect(again.json().item.baselineCents).toBe(799);
    });

    it('says when there is no current offer', async () => {
      await watch();
      await db.update(flyers).set({ validTo: new Date(Date.now() - 1000) });
      expect(await watchlist()).toMatchObject([{ status: 'unavailable', currentCents: null, flyerId: null, name: 'Pepsi Original' }]);
    });

    it('refuses products without a price, unknown ones and drafts', async () => {
      const add = (productId: string) => call('POST', '/api/v1/me/watchlist', ann, { productId });
      expect((await add('bread')).json().error.code).toBe('PRODUCT_HAS_NO_PRICE');
      expect((await add('nope')).statusCode).toBe(404);
      expect((await add('secret')).statusCode).toBe(404);
    });

    it("cannot reach another person's watch", async () => {
      const { id } = await watch();
      expect((await call('PATCH', `/api/v1/me/watchlist/${id}`, bob, { notify: true })).statusCode).toBe(404);
      await call('DELETE', `/api/v1/me/watchlist/${id}`, bob);
      expect(await watchlist()).toMatchObject([{ id, notify: false }]);
      expect(await watchlist(bob)).toEqual([]);
      expect((await call('DELETE', `/api/v1/me/watchlist/${id}`, ann)).statusCode).toBe(204);
      expect(await watchlist()).toEqual([]);
    });
  });

  describe('price alerts', () => {
    const TOKEN = 'ExponentPushToken[ann-phone]';
    let messages: PushMessage[];
    let push: PushSender;

    beforeEach(() => {
      messages = [];
      push = {
        send: vi.fn(async (batch: PushMessage[]) => {
          messages.push(...batch);
          return batch.map((_, i) => ({ ok: true as const, ticketId: `t${messages.length}_${i}` }));
        }),
        receipts: vi.fn(async () => new Map()),
      };
    });
    const registerPhone = (token = ann, value = TOKEN) =>
      call('PUT', '/api/v1/me/push-device', token, { token: value, platform: 'ios' });
    const run = async () => {
      const queued = await queueAlerts(new Date());
      await sendAlerts(push, log);
      return queued;
    };
    const watchWithBell = async () => {
      const { id } = await watch();
      await call('PATCH', `/api/v1/me/watchlist/${id}`, ann, { notify: true });
      return id as string;
    };

    it('sends one alert for a drop, and another only for a lower price', async () => {
      expect((await registerPhone()).statusCode).toBe(204);
      await watchWithBell();
      expect(await run()).toBe(0);

      await nextFlyer('6.49');
      expect(await run()).toBe(1);
      expect(await run()).toBe(0);
      expect(messages).toEqual([
        {
          to: TOKEN,
          title: 'Price drop: Pepsi Original',
          body: 'Now $6.49 at No Frills. It was $7.99 when you added it.',
          data: { flyerId: 'f2', productId: 'pepsi_f2' },
        },
      ]);

      await nextFlyer('7.99', 'f3'); // back to the first price
      expect(await run()).toBe(0);
      await nextFlyer('6.49', 'f4');
      expect(await run()).toBe(1);
    });

    it('queues once when two servers check at the same moment', async () => {
      await registerPhone();
      await watchWithBell();
      await nextFlyer('6.49');
      const queued = await Promise.all([queueAlerts(new Date()), queueAlerts(new Date())]);
      expect(queued.reduce((a, b) => a + b)).toBe(1);
      await Promise.all([sendAlerts(push, log), sendAlerts(push, log)]);
      expect(messages).toHaveLength(1);
    });

    it('is silent without the bell, and about a drop already on screen when the bell is turned on', async () => {
      await registerPhone();
      const { id } = await watch();
      await nextFlyer('6.49');
      expect(await run()).toBe(0);
      await call('PATCH', `/api/v1/me/watchlist/${id}`, ann, { notify: true });
      expect(await run()).toBe(0);
      await nextFlyer('5.99', 'f3');
      expect(await run()).toBe(1);
    });

    it('does not send what was queued before the bell was turned off', async () => {
      await registerPhone();
      const id = await watchWithBell();
      await nextFlyer('6.49');
      await queueAlerts(new Date());
      await call('PATCH', `/api/v1/me/watchlist/${id}`, ann, { notify: false });
      await sendAlerts(push, log);
      expect(messages).toEqual([]);
      expect((await db.select().from(priceAlerts))[0]?.status).toBe('cancelled');
    });

    it('waits for a phone instead of using up the drop', async () => {
      await watchWithBell();
      await nextFlyer('6.49');
      expect(await run()).toBe(0);
      await registerPhone();
      expect(await run()).toBe(1);
    });

    it('tries again when the service is busy, and never after an unclear failure', async () => {
      await registerPhone();
      await watchWithBell();
      await nextFlyer('6.49');
      vi.mocked(push.send).mockRejectedValueOnce(new PushRetryableError('503'));
      await run();
      expect((await db.select().from(priceAlerts))[0]?.status).toBe('pending');
      await sendAlerts(push, log);
      expect(messages).toHaveLength(1);

      await nextFlyer('5.99', 'f3');
      vi.mocked(push.send).mockRejectedValueOnce(new Error('timeout'));
      await run();
      await sendAlerts(push, log);
      expect(messages).toHaveLength(1);
    });

    it('forgets a phone that no longer has the app', async () => {
      await registerPhone();
      await watchWithBell();
      await nextFlyer('6.49');
      await run();
      vi.mocked(push.receipts).mockImplementation(async (ids) => new Map(ids.map((id) => [id, { ok: false, gone: true }])));
      await checkReceipts(push, new Date(Date.now() + 20 * 60_000));
      expect(await db.select().from(pushDevices)).toEqual([]);
    });

    it('stops at sign-out, also when only the refresh token is left to send', async () => {
      await registerPhone();
      await watchWithBell();
      await call('POST', '/api/v1/auth/logout', undefined, { refreshToken: annRefresh });
      expect(await db.select().from(pushDevices)).toEqual([]);
      await nextFlyer('6.49');
      expect(await run()).toBe(0);
    });

    it('moves a phone to the person who signs in on it', async () => {
      await registerPhone(ann);
      await registerPhone(bob);
      const rows = await db.select({ email: users.email }).from(pushDevices).innerJoin(users, eq(users.id, pushDevices.userId));
      expect(rows).toEqual([{ email: 'bob@example.test' }]);
    });

    it('sends one notification for several drops on the same phone', async () => {
      await registerPhone();
      await addProduct('chips', 'f1', 'nofrills', 'Chips', '4.00', '200 g');
      await watchWithBell();
      const chips = (await call('POST', '/api/v1/me/watchlist', ann, { productId: 'chips' })).json().item.id as string;
      await call('PATCH', `/api/v1/me/watchlist/${chips}`, ann, { notify: true });
      await db.update(products).set({ offerPrice: '6.49' }).where(eq(products.id, 'pepsi'));
      await db.update(products).set({ offerPrice: '3.00' }).where(eq(products.id, 'chips'));

      expect(await run()).toBe(2);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ title: '2 price drops on your watch list', data: { view: 'watchlist' } });
      const alerts = await db.select().from(priceAlerts);
      expect(alerts.map((a) => a.status)).toEqual(['sent', 'sent']);
      expect(new Set(alerts.map((a) => a.ticketId)).size).toBe(1);

      vi.mocked(push.receipts).mockImplementation(async (ids) => new Map(ids.map((id) => [id, { ok: true, gone: false }])));
      await checkReceipts(push, new Date(Date.now() + 20 * 60_000));
      expect(vi.mocked(push.receipts).mock.calls[0]![0]).toHaveLength(1);
      expect((await db.select().from(priceAlerts)).map((a) => a.status)).toEqual(['delivered', 'delivered']);
    });

    describe('in the city of the shopper', () => {
      const inFlyerOf = async (city: string, id: string, price: string) => {
        await db
          .insert(storeLocations)
          .values({ id: `loc_${id}`, merchantId: 'nofrills', name: city, address: '1 Main St', city, province: 'ON', postalCode: 'L3R 0G5' });
        await addFlyer(id, 'nofrills', { storeLocationId: `loc_${id}`, validTo: new Date(Date.now() + DAY) });
        await addProduct(`pepsi_${id}`, id, 'nofrills', 'Pepsi Original', price);
      };
      const livesIn = (city: string) =>
        db.update(users).set({ preferredCityId: city }).where(eq(users.email, 'ann@example.test'));

      it('says nothing about a drop in another city', async () => {
        await livesIn('markham-on');
        await registerPhone();
        await watchWithBell();
        await inFlyerOf('Brantford', 'away', '5.99');
        expect(await run()).toBe(0);
        await inFlyerOf('Markham', 'home', '6.49');
        expect(await run()).toBe(1);
        expect(messages[0]).toMatchObject({ data: { flyerId: 'home' } });
      });

      it('is not silenced by a lower price elsewhere when the bell is turned on', async () => {
        await livesIn('markham-on');
        await registerPhone();
        await inFlyerOf('Brantford', 'away', '5.99');
        await watchWithBell();
        await inFlyerOf('Markham', 'home', '6.49');
        expect(await run()).toBe(1);
      });

      it('tells someone without a city about any of them', async () => {
        await registerPhone();
        await watchWithBell();
        await inFlyerOf('Brantford', 'away', '5.99');
        expect(await run()).toBe(1);
      });
    });

    it('stops on a phone where alerts are switched off, and keeps the bell', async () => {
      await registerPhone();
      await registerPhone(bob, 'ExponentPushToken[bob-phone]');
      await watchWithBell();
      expect((await call('DELETE', '/api/v1/me/push-device', ann)).statusCode).toBe(204);
      expect((await call('DELETE', '/api/v1/me/push-device', ann)).statusCode).toBe(204);
      expect((await db.select().from(pushDevices)).map((d) => d.token)).toEqual(['ExponentPushToken[bob-phone]']);
      await nextFlyer('6.49');
      expect(await run()).toBe(0);
      expect((await db.select().from(priceWatches))[0]?.notify).toBe(true);
      await registerPhone();
      expect(await run()).toBe(1);
    });

    it('refuses a token that is not from Expo', async () => {
      expect((await registerPhone(ann, 'abc')).statusCode).toBe(400);
    });

    it('deletes everything with the account', async () => {
      await registerPhone();
      await watchWithBell();
      await nextFlyer('6.49');
      await queueAlerts(new Date());
      await db.delete(users).where(eq(users.email, 'ann@example.test'));
      expect(await db.$count(priceWatches)).toBe(0);
      expect(await db.$count(priceAlerts)).toBe(0);
    });
  });
});
