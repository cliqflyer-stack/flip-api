import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state: { product: unknown; flyer: unknown } = { product: undefined, flyer: undefined };
const inserted: Record<string, unknown>[] = [];

vi.mock('../src/db/index.js', () => ({
  db: {
    query: {
      users: { findFirst: async () => ({ id: 'u1', role: 'admin', isActive: true }) },
      products: { findFirst: async () => state.product },
      flyers: { findFirst: async () => state.flyer },
    },
    insert: () => ({
      values: (row: Record<string, unknown>) => ({
        returning: async () => {
          inserted.push(row);
          return [row];
        },
      }),
    }),
  },
}));

import { buildApp } from '../src/app.js';
import { signToken } from '../src/services/auth.js';
import { loggedUrl } from '../src/services/request-log.js';

const DAY = 24 * 60 * 60 * 1000;
let app: FastifyInstance;
let auth: string;

const flyer = (over: Record<string, unknown> = {}) => ({
  id: 'flyer_1',
  title: 'Weekly',
  flyerImageUrl: '/uploads/flyer.png',
  status: 'published',
  validFrom: null,
  validTo: new Date(Date.now() + DAY),
  merchant: { name: "Longo's" },
  ...over,
});
const product = (over: Record<string, unknown> = {}) => ({
  id: 'prod_1',
  name: 'Cola <script>alert(1)</script>',
  imageUrl: '/uploads/cola.png',
  offerPrice: '1.50',
  regularPrice: '2.00',
  flyer: flyer(),
  ...over,
});

beforeAll(async () => {
  delete process.env.S3_BUCKET;
  process.env.JWT_SECRET = 'test-only-signing-secret';
  process.env.PUBLIC_BASE_URL = 'https://api.example.test';
  auth = `Bearer ${signToken({ id: 'u1', email: 'a@example.test', role: 'admin' })}`;
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  state.product = product();
  state.flyer = flyer();
  inserted.length = 0;
  delete process.env.APPLE_TEAM_ID;
  delete process.env.ANDROID_CERT_SHA256;
});

describe('GET /p/:id', () => {
  const open = (id = 'prod_1') => app.inject({ method: 'GET', url: `/p/${id}` });

  it('shows the deal, escapes its text and links into the app', async () => {
    const res = await open();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.body).not.toContain('<script');
    expect(res.body).toContain('&lt;script&gt;');
    expect(res.body).toContain('swippe://flyer/flyer_1?product=prod_1');
    expect(res.body).toContain('content="https://api.example.test/uploads/cola.png"');
    expect(res.body).toContain('$1.50');
    expect(res.body).toContain('<s>$2.00</s>');
    expect(res.body).toContain('Longo&#39;s');
  });

  it('says "See in store" when the flyer shows no price', async () => {
    state.product = product({ offerPrice: null, regularPrice: null });
    expect((await open()).body).toContain('See in store');
  });

  it('says the deal has ended once the flyer expires', async () => {
    state.product = product({ flyer: flyer({ validTo: new Date(Date.now() - DAY) }) });
    const res = await open();
    expect(res.statusCode).toBe(410);
    expect(res.body).toContain('This deal has ended');
    expect(res.body).not.toContain('Cola');
  });

  it.each([
    ['unknown product', undefined],
    ['product without a flyer', product({ flyer: null })],
    ['draft flyer', product({ flyer: flyer({ status: 'draft' }) })],
    ['flyer not started', product({ flyer: flyer({ validFrom: new Date(Date.now() + DAY) }) })],
  ])('answers 404 for an %s', async (_label, value) => {
    state.product = value;
    const res = await open();
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Cola');
  });

  it('answers 404 for an id that is not one', async () => {
    expect((await open('%22%3E%3Cimg%3E')).statusCode).toBe(404);
  });
});

describe('GET /f/:id', () => {
  const open = (id = 'flyer_1') => app.inject({ method: 'GET', url: `/f/${id}` });

  it('shows the flyer, escapes its text and links into the app', async () => {
    state.flyer = flyer({ merchant: { name: "Longo's <script>alert(1)</script>" } });
    const res = await open();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.body).not.toContain('<script');
    expect(res.body).toContain('Longo&#39;s &lt;script&gt;');
    expect(res.body).toContain('href="swippe://flyer/flyer_1"');
    expect(res.body).toContain('og:image" content="https://api.example.test/uploads/flyer.png"');
    expect(res.body).toContain('Ends ');
  });

  it('falls back to the flyer title without a merchant and leaves out a missing end date', async () => {
    state.flyer = flyer({ merchant: null, validTo: null });
    const res = await open();
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<h1>Weekly</h1>');
    expect(res.body).not.toContain('Ends ');
  });

  it('says the flyer has ended once it expires', async () => {
    state.flyer = flyer({ validTo: new Date(Date.now() - DAY) });
    const res = await open();
    expect(res.statusCode).toBe(410);
    expect(res.body).toContain('This flyer has ended');
    expect(res.body).not.toContain('Longo');
  });

  it.each([
    ['unknown flyer', undefined],
    ['draft flyer', flyer({ status: 'draft' })],
    ['archived flyer', flyer({ status: 'archived' })],
    ['flyer not started', flyer({ validFrom: new Date(Date.now() + DAY) })],
  ])('answers 404 for an %s', async (_label, value) => {
    state.flyer = value;
    const res = await open();
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Longo');
  });

  it('answers 404 for an id that is not one', async () => {
    expect((await open('%22%3E%3Cimg%3E')).statusCode).toBe(404);
  });
});

describe('app link files', () => {
  const apple = () => app.inject({ method: 'GET', url: '/.well-known/apple-app-site-association' });
  const android = () => app.inject({ method: 'GET', url: '/.well-known/assetlinks.json' });

  it('answer 404 until configured', async () => {
    expect((await apple()).statusCode).toBe(404);
    expect((await android()).statusCode).toBe(404);
  });

  it('name the app and the shared paths once configured', async () => {
    process.env.APPLE_TEAM_ID = 'ABCDE12345';
    process.env.ANDROID_CERT_SHA256 = Array(32).fill('ab').join(':');
    const ios = await apple();
    expect(ios.headers['content-type']).toContain('application/json');
    expect(ios.json().applinks.details[0]).toMatchObject({ appID: 'ABCDE12345.com.theswippe.app', paths: ['/p/*', '/f/*', '/l/*'] });
    expect((await android()).json()[0].target).toEqual({
      namespace: 'android_app',
      package_name: 'com.theswippe.app',
      sha256_cert_fingerprints: [Array(32).fill('AB').join(':')],
    });
  });
});

describe('invitation to a shared list', () => {
  const token = 'A'.repeat(20) + '-_' + 'b'.repeat(21);
  const open = (path: string) => app.inject({ method: 'GET', url: `/l/${path}` });

  it('links into the app and stays out of caches, search engines and referrers', async () => {
    const res = await open(token);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(`href="swippe://list-invite/${token}"`);
    expect(res.headers).toMatchObject({
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
      'referrer-policy': 'no-referrer',
    });
  });

  it('answers 404 for something that cannot be a token', async () => {
    for (const path of ['short', `${token}x`, encodeURIComponent('"><script>'.padEnd(43, 'x'))]) {
      const res = await open(path);
      expect([path, res.statusCode]).toEqual([path, 404]);
      expect(res.body).not.toContain('<script>');
    }
  });

  it('keeps the token out of the logs', () => {
    expect(loggedUrl(`/l/${token}`)).toBe('/l/[token]');
    expect(loggedUrl(`/l/${token}?x=1`)).toBe('/l/[token]?x=1');
    expect(loggedUrl('/p/prod_1')).toBe('/p/prod_1');
    expect(loggedUrl('/api/v1/me/list')).toBe('/api/v1/me/list');
  });
});

describe('product webUrl', () => {
  const create = (webUrl: unknown) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/products',
      headers: { authorization: auth },
      payload: { name: 'Cola', regularPrice: '2', offerPrice: '1', imageUrl: '/uploads/cola.png', webUrl },
    });

  it('stores a web address, trimmed', async () => {
    expect((await create('  https://shop.example.test/cola?x=1  ')).statusCode).toBe(201);
    expect(inserted[0]?.webUrl).toBe('https://shop.example.test/cola?x=1');
  });

  it('treats an empty value as none', async () => {
    expect((await create('   ')).statusCode).toBe(201);
    expect(inserted[0]?.webUrl).toBeNull();
  });

  it.each(['javascript:alert(1)', 'data:text/html,hi', 'swippe://flyer/1', 'https:shop.example.test', 'not a url', 7])(
    'rejects %s',
    async (value) => {
      const res = await create(value);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toContain('webUrl');
      expect(inserted).toHaveLength(0);
    },
  );
});
