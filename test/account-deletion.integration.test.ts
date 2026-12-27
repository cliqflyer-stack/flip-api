/**
 * Deleting a shopper's account against a real Postgres.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const google = vi.hoisted(() => ({ profile: null as null | { sub: string }, configured: true }));
vi.mock('../src/services/google-auth.js', () => {
  class GoogleNotConfiguredError extends Error {}
  return {
    GoogleNotConfiguredError,
    googleClientIds: () => ['test-client'],
    verifyGoogleIdToken: async () => {
      if (!google.configured) throw new GoogleNotConfiguredError();
      return google.profile;
    },
  };
});

const PASSWORD = 'correct-horse';
const PATH = '/api/v1/auth/me/delete';
const ID_TOKEN = 'x'.repeat(40);

describe.skipIf(!local)('account deletion (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const schema = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');
  const { signToken } = await import('../src/services/auth.js');
  const { merchants, users } = schema;
  /** Every table with rows that belong to a person. */
  const personal = {
    refreshTokens: schema.refreshTokens,
    passwordResetTokens: schema.passwordResetTokens,
    shoppingListItems: schema.shoppingListItems,
    shoppingListMembers: schema.shoppingListMembers,
    shoppingListInvites: schema.shoppingListInvites,
    aiSearchHistory: schema.aiSearchHistory,
    priceWatches: schema.priceWatches,
    watchWords: schema.watchWords,
    pushDevices: schema.pushDevices,
    priceAlerts: schema.priceAlerts,
  };

  let app: FastifyInstance;

  const post = (path: string, payload: object, token?: string) =>
    app.inject({ method: 'POST', url: path, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const register = async (email: string) =>
    (await post('/api/v1/auth/register', { email, password: PASSWORD, name: 'Shopper' })).json() as {
      token: string;
      refreshToken: string;
      user: { id: string; hasPassword: boolean };
    };
  const counts = async () =>
    Object.fromEntries(await Promise.all(Object.entries(personal).map(async ([name, table]) => [name, await db.$count(table)])));

  /** One row in each personal table. */
  const fill = async (userId: string) => {
    const soon = new Date(Date.now() + 60_000);
    const tag = `${userId}_x`;
    await db.insert(schema.passwordResetTokens).values({ id: `prt_${tag}`, userId, tokenHash: `h_${tag}`, expiresAt: soon });
    await db.insert(schema.shoppingListItems).values({ userId, productId: 'p1', merchantName: 'Shop', name: 'Milk', imageUrl: '' });
    await db.insert(users).values({ id: 'friend', email: 'friend@example.test', name: 'Friend' }).onConflictDoNothing();
    await db.insert(schema.shoppingListMembers).values({ userId, ownerId: 'friend' });
    await db.insert(schema.shoppingListInvites).values({ id: `i_${tag}`, inviterId: userId, tokenHash: `ih_${tag}`, expiresAt: soon });
    await db.insert(schema.aiSearchHistory).values({ userId, id: 's1', query: 'milk', queryKey: 'milk', searchedAt: new Date() });
    await db.insert(schema.priceWatches).values({
      id: `w_${tag}`, userId, merchantId: 'm1', matchKey: 'milk', productId: 'p1', name: 'Milk', imageUrl: '', baselineCents: 500,
    });
    await db.insert(schema.watchWords).values({ id: `ww_${tag}`, userId, word: 'Milk', wordKey: 'milk' });
    await db.insert(schema.pushDevices).values({ id: `d_${tag}`, userId, token: `t_${tag}`, platform: 'ios', familyId: 'fam' });
    await db.insert(schema.priceAlerts).values({
      id: `a_${tag}`, watchId: `w_${tag}`, deviceId: `d_${tag}`, priceCents: 400, productId: 'p1', flyerId: 'f1',
    });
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
    google.profile = null;
    google.configured = true;
    await db.execute(sql`truncate users, merchants restart identity cascade`);
    await db.insert(merchants).values({ id: 'm1', name: 'Shop', slug: 'shop' });
    app = await buildApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it('removes the account and everything saved with it, and leaves other people alone', async () => {
    const ann = await register('ann@example.test');
    const bob = await register('bob@example.test');
    await fill(ann.user.id);
    await fill(bob.user.id);
    expect(Object.values(await counts())).toEqual(Object.values(personal).map(() => 2));

    const res = await post(PATH, { password: PASSWORD }, ann.token);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    expect((await db.select().from(users)).map((u) => u.id).sort()).toEqual([bob.user.id, 'friend'].sort());
    expect(Object.values(await counts())).toEqual(Object.values(personal).map(() => 1));
  });

  it('knows every table that refers to a user', async () => {
    const { rows } = await db.execute(sql`
      select distinct conrelid::regclass::text as name, confdeltype as rule from pg_constraint
      where contype = 'f' and confrelid in ('users'::regclass, 'price_watches'::regclass, 'push_devices'::regclass)`);
    expect(rows).toHaveLength(Object.keys(personal).length);
    // 'c' is ON DELETE CASCADE.
    expect(new Set(rows.map((r) => (r as { rule: string }).rule))).toEqual(new Set(['c']));
  });

  it('ends every session at once and frees the email address', async () => {
    const ann = await register('ann@example.test');
    await post(PATH, { password: PASSWORD }, ann.token);
    expect((await post('/api/v1/auth/refresh', { refreshToken: ann.refreshToken })).statusCode).toBe(401);
    expect((await post(PATH, { password: PASSWORD }, ann.token)).statusCode).toBe(401);
    expect((await post('/api/v1/auth/login', { email: 'ann@example.test', password: PASSWORD })).statusCode).toBe(401);
    expect((await register('ann@example.test')).user.id).not.toBe(ann.user.id);
  });

  it('keeps the account and the session when the password is wrong', async () => {
    const ann = await register('ann@example.test');
    const res = await post(PATH, { password: 'wrong-password' }, ann.token);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('WRONG_PASSWORD');
    expect(await db.select().from(users)).toHaveLength(1);
    expect((await post('/api/v1/auth/refresh', { refreshToken: ann.refreshToken })).statusCode).toBe(200);
  });

  describe('with Google', () => {
    const googleOnly = async () => {
      await db.insert(users).values({ id: 'usr_g', email: 'g@example.test', passwordHash: null, name: 'G', googleSub: 'sub-1' });
      return signToken({ id: 'usr_g', email: 'g@example.test', role: 'user' });
    };

    it('accepts the Google account it is linked to', async () => {
      const token = await googleOnly();
      google.profile = { sub: 'sub-1' };
      expect((await post(PATH, { googleIdToken: ID_TOKEN }, token)).statusCode).toBe(204);
      expect(await db.select().from(users)).toHaveLength(0);
    });

    it('refuses another Google account, an invalid token and any password', async () => {
      const token = await googleOnly();
      google.profile = { sub: 'sub-2' };
      const other = await post(PATH, { googleIdToken: ID_TOKEN }, token);
      expect(other.statusCode).toBe(403);
      expect(other.json().error.code).toBe('WRONG_GOOGLE_ACCOUNT');
      google.profile = null;
      expect((await post(PATH, { googleIdToken: ID_TOKEN }, token)).statusCode).toBe(403);
      expect((await post(PATH, { password: PASSWORD }, token)).statusCode).toBe(403);
      expect(await db.select().from(users)).toHaveLength(1);
    });

    it('refuses any Google account when none is linked', async () => {
      const ann = await register('ann@example.test');
      google.profile = { sub: 'sub-1' };
      expect((await post(PATH, { googleIdToken: ID_TOKEN }, ann.token)).statusCode).toBe(403);
    });

    it('answers 503 when Google sign-in is not set up', async () => {
      const token = await googleOnly();
      google.configured = false;
      expect((await post(PATH, { googleIdToken: ID_TOKEN }, token)).statusCode).toBe(503);
    });

    it('tells the app whether there is a password to ask for', async () => {
      const token = await googleOnly();
      const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });
      expect(me.json().user.hasPassword).toBe(false);
      expect((await register('ann@example.test')).user.hasPassword).toBe(true);
    });
  });

  it('refuses administrators, also with the right password', async () => {
    const admin = await register('admin@example.test');
    await db.update(users).set({ role: 'admin' }).where(eq(users.id, admin.user.id));
    const res = await post(PATH, { password: PASSWORD }, admin.token);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ADMIN_ACCOUNT');
    expect(await db.select().from(users)).toHaveLength(1);
  });

  it('needs a session and exactly one proof', async () => {
    expect((await post(PATH, { password: PASSWORD })).statusCode).toBe(401);
    const { token } = await register('ann@example.test');
    for (const body of [{}, { password: '' }, { password: PASSWORD, googleIdToken: ID_TOKEN }, { password: PASSWORD, userId: 'x' }]) {
      expect((await post(PATH, body, token)).statusCode).toBe(400);
    }
    expect(await db.select().from(users)).toHaveLength(1);
  });

  it('limits guesses', async () => {
    const { token } = await register('ann@example.test');
    const seen: number[] = [];
    for (let i = 0; i < 11; i++) seen.push((await post(PATH, { password: 'wrong-password' }, token)).statusCode);
    expect(seen.slice(0, 10)).toEqual(Array(10).fill(403));
    expect(seen[10]).toBe(429);
  });
});
