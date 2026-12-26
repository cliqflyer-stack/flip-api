/**
 * Sessions, password reset, Google sign-in and locations against a real Postgres.
 * Needs a throwaway local database with the schema pushed:
 *   TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

const google = vi.hoisted(() => ({ profile: null as null | Record<string, unknown> }));
vi.mock('../src/services/google-auth.js', () => ({
  GoogleNotConfiguredError: class extends Error {},
  googleClientIds: () => ['test-client'],
  verifyGoogleIdToken: async () => google.profile,
}));

type Town = { city: string; province: string };
const places = vi.hoisted(() => ({
  point: null as null | { latitude: number; longitude: number; town: Town | null },
  town: null as null | Town,
}));
vi.mock('../src/services/places.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/places.js')>()),
  geocodePostalCode: async () => places.point,
  townAt: async () => places.town,
}));

const SECRET = 'test-only-signing-secret';
const PASSWORD = 'correct-horse';

describe.skipIf(!local)('auth sessions, reset and locations (Postgres)', async () => {
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const schema = await import('../src/db/schema.js');
  const { buildApp } = await import('../src/app.js');
  const { setMailer } = await import('../src/services/mailer.js');
  const { users, refreshTokens, passwordResetTokens, merchants, storeLocations } = schema;

  let app: FastifyInstance;
  const sent: { to: string; link: string }[] = [];

  const post = (path: string, payload: unknown) => app.inject({ method: 'POST', url: path, payload: payload as object });
  const register = (email = 'ann@example.test') =>
    post('/api/v1/auth/register', { email, password: PASSWORD, name: 'Ann Shopper' });
  const tokenFromLink = (link: string) => new URL(link).searchParams.get('token')!;

  beforeAll(() => {
    process.env.JWT_SECRET = SECRET;
    delete process.env.TRUST_PROXY;
    delete process.env.S3_BUCKET;
  });
  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = SECRET;
    sent.length = 0;
    google.profile = null;
    places.point = null;
    places.town = null;
    setMailer({ sendPasswordReset: async (m) => void sent.push({ to: m.to, link: m.link }) });
    await db.execute(sql`truncate users, merchants, store_locations restart identity cascade`);
    await db.insert(merchants).values({ id: 'm1', name: 'Shop', slug: 'shop' });
    await db.insert(storeLocations).values([
      { id: 's1', merchantId: 'm1', name: 'A', address: '1 A St', city: 'Markham', province: 'ON', latitude: 43.8561, longitude: -79.337 },
      { id: 's2', merchantId: 'm1', name: 'B', address: '2 B St', city: 'markham', province: 'ON', latitude: 43.87, longitude: -79.3 },
      { id: 's3', merchantId: 'm1', name: 'C', address: '3 C St', city: 'Brantford', province: 'ON', latitude: 43.1394, longitude: -80.2644 },
    ]);
    app = await buildApp();
  });
  afterEach(async () => {
    setMailer(undefined);
    await app.close();
  });

  describe('register and login', () => {
    it('registers, returns a short-lived access token and a refresh token, never the hash', async () => {
      const res = await register();
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.refreshToken).toBeTruthy();
      expect(body.expiresIn).toBe(900);
      expect(body.user).toMatchObject({ email: 'ann@example.test', name: 'Ann Shopper', preferredCityId: null });
      expect(JSON.stringify(body)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$/);
      const claims = jwt.verify(body.token, SECRET) as jwt.JwtPayload;
      expect(claims.typ).toBe('access');
      expect(claims.exp! - claims.iat!).toBe(900);
    });

    it.each([
      ['a short password', { email: 'a@example.test', password: 'short', name: 'Ann' }],
      ['a password over 72 characters', { email: 'a@example.test', password: 'x'.repeat(73), name: 'Ann' }],
      ['a bad email', { email: 'nope', password: PASSWORD, name: 'Ann' }],
      ['a one-letter name', { email: 'a@example.test', password: PASSWORD, name: 'A' }],
      ['an unknown field', { email: 'a@example.test', password: PASSWORD, name: 'Ann', role: 'admin' }],
    ])('rejects %s with 400', async (_label, payload) => {
      expect((await post('/api/v1/auth/register', payload)).statusCode).toBe(400);
      expect(await db.select().from(users)).toHaveLength(0);
    });

    it('rejects a duplicate email with 409, ignoring case', async () => {
      await register('ann@example.test');
      const again = await register('ANN@Example.test');
      expect(again.statusCode).toBe(409);
    });

    it('logs in with the right password and refuses the wrong one with the same message as an unknown email', async () => {
      await register();
      const ok = await post('/api/v1/auth/login', { email: 'ann@example.test', password: PASSWORD });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().refreshToken).toBeTruthy();

      const wrong = await post('/api/v1/auth/login', { email: 'ann@example.test', password: 'wrong-password' });
      const unknown = await post('/api/v1/auth/login', { email: 'who@example.test', password: PASSWORD });
      expect(wrong.statusCode).toBe(401);
      expect(unknown.statusCode).toBe(401);
      expect(wrong.json()).toEqual(unknown.json());
    });

    it('refuses password login for a Google-only account with the generic message', async () => {
      await db.insert(users).values({ id: 'usr_g', email: 'g@example.test', passwordHash: null, name: 'G', googleSub: 'sub-1' });
      const res = await post('/api/v1/auth/login', { email: 'g@example.test', password: PASSWORD });
      expect(res.statusCode).toBe(401);
      expect(res.json().error).toBe('Invalid email address or password.');
    });

    it('keeps the long-lived token and no refresh token for the admin portal', async () => {
      await register('admin@example.test');
      await db.update(users).set({ role: 'admin' }).where(eq(users.email, 'admin@example.test'));
      const res = await post('/api/v1/auth/login', { email: 'admin@example.test', password: PASSWORD, adminOnly: true });
      expect(res.statusCode).toBe(200);
      expect(res.json().refreshToken).toBeUndefined();
      const claims = jwt.verify(res.json().token, SECRET) as jwt.JwtPayload;
      expect(claims.exp! - claims.iat!).toBe(30 * 24 * 60 * 60);
    });

    it('serves /auth/me with the access token', async () => {
      const { token } = (await register()).json();
      const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: { authorization: `Bearer ${token}` } });
      expect(me.statusCode).toBe(200);
      expect(me.json().user.email).toBe('ann@example.test');
    });
  });

  describe('refresh and logout', () => {
    it('rotates the refresh token: the old one stops working, the new one works', async () => {
      const first = (await register()).json();
      const rotated = await post('/api/v1/auth/refresh', { refreshToken: first.refreshToken });
      expect(rotated.statusCode).toBe(200);
      const second = rotated.json();
      expect(second.refreshToken).not.toBe(first.refreshToken);
      expect(second.user.email).toBe('ann@example.test');

      expect((await post('/api/v1/auth/refresh', { refreshToken: second.refreshToken })).statusCode).toBe(200);
    });

    it('treats reuse of a rotated token as theft and revokes the whole family', async () => {
      const first = (await register()).json();
      const second = (await post('/api/v1/auth/refresh', { refreshToken: first.refreshToken })).json();

      const replay = await post('/api/v1/auth/refresh', { refreshToken: first.refreshToken });
      expect(replay.statusCode).toBe(401);
      expect(replay.json().error.code).toBe('SESSION_EXPIRED');

      // The legitimate holder of the newer token is signed out too.
      expect((await post('/api/v1/auth/refresh', { refreshToken: second.refreshToken })).statusCode).toBe(401);
    });

    it('lets only one of two concurrent refreshes with the same token succeed', async () => {
      const { refreshToken } = (await register()).json();
      const results = await Promise.all([
        post('/api/v1/auth/refresh', { refreshToken }),
        post('/api/v1/auth/refresh', { refreshToken }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    });

    it('rejects expired, unknown and malformed refresh tokens', async () => {
      const { refreshToken } = (await register()).json();
      await db.update(refreshTokens).set({ expiresAt: new Date(Date.now() - 1000) });
      expect((await post('/api/v1/auth/refresh', { refreshToken })).statusCode).toBe(401);
      expect((await post('/api/v1/auth/refresh', { refreshToken: 'x'.repeat(43) })).statusCode).toBe(401);
      expect((await post('/api/v1/auth/refresh', { refreshToken: 'short' })).statusCode).toBe(400);
    });

    it('stores only a hash of the refresh token', async () => {
      const { refreshToken } = (await register()).json();
      const rows = await db.select().from(refreshTokens);
      expect(rows).toHaveLength(1);
      expect(rows[0].tokenHash).not.toBe(refreshToken);
      expect(rows[0].tokenHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('revokes the session on logout and always answers 204', async () => {
      const { refreshToken } = (await register()).json();
      expect((await post('/api/v1/auth/logout', { refreshToken })).statusCode).toBe(204);
      expect((await post('/api/v1/auth/refresh', { refreshToken })).statusCode).toBe(401);
      expect((await post('/api/v1/auth/logout', { refreshToken: 'unknown'.repeat(5) })).statusCode).toBe(204);
      expect((await post('/api/v1/auth/logout', {})).statusCode).toBe(204);
    });

    it('refuses to refresh for a deactivated account', async () => {
      const { refreshToken } = (await register()).json();
      await db.update(users).set({ isActive: false });
      expect((await post('/api/v1/auth/refresh', { refreshToken })).statusCode).toBe(401);
    });
  });

  describe('forgot and reset password', () => {
    const forgot = (email: string) => post('/api/v1/auth/forgot-password', { email });
    const flush = () => new Promise((r) => setTimeout(r, 20));

    it('answers identically for known and unknown addresses, and only mails the known one', async () => {
      await register();
      const known = await forgot('ann@example.test');
      const unknown = await forgot('nobody@example.test');
      await flush();
      expect(known.statusCode).toBe(202);
      expect(unknown.statusCode).toBe(202);
      expect(known.json()).toEqual(unknown.json());
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('ann@example.test');
      expect(sent[0].link).toMatch(/\/reset-password\?token=/);
    });

    it('does not mail a deactivated account', async () => {
      await register();
      await db.update(users).set({ isActive: false });
      expect((await forgot('ann@example.test')).statusCode).toBe(202);
      await flush();
      expect(sent).toHaveLength(0);
    });

    it('stores only a hash of the reset token', async () => {
      await register();
      await forgot('ann@example.test');
      await flush();
      const token = tokenFromLink(sent[0].link);
      const [row] = await db.select().from(passwordResetTokens);
      expect(row.tokenHash).not.toBe(token);
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    });

    it('limits a user to three links an hour and keeps only the newest link valid', async () => {
      await register();
      for (let i = 0; i < 4; i++) await forgot('ann@example.test');
      await flush();
      expect(sent).toHaveLength(3);

      const old = await post('/api/v1/auth/reset-password', { token: tokenFromLink(sent[0].link), password: 'brand-new-pass' });
      expect(old.statusCode).toBe(400);
      const latest = await post('/api/v1/auth/reset-password', { token: tokenFromLink(sent[2].link), password: 'brand-new-pass' });
      expect(latest.statusCode).toBe(200);
    });

    it('resets the password once, signs out every session and allows login with the new password', async () => {
      const session = (await register()).json();
      await forgot('ann@example.test');
      await flush();
      const token = tokenFromLink(sent[0].link);

      const ok = await post('/api/v1/auth/reset-password', { token, password: 'brand-new-pass' });
      expect(ok.statusCode).toBe(200);

      const reuse = await post('/api/v1/auth/reset-password', { token, password: 'another-pass-1' });
      expect(reuse.statusCode).toBe(400);
      expect(reuse.json().error.code).toBe('RESET_TOKEN_INVALID');

      expect((await post('/api/v1/auth/refresh', { refreshToken: session.refreshToken })).statusCode).toBe(401);
      expect((await post('/api/v1/auth/login', { email: 'ann@example.test', password: PASSWORD })).statusCode).toBe(401);
      expect((await post('/api/v1/auth/login', { email: 'ann@example.test', password: 'brand-new-pass' })).statusCode).toBe(200);
    });

    it('lets only one of two concurrent resets with the same token succeed', async () => {
      await register();
      await forgot('ann@example.test');
      await flush();
      const token = tokenFromLink(sent[0].link);
      const results = await Promise.all([
        post('/api/v1/auth/reset-password', { token, password: 'brand-new-pass' }),
        post('/api/v1/auth/reset-password', { token, password: 'brand-new-pass' }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    });

    it('rejects an expired token, an unknown token and a weak password', async () => {
      await register();
      await forgot('ann@example.test');
      await flush();
      const token = tokenFromLink(sent[0].link);

      expect((await post('/api/v1/auth/reset-password', { token, password: 'short' })).statusCode).toBe(400);
      // A weak password must not burn the token.
      await db.update(passwordResetTokens).set({ expiresAt: new Date(Date.now() - 1000) });
      expect((await post('/api/v1/auth/reset-password', { token, password: 'brand-new-pass' })).statusCode).toBe(400);
      expect((await post('/api/v1/auth/reset-password', { token: 'u'.repeat(43), password: 'brand-new-pass' })).statusCode).toBe(400);
    });

    it('lets a Google-only account set a password through reset', async () => {
      await db.insert(users).values({ id: 'usr_g', email: 'g@example.test', passwordHash: null, name: 'G', googleSub: 'sub-1' });
      await forgot('g@example.test');
      await flush();
      const ok = await post('/api/v1/auth/reset-password', { token: tokenFromLink(sent[0].link), password: 'brand-new-pass' });
      expect(ok.statusCode).toBe(200);
      expect((await post('/api/v1/auth/login', { email: 'g@example.test', password: 'brand-new-pass' })).statusCode).toBe(200);
    });

    it('sends nothing, and still answers 202, when PUBLIC_BASE_URL is missing in production', async () => {
      await register();
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv('PUBLIC_BASE_URL', '');
      try {
        expect((await forgot('ann@example.test')).statusCode).toBe(202);
        await flush();
      } finally {
        vi.unstubAllEnvs();
      }
      expect(sent).toHaveLength(0);
    });

    it('does not fail the request when the email cannot be sent', async () => {
      await register();
      setMailer({ sendPasswordReset: async () => Promise.reject(new Error('SES down')) });
      expect((await forgot('ann@example.test')).statusCode).toBe(202);
    });

    it('validates the email on forgot-password', async () => {
      expect((await forgot('not-an-email')).statusCode).toBe(400);
    });

    it('serves a no-store bounce page that hands the token to the app and escapes it', async () => {
      const token = 'a'.repeat(43);
      const res = await app.inject({ method: 'GET', url: `/reset-password?token=${token}` });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.body).toContain(`swippe://reset-password?token=${token}`);

      const evil = await app.inject({ method: 'GET', url: `/reset-password?token=${encodeURIComponent(`${'a'.repeat(30)}"><script>x</script>`)}` });
      expect(evil.body).not.toContain('<script>x</script>');
      expect((await app.inject({ method: 'GET', url: '/reset-password' })).statusCode).toBe(400);
    });
  });

  describe('google sign-in', () => {
    const profile = { sub: 'g-sub-1', email: 'gina@example.test', name: 'Gina', picture: 'https://example.test/p.png' };
    const signIn = () => post('/api/v1/auth/google', { idToken: 'x'.repeat(40) });

    it('creates a passwordless account for a new Google user', async () => {
      google.profile = profile;
      const res = await signIn();
      expect(res.statusCode).toBe(200);
      expect(res.json().user).toMatchObject({ email: 'gina@example.test', name: 'Gina' });
      expect(res.json().refreshToken).toBeTruthy();
      const [row] = await db.select().from(users).where(eq(users.email, 'gina@example.test'));
      expect(row.passwordHash).toBeNull();
      expect(row.googleSub).toBe('g-sub-1');
      expect(row.emailVerifiedAt).not.toBeNull();
    });

    it('signs the same Google user in again without creating a second account', async () => {
      google.profile = profile;
      await signIn();
      await signIn();
      expect(await db.select().from(users)).toHaveLength(1);
    });

    it('links Google to an existing account with the same verified email', async () => {
      await register('gina@example.test');
      google.profile = profile;
      const res = await signIn();
      expect(res.statusCode).toBe(200);
      const rows = await db.select().from(users);
      expect(rows).toHaveLength(1);
      expect(rows[0].googleSub).toBe('g-sub-1');
      expect(rows[0].passwordHash).not.toBeNull();
    });

    it('refuses an email already linked to a different Google account', async () => {
      await db.insert(users).values({ id: 'usr_x', email: 'gina@example.test', passwordHash: null, name: 'G', googleSub: 'other-sub' });
      google.profile = profile;
      const res = await signIn();
      expect(res.statusCode).toBe(409);
    });

    it('rejects an invalid token and a deactivated account', async () => {
      google.profile = null;
      const bad = await signIn();
      expect(bad.statusCode).toBe(401);
      expect(bad.json().error.code).toBe('GOOGLE_TOKEN_INVALID');

      google.profile = profile;
      await signIn();
      await db.update(users).set({ isActive: false });
      expect((await signIn()).statusCode).toBe(403);
    });

    it('validates the body', async () => {
      expect((await post('/api/v1/auth/google', {})).statusCode).toBe(400);
    });
  });

  describe('locations', () => {
    it('lists cities with store counts, merging spelling variants', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/v1/locations/cities' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toContain('max-age=300');
      expect(res.json().cities).toEqual([
        { id: 'markham-on', name: 'Markham, ON', storeCount: 2 },
        { id: 'brantford-on', name: 'Brantford, ON', storeCount: 1 },
      ]);
    });

    it('resolves coordinates to the nearest city and returns only the city', async () => {
      const res = await post('/api/v1/locations/resolve', { latitude: 43.86, longitude: -79.33 });
      expect(res.statusCode).toBe(200);
      expect(res.json().city.id).toBe('markham-on');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(JSON.stringify(res.json())).not.toContain('43.86');
    });

    it('returns 422 outside the service area', async () => {
      const res = await post('/api/v1/locations/resolve', { latitude: 49.28, longitude: -123.12 });
      expect(res.statusCode).toBe(422);
      expect(res.json().error.code).toBe('OUTSIDE_SERVICE_AREA');
    });

    it('resolves a postal code through the geocoder, normalising it', async () => {
      places.point = { latitude: 43.14, longitude: -80.26, town: { city: 'Brantford', province: 'ON' } };
      const res = await post('/api/v1/locations/resolve', { postalCode: ' n3t5k1 ' });
      expect(res.statusCode).toBe(200);
      expect(res.json().city.id).toBe('brantford-on');
    });

    it('handles unknown postal codes and bad input', async () => {
      places.point = null;
      expect((await post('/api/v1/locations/resolve', { postalCode: 'L3R 0G5' })).json().error.code).toBe('POSTAL_CODE_NOT_FOUND');
      expect((await post('/api/v1/locations/resolve', { postalCode: 'D1D 1D1' })).json().error.code).toBe('INVALID_POSTAL_CODE');
      for (const body of [{}, { latitude: 91, longitude: 0 }, { latitude: 1 }, { latitude: 1, longitude: 1, postalCode: 'L3R 0G5' }]) {
        expect((await post('/api/v1/locations/resolve', body)).statusCode).toBe(400);
      }
    });

    it('saves the preferred city for a signed-in user and returns it from /me', async () => {
      const { token } = (await register()).json();
      const auth = { authorization: `Bearer ${token}` };
      const ok = await app.inject({ method: 'PATCH', url: '/api/v1/auth/me/location', headers: auth, payload: { cityId: 'markham-on' } });
      expect(ok.statusCode).toBe(200);
      expect(ok.json().user.preferredCityId).toBe('markham-on');
      const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: auth });
      expect(me.json().user.preferredCityId).toBe('markham-on');

      const unknown = await app.inject({ method: 'PATCH', url: '/api/v1/auth/me/location', headers: auth, payload: { cityId: 'atlantis-xx' } });
      expect(unknown.statusCode).toBe(422);
      const anon = await app.inject({ method: 'PATCH', url: '/api/v1/auth/me/location', payload: { cityId: 'markham-on' } });
      expect(anon.statusCode).toBe(401);
    });
  });

  describe('rate limits', () => {
    it.each([
      ['forgot-password', 5, '/api/v1/auth/forgot-password', { email: 'x@example.test' }],
      ['reset-password', 10, '/api/v1/auth/reset-password', { token: 'a'.repeat(43), password: 'brand-new-pass' }],
      ['refresh', 30, '/api/v1/auth/refresh', { refreshToken: 'a'.repeat(43) }],
      ['google', 10, '/api/v1/auth/google', { idToken: 'x'.repeat(40) }],
      ['location resolve', 60, '/api/v1/locations/resolve', { latitude: 43.86, longitude: -79.33 }],
    ])('limits %s to %i requests per window', async (_name, max, path, payload) => {
      const seen: number[] = [];
      for (let i = 0; i < max + 1; i++) seen.push((await post(path, payload)).statusCode);
      expect(seen.slice(0, max)).not.toContain(429);
      expect(seen[max]).toBe(429);
    });
  });
});
