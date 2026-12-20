import type { FastifyInstance, FastifyReply } from 'fastify';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/db/index.js', () => ({ db: {} }));

import { buildApp } from '../src/app.js';
import { PRIVACY_POLICY, TERMS_OF_USE } from '../src/content/legal.js';
import { sendLegalPage } from '../src/routes/legal.js';

let app: FastifyInstance;

beforeAll(() => {
  process.env.JWT_SECRET = 'test-only-signing-secret';
  delete process.env.S3_BUCKET;
});
beforeEach(async () => {
  vi.stubEnv('SUPPORT_EMAIL', '');
  app = await buildApp();
  app.get('/test-legal', async (_req, reply: FastifyReply) =>
    sendLegalPage(reply, {
      title: 'Rules',
      updated: '1 January 2027',
      sections: [{ heading: 'A & B', paragraphs: ['Be <script>alert(1)</script> nice'] }],
    }),
  );
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await app.close();
});

const get = (url: string) => app.inject({ method: 'GET', url });

describe('legal pages', () => {
  it.each([
    ['/privacy', PRIVACY_POLICY],
    ['/terms', TERMS_OF_USE],
  ])('%s is a page once it has text, and 404 until then', async (url, page) => {
    const res = await get(url);
    expect(res.statusCode).toBe(page.sections.length > 0 ? 200 : 404);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain(page.title);
  });

  it('shows the text with its date, escaped, on a page without scripts', async () => {
    const res = await get('/test-legal');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Last updated: 1 January 2027');
    expect(res.body).toContain('A &amp; B');
    expect(res.body).not.toContain('<script>');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
  });
});

describe('GET /delete-account', () => {
  it('explains how to delete an account, without an address until one is set', async () => {
    const res = await get('/delete-account');
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('Delete my account');
    expect(res.body).not.toContain('mailto:');
  });

  it('adds the support address, and ignores one that is not an address', async () => {
    vi.stubEnv('SUPPORT_EMAIL', 'help@example.test');
    expect((await get('/delete-account')).body).toContain('mailto:help@example.test?subject=');
    vi.stubEnv('SUPPORT_EMAIL', '"><script>x</script>@example.test');
    const bad = (await get('/delete-account')).body;
    expect(bad).not.toContain('mailto:');
    expect(bad).not.toContain('<script>');
  });
});
