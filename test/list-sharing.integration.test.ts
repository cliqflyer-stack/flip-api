/**
 * Shared shopping lists against a real Postgres.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const PASSWORD = 'correct-horse';
const SHARING = '/api/v1/me/list-sharing';
const ID = (n: number) => `custom_00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

interface Person {
  token: string;
  id: string;
}

describe.skipIf(!local)('shared shopping lists (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const schema = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');
  const { users, shoppingListItems, shoppingListMembers, shoppingListInvites } = schema;

  let app: FastifyInstance;
  let ann: Person;
  let bob: Person;
  let cat: Person;

  const call = (method: 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE', path: string, who?: Person, payload?: object) =>
    app.inject({ method, url: path, payload, headers: who ? { authorization: `Bearer ${who.token}` } : {} });
  const register = async (name: string): Promise<Person> => {
    const res = await call('POST', '/api/v1/auth/register', undefined, {
      email: `${name.toLowerCase()}@example.test`, password: PASSWORD, name,
    });
    return { token: res.json().token, id: res.json().user.id };
  };
  const put = (who: Person, n: number, name: string, quantity?: number) =>
    call('PUT', `/api/v1/me/list/custom/${ID(n)}`, who, { name, merchantId: null, ...(quantity ? { quantity } : {}) });
  const patch = (who: Person, n: number, body: object) => call('PATCH', `/api/v1/me/list/${ID(n)}`, who, body);
  const names = async (who: Person): Promise<string[]> =>
    (await call('GET', '/api/v1/me/list', who)).json().items.map((i: { name: string }) => i.name).sort();
  const people = async (who: Person): Promise<string[]> =>
    (await call('GET', SHARING, who)).json().people.map((p: { name: string }) => p.name);
  const invite = async (who: Person): Promise<string> => {
    const res = await call('POST', `${SHARING}/invites`, who);
    expect(res.statusCode).toBe(201);
    return res.json().token;
  };
  const accept = (who: Person, token: string) => call('POST', `${SHARING}/invites/accept`, who, { token });
  const join = async (from: Person, who: Person) => {
    const res = await accept(who, await invite(from));
    expect(res.statusCode).toBe(200);
    return res;
  };
  const outcome = (res: { statusCode: number; json: () => { error: { code: string } } }) => [
    res.statusCode,
    res.json().error.code,
  ];
  const fill = (who: Person, count: number, from = 0) =>
    db.insert(shoppingListItems).values(
      Array.from({ length: count }, (_, i) => ({
        userId: who.id, productId: `p${from + i}`, merchantName: '', name: `n${from + i}`, imageUrl: '',
      })),
    );

  beforeAll(() => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    delete process.env.TRUST_PROXY;
    delete process.env.S3_BUCKET;
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await db.execute(sql`truncate users restart identity cascade`);
    app = await buildApp();
    ann = await register('Ann');
    bob = await register('Bob');
    cat = await register('Cat');
  });
  afterEach(async () => {
    await app.close();
  });

  it('needs a signed-in user on every route', async () => {
    for (const [method, path] of [
      ['GET', SHARING],
      ['DELETE', SHARING],
      ['DELETE', `${SHARING}/people/x`],
      ['POST', `${SHARING}/invites`],
      ['POST', `${SHARING}/invites/preview`],
      ['POST', `${SHARING}/invites/accept`],
    ] as const) {
      const res = await call(method, path);
      expect([path, res.statusCode, res.json().error.code]).toEqual([path, 401, 'UNAUTHENTICATED']);
    }
  });

  it('starts out not shared', async () => {
    const res = await call('GET', SHARING, ann);
    expect(res.json()).toEqual({ people: [], isOwner: true, maxPeople: 6 });
  });

  describe('joining', () => {
    it('combines both lists, once per product, and lets both change it', async () => {
      await put(ann, 1, 'Milk', 1);
      await put(ann, 2, 'Eggs', 5);
      await put(bob, 2, 'Eggs', 2);
      await put(bob, 3, 'Bread', 3);
      await patch(ann, 2, { completed: true });
      await patch(bob, 3, { completed: true });

      const res = await join(ann, bob);
      expect(res.json().sharing).toEqual({
        people: [{ id: ann.id, name: 'Ann', isYou: false }, { id: bob.id, name: 'Bob', isYou: true }],
        isOwner: false,
        maxPeople: 6,
      });
      expect(res.json().items).toHaveLength(3);
      // Bob still needed eggs, so they are not shown as bought.
      expect(res.json().items.find((i: { name: string }) => i.name === 'Eggs')).toMatchObject({ quantity: 5, completed: false });
      expect(res.json().items.find((i: { name: string }) => i.name === 'Bread')).toMatchObject({ quantity: 3, completed: true });

      await put(bob, 4, 'Tea');
      await patch(ann, 1, { quantity: 9 });
      await call('DELETE', `/api/v1/me/list/${ID(2)}`, bob);
      for (const who of [ann, bob]) expect(await names(who)).toEqual(['Bread', 'Milk', 'Tea']);
      const mine = (await call('GET', '/api/v1/me/list', bob)).json().items;
      expect(mine.find((i: { name: string }) => i.name === 'Milk').quantity).toBe(9);
      expect(await names(cat)).toEqual([]);
    });

    it('adds the list of a phone that signs in later to the shared one', async () => {
      await join(ann, bob);
      const item = { productId: ID(7), quantity: 1, completed: false, source: 'custom', name: 'Rice', merchantId: null };
      expect((await call('POST', '/api/v1/me/list/merge', bob, { items: [item] })).statusCode).toBe(200);
      expect(await names(ann)).toEqual(['Rice']);
    });

    it('lets somebody who joined invite others to the same list', async () => {
      await join(ann, bob);
      await join(bob, cat);
      for (const who of [ann, bob, cat]) expect(await people(who)).toEqual(['Ann', 'Bob', 'Cat']);
    });

    it('shows who invites without using the link up', async () => {
      const token = await invite(ann);
      for (let i = 0; i < 2; i++) {
        const res = await call('POST', `${SHARING}/invites/preview`, bob, { token });
        expect([res.statusCode, res.json()]).toEqual([200, { inviterName: 'Ann' }]);
      }
      expect((await accept(bob, token)).statusCode).toBe(200);
    });

    it('stores only a hash of the token', async () => {
      const token = await invite(ann);
      const [row] = await db.select().from(shoppingListInvites);
      expect(JSON.stringify(row)).not.toContain(token);
    });
  });

  describe('refusing', () => {
    const both = async (who: Person, token: unknown) => [
      outcome(await call('POST', `${SHARING}/invites/preview`, who, { token })),
      outcome(await call('POST', `${SHARING}/invites/accept`, who, { token })),
    ];

    it('unknown, malformed, used and expired links', async () => {
      const gone = [410, 'INVITE_INVALID'];
      for (const token of ['x'.repeat(43), 'short', '', 5]) expect(await both(bob, token)).toEqual([gone, gone]);

      const used = await invite(ann);
      await accept(bob, used);
      expect(await both(cat, used)).toEqual([gone, gone]);

      const old = await invite(ann);
      await db.update(shoppingListInvites).set({ expiresAt: new Date(Date.now() - 1000) });
      expect(await both(cat, old)).toEqual([gone, gone]);
      expect(await people(cat)).toEqual([]);
    });

    it('your own link', async () => {
      const own = [409, 'OWN_INVITE'];
      expect(await both(ann, await invite(ann))).toEqual([own, own]);
    });

    it('a link from somebody whose account is switched off', async () => {
      const token = await invite(ann);
      await db.update(users).set({ isActive: false }).where(eq(users.id, ann.id));
      expect(await both(bob, token)).toEqual([[410, 'INVITE_INVALID'], [410, 'INVITE_INVALID']]);
    });

    it('somebody who already shares a list, whichever side they are on', async () => {
      await join(ann, bob);
      const token = await invite(cat);
      const busy = [409, 'ALREADY_SHARING'];
      expect(await both(ann, token)).toEqual([busy, busy]);
      expect(await both(bob, token)).toEqual([busy, busy]);
    });

    it('a seventh person', async () => {
      const spare = await invite(ann);
      for (let i = 0; i < 5; i++) await join(ann, await register(`Guest${i}`));
      const full = [409, 'PEOPLE_FULL'];
      expect(await both(bob, spare)).toEqual([full, full]);
      expect(outcome(await call('POST', `${SHARING}/invites`, ann))).toEqual(full);
    });

    it('lists that are too long together, and changes nothing', async () => {
      await fill(ann, 150);
      await fill(bob, 51, 150);
      const token = await invite(ann);
      expect(outcome(await accept(bob, token))).toEqual([409, 'LIST_FULL']);
      expect((await names(ann)).length).toBe(150);
      expect((await names(bob)).length).toBe(51);
      // Exactly 200 fits, and the link still works.
      await call('DELETE', '/api/v1/me/list/p150', bob);
      expect((await accept(bob, token)).statusCode).toBe(200);
      expect((await names(ann)).length).toBe(200);
      expect(outcome(await put(bob, 1, 'Milk'))).toEqual([409, 'LIST_FULL']);
    });

    it('all but one of the people who use a link at the same moment', async () => {
      const token = await invite(ann);
      const results = await Promise.all([accept(bob, token), accept(cat, token)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 410]);
      expect(await people(ann)).toHaveLength(2);
    });

    it('but not the same person asking twice, as after a lost answer', async () => {
      const token = await invite(ann);
      const results = await Promise.all([accept(bob, token), accept(bob, token)]);
      expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
      expect(await people(ann)).toEqual(['Ann', 'Bob']);
    });
  });

  it('settles two people accepting each other at the same moment', async () => {
    await put(ann, 1, 'Milk');
    await put(bob, 2, 'Eggs');
    const [fromAnn, fromBob] = [await invite(ann), await invite(bob)];
    const results = await Promise.all([accept(bob, fromAnn), accept(ann, fromBob)]);
    expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
    for (const who of [ann, bob]) {
      expect(await names(who)).toEqual(['Eggs', 'Milk']);
      expect(await people(who)).toHaveLength(2);
    }
  });

  describe('leaving', () => {
    beforeEach(async () => {
      await put(ann, 1, 'Milk');
      await put(bob, 2, 'Eggs');
      await join(ann, bob);
      await join(ann, cat);
    });

    it('gives a copy that is no longer connected', async () => {
      expect((await call('DELETE', SHARING, bob)).statusCode).toBe(204);
      expect(await people(bob)).toEqual([]);
      expect(await people(ann)).toEqual(['Ann', 'Cat']);
      expect(await names(bob)).toEqual(['Eggs', 'Milk']);

      await put(bob, 3, 'Tea');
      await call('DELETE', `/api/v1/me/list/${ID(1)}`, bob);
      expect(await names(ann)).toEqual(['Eggs', 'Milk']);
      await put(ann, 4, 'Jam');
      expect(await names(bob)).toEqual(['Eggs', 'Tea']);
    });

    it('passes the list on when its owner leaves', async () => {
      await call('DELETE', SHARING, ann);
      expect(await people(ann)).toEqual([]);
      expect(await people(cat)).toEqual(['Bob', 'Cat']);
      expect((await call('GET', SHARING, bob)).json().isOwner).toBe(true);
      await put(cat, 3, 'Tea');
      expect(await names(bob)).toEqual(['Eggs', 'Milk', 'Tea']);
      expect(await names(ann)).toEqual(['Eggs', 'Milk']);
    });

    it('is harmless on a list that is not shared', async () => {
      for (let i = 0; i < 2; i++) expect((await call('DELETE', SHARING, bob)).statusCode).toBe(204);
      expect(await names(bob)).toEqual(['Eggs', 'Milk']);
    });

    it('can be followed by joining again without doubling anything', async () => {
      await call('DELETE', SHARING, bob);
      await join(ann, bob);
      expect(await names(bob)).toEqual(['Eggs', 'Milk']);
    });

    it('lets only the owner remove somebody, who keeps a copy', async () => {
      const remove = (who: Person, target: string) => call('DELETE', `${SHARING}/people/${target}`, who);
      const refused = [404, 'PERSON_NOT_FOUND'];
      expect(outcome(await remove(bob, cat.id))).toEqual(refused);
      expect(outcome(await remove(ann, ann.id))).toEqual(refused);
      expect(outcome(await remove(ann, 'nobody'))).toEqual(refused);
      expect((await remove(ann, bob.id)).statusCode).toBe(204);
      expect(await people(ann)).toEqual(['Ann', 'Cat']);
      expect(await names(bob)).toEqual(['Eggs', 'Milk']);
      await put(ann, 3, 'Secret');
      expect(await names(bob)).toEqual(['Eggs', 'Milk']);
    });

    it('never lets a change land on a list the person has just left', async () => {
      const [, ...added] = await Promise.all([
        call('DELETE', SHARING, bob),
        ...Array.from({ length: 8 }, (_, i) => put(bob, 10 + i, `Item ${i}`)),
      ]);
      expect(added.map((r) => r.statusCode)).toEqual(Array(8).fill(200));
      // Whatever got in before he left was copied; the rest is his alone.
      expect((await names(bob)).length).toBe(10);
      expect(await db.$count(shoppingListMembers)).toBe(1);
    });
  });

  describe('deleting an account', () => {
    const erase = (who: Person) => call('POST', '/api/v1/auth/me/delete', who, { password: PASSWORD });

    it('leaves the list to the others when the owner goes', async () => {
      await put(ann, 1, 'Milk');
      await join(ann, bob);
      await join(ann, cat);
      expect((await erase(ann)).statusCode).toBe(204);
      expect(await people(cat)).toEqual(['Bob', 'Cat']);
      for (const who of [bob, cat]) expect(await names(who)).toEqual(['Milk']);
      expect(await db.$count(shoppingListItems, eq(shoppingListItems.userId, ann.id))).toBe(0);
    });

    it('takes somebody who joined off the list and keeps the list', async () => {
      await join(ann, bob);
      await put(bob, 1, 'Milk');
      const pending = await invite(bob);
      expect((await erase(bob)).statusCode).toBe(204);
      expect(await people(ann)).toEqual([]);
      expect(await names(ann)).toEqual(['Milk']);
      expect(outcome(await accept(cat, pending))).toEqual([410, 'INVITE_INVALID']);
    });
  });
});
