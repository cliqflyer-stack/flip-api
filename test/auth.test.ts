import fs from 'fs';
import os from 'os';
import path from 'path';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory stand-in for the database: records whether any write was attempted.
const state = vi.hoisted(() => ({
  user: undefined as Record<string, unknown> | undefined,
  writes: 0,
}));

vi.mock('../src/db/index.js', () => {
  const write = () => {
    state.writes++;
    const chain = {
      set: () => chain,
      values: () => chain,
      where: () => chain,
      returning: async () => [{ id: 'row_1', role: 'user', email: 'a@example.test' }],
      then: (resolve: (value: unknown) => void) => resolve(undefined),
    };
    return chain;
  };
  const lock = { from: () => lock, where: () => lock, for: async () => [] };
  return {
    db: {
      transaction: async (run: (tx: unknown) => unknown) => run({ select: () => lock, insert: write, delete: write }),
      insert: write,
      update: write,
      delete: write,
      query: {
        users: { findFirst: async () => state.user },
        flyers: { findFirst: async () => ({ id: 'flyer_1', flyerImageUrl: '/uploads/a.png' }) },
        hotspots: { findMany: async () => [] },
        products: { findMany: async () => [] },
      },
    },
  };
});
vi.mock('../src/services/image-crop.js', () => ({
  cropFlyerArea: async () => ({ url: '/uploads/c.jpg', filename: 'c.jpg', pixelWidth: 1, pixelHeight: 1 }),
}));
vi.mock('../src/services/extraction/jobs.js', () => ({
  enqueueJob: async () => ({ job: { id: 'ex_1' }, created: true }),
  getJob: async () => ({ id: 'ex_1' }),
  getLatestJob: async () => undefined,
}));
vi.mock('../src/services/extraction/apply.js', () => ({ applyExtraction: async () => ({ applied: 1, skipped: 0 }) }));

import { buildApp } from '../src/app.js';
import { signToken } from '../src/services/auth.js';

const SECRET = 'test-only-signing-secret';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-auth-'));
const admin = { id: 'usr_admin', email: 'admin@example.test', role: 'admin', isActive: true };
const shopper = { id: 'usr_shopper', email: 'user@example.test', role: 'user', isActive: true };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const tokenFor = (user: typeof admin) => signToken({ id: user.id, email: user.email, role: user.role });

const boundary = 'flip-test-boundary';
const multipartFile = {
  headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  // A real 1x1 PNG: the upload route checks the bytes, not the file name.
  payload: Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n`),
    Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]),
};

const flyer = { merchantId: 'm1', title: 'Weekly', flyerImageUrl: '/uploads/a.png' };
const product = { name: 'Apples', regularPrice: 3, offerPrice: 2, imageUrl: '/uploads/a.png' };
const location = { merchantId: 'm1', name: 'Main', address: '1 Main St', city: 'Town' };

// Every protected route, with a request that succeeds for an admin.
const protectedRoutes: [method: 'POST' | 'PUT' | 'DELETE', route: string, status: number, body?: object][] = [
  ['POST', '/api/v1/categories', 201, { name: 'Groceries' }],
  ['PUT', '/api/v1/categories/:id', 200, { name: 'Groceries' }],
  ['DELETE', '/api/v1/categories/:id', 200],
  ['POST', '/api/v1/merchants', 201, { name: 'Shop' }],
  ['PUT', '/api/v1/merchants/:id', 200, { name: 'Shop' }],
  ['DELETE', '/api/v1/merchants/:id', 200],
  ['POST', '/api/v1/store-locations', 201, location],
  ['PUT', '/api/v1/store-locations/:id', 200, { name: 'Main' }],
  ['DELETE', '/api/v1/store-locations/:id', 200],
  ['POST', '/api/v1/flyers', 201, flyer],
  ['PUT', '/api/v1/flyers/:id', 200, { title: 'Weekly' }],
  ['DELETE', '/api/v1/flyers/:id', 200],
  ['POST', '/api/v1/flyers/:id/hotspots/batch', 200, { hotspots: [] }],
  ['POST', '/api/v1/flyers/:id/extractions', 202, {}],
  ['POST', '/api/v1/flyer-extractions/:id/apply', 200, {
    items: [{ itemId: 'i1', name: 'Apples', offerPrice: 2, box: { x: 0, y: 0, width: 0.5, height: 0.5 } }],
  }],
  ['POST', '/api/v1/products', 201, product],
  ['PUT', '/api/v1/products/:id', 200, { name: 'Apples' }],
  ['DELETE', '/api/v1/products/:id', 200],
  ['POST', '/api/v1/deals', 201, { title: 'Deal', priceText: '$1', imageUrl: '/uploads/a.png' }],
  ['POST', '/api/v1/upload', 201],
  ['POST', '/api/v1/upload/crop', 200, { imageUrl: '/uploads/a.png', x: 0, y: 0, width: 1, height: 1 }],
];
// Unauthenticated by design: they check a credential, token or public lookup inside the handler.
const publicWrites = [
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/google',
  '/api/v1/auth/refresh',
  '/api/v1/auth/logout',
  '/api/v1/auth/forgot-password',
  '/api/v1/auth/reset-password',
  '/api/v1/locations/resolve',
  // Read-only search; it only uses POST so the sentence stays out of URLs and logs.
  '/api/v1/ai/search',
  '/api/v1/search',
  '/api/v1/search/offers',
  // Read-only product lookup for a shopping list kept on the phone.
  '/api/v1/list/preview',
  // Read-only price lookups for a watch list kept on the phone.
  '/api/v1/watchlist/start',
  '/api/v1/watchlist/preview',
  // Read-only: the current deals for watched words.
  '/api/v1/watch-words/deals',
];
// Writes any signed-in user may make on their own account; covered in account-email.test.ts,
// lists.integration.test.ts, list-sharing.integration.test.ts, guest-watchlist.integration.test.ts,
// watch-words.integration.test.ts and search-history.integration.test.ts.
const selfServiceWrites = [
  'POST /api/v1/auth/me/delete',
  'PATCH /api/v1/auth/me/email',
  'PATCH /api/v1/auth/me/location',
  'PUT /api/v1/me/list/:productId',
  'PUT /api/v1/me/list/custom/:itemId',
  'PATCH /api/v1/me/list/:productId',
  'DELETE /api/v1/me/list/:productId',
  'POST /api/v1/me/list/merge',
  'DELETE /api/v1/me/list-sharing',
  'DELETE /api/v1/me/list-sharing/people/:userId',
  'POST /api/v1/me/list-sharing/invites',
  'POST /api/v1/me/list-sharing/invites/preview',
  'POST /api/v1/me/list-sharing/invites/accept',
  'POST /api/v1/me/watchlist',
  'POST /api/v1/me/watchlist/merge',
  'PATCH /api/v1/me/watchlist/:id',
  'DELETE /api/v1/me/watchlist/:id',
  'POST /api/v1/me/watch-words',
  'POST /api/v1/me/watch-words/merge',
  'PATCH /api/v1/me/watch-words/:id',
  'DELETE /api/v1/me/watch-words/:id',
  'PUT /api/v1/me/push-device',
  'DELETE /api/v1/me/push-device',
  'POST /api/v1/me/search-history',
  'DELETE /api/v1/me/search-history',
  'DELETE /api/v1/me/search-history/:id',
];

function request(
  method: 'POST' | 'PUT' | 'DELETE',
  route: string,
  body: object | undefined,
  headers: Record<string, string> = {},
): InjectOptions {
  const url = route.replace(':id', 'row_1');
  if (route === '/api/v1/upload') {
    return { method, url, payload: multipartFile.payload, headers: { ...multipartFile.headers, ...headers } };
  }
  return { method, url, payload: body, headers };
}

beforeAll(() => {
  delete process.env.S3_BUCKET;
  delete process.env.TRUST_PROXY;
  process.env.UPLOAD_DIR = dir;
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  process.env.JWT_SECRET = SECRET;
  state.user = undefined;
  state.writes = 0;
});

describe('startup', () => {
  it.each([undefined, '', '   '])('fails when JWT_SECRET is %j', async (value) => {
    if (value === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = value;
    await expect(buildApp()).rejects.toThrow('JWT_SECRET');
  });
});

describe('admin-only routes', () => {
  let app: FastifyInstance;
  const registered: string[] = [];

  beforeAll(async () => {
    process.env.JWT_SECRET = SECRET;
    app = await buildApp({
      onRoute: (route) => {
        for (const method of [route.method].flat()) {
          if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) registered.push(`${method} ${route.url}`);
        }
      },
    });
    await app.ready();
  });
  afterAll(() => app.close());

  it('covers every write route the app registers', () => {
    const expected = [
      ...protectedRoutes.map(([method, route]) => `${method} ${route}`),
      ...publicWrites.map((route) => `POST ${route}`),
      ...selfServiceWrites,
    ];
    expect([...registered].sort()).toEqual(expected.sort());
  });

  describe.each(protectedRoutes)('%s %s', (method, route, status, body) => {
    it('rejects an unauthenticated request with 401', async () => {
      state.user = admin;
      const res = await app.inject(request(method, route, body));
      expect(res.statusCode).toBe(401);
      expect(state.writes).toBe(0);
    });

    it('rejects a non-admin with 403', async () => {
      state.user = shopper;
      const res = await app.inject(request(method, route, body, bearer(tokenFor(shopper))));
      expect(res.statusCode).toBe(403);
      expect(state.writes).toBe(0);
    });

    it('allows an admin', async () => {
      state.user = admin;
      const res = await app.inject(request(method, route, body, bearer(tokenFor(admin))));
      expect(res.statusCode).toBe(status);
    });
  });

  const attempt = (token: string) =>
    app.inject(request('POST', '/api/v1/categories', { name: 'X' }, bearer(token)));

  it('rejects tokens signed with another secret, unsigned, expired or with another algorithm', async () => {
    state.user = admin;
    const claims = { id: admin.id, email: admin.email, role: 'admin' };
    const tokens = [
      'not-a-token',
      jwt.sign(claims, 'some-other-secret'),
      jwt.sign(claims, '', { algorithm: 'none' }),
      jwt.sign(claims, SECRET, { expiresIn: -10 }),
      jwt.sign(claims, SECRET, { algorithm: 'HS512' }),
    ];
    for (const token of tokens) expect((await attempt(token)).statusCode).toBe(401);
    expect(state.writes).toBe(0);
  });

  it('trusts the database over the token for role and active state', async () => {
    const token = tokenFor(admin);
    state.user = { ...admin, role: 'user' };
    expect((await attempt(token)).statusCode).toBe(403);
    state.user = { ...admin, isActive: false };
    expect((await attempt(token)).statusCode).toBe(401);
    state.user = undefined;
    expect((await attempt(token)).statusCode).toBe(401);
    expect(state.writes).toBe(0);
  });

  it('accepts the token issued by login', async () => {
    state.user = { ...admin, passwordHash: await bcrypt.hash('test-password', 4) };
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email: admin.email, password: 'test-password', adminOnly: true },
    });
    expect(login.statusCode).toBe(200);
    const { token } = login.json();
    expect((await attempt(token)).statusCode).toBe(201);
    const me = await app.inject({ method: 'GET', url: '/api/v1/auth/me', headers: bearer(token) });
    expect(me.statusCode).toBe(200);
  });
});

describe('rate limits', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    delete process.env.TRUST_PROXY;
    await app.close();
  });

  async function statuses(count: number, options: InjectOptions) {
    const seen: number[] = [];
    for (let i = 0; i < count; i++) seen.push((await app.inject(options)).statusCode);
    return seen;
  }

  it.each([
    ['login', 10, { method: 'POST', url: '/api/v1/auth/login', payload: {} }],
    ['register', 10, { method: 'POST', url: '/api/v1/auth/register', payload: {} }],
    ['upload', 60, { method: 'POST', url: '/api/v1/upload' }],
    ['crop', 60, { method: 'POST', url: '/api/v1/upload/crop' }],
    ['extraction', 60, { method: 'POST', url: '/api/v1/flyers/f1/extractions' }],
    ['search', 60, { method: 'GET', url: '/api/v1/search/deals' }],
  ] as const)('limits %s to %i requests a minute', async (_name, max, options) => {
    app = await buildApp();
    const seen = await statuses(max + 1, options);
    expect(seen.slice(0, max)).not.toContain(429);
    expect(seen[max]).toBe(429);
  });

  const login = (forwardedFor: string): InjectOptions => ({
    method: 'POST',
    url: '/api/v1/auth/login',
    payload: {},
    headers: { 'x-forwarded-for': forwardedFor },
  });

  it('ignores X-Forwarded-For when no proxy is configured', async () => {
    app = await buildApp();
    await statuses(10, login('203.0.113.1'));
    const res = await app.inject(login('203.0.113.2'));
    expect(res.statusCode).toBe(429);
    expect(res.json().error).toMatch(/Too many requests/);
  });

  it('counts per client behind one proxy, ignoring spoofed earlier entries', async () => {
    process.env.TRUST_PROXY = '1';
    app = await buildApp();
    await statuses(10, login('203.0.113.1'));
    expect((await app.inject(login('198.51.100.9, 203.0.113.1'))).statusCode).toBe(429);
    expect((await app.inject(login('203.0.113.2'))).statusCode).toBe(400);
  });
});
