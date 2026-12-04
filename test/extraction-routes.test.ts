import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  flyer: undefined as { id: string; flyerImageUrl: string } | undefined,
  job: undefined as Record<string, unknown> | undefined,
  broken: false,
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    query: {
      users: { findFirst: async () => ({ id: 'u1', role: 'admin', isActive: true }) },
      flyers: { findFirst: async () => state.flyer },
    },
  },
}));
vi.mock('../src/services/extraction/jobs.js', () => ({
  enqueueJob: async () => ({ job: state.job, created: true }),
  getJob: async () => {
    if (state.broken) throw new Error('connection to 10.0.0.1 refused');
    return state.job;
  },
  getLatestJob: async () => state.job,
}));

import { buildApp } from '../src/app.js';
import { signToken } from '../src/services/auth.js';

let app: FastifyInstance;
let headers: Record<string, string>;
const apply = (payload: object) =>
  app.inject({ method: 'POST', url: '/api/v1/flyer-extractions/ex_1/apply', headers, payload });
const start = (payload?: object) =>
  app.inject({ method: 'POST', url: '/api/v1/flyers/f1/extractions', headers, ...(payload && { payload }) });
const item = { itemId: 'i1', name: 'Apples', offerPrice: 2, box: { x: 0, y: 0, width: 0.5, height: 0.5 } };

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-only-signing-secret';
  headers = { authorization: `Bearer ${signToken({ id: 'u1', email: 'a@example.test', role: 'admin' })}` };
  app = await buildApp();
});
afterAll(() => app.close());
beforeEach(() => {
  state.flyer = { id: 'f1', flyerImageUrl: '/uploads/a.png' };
  state.job = { id: 'ex_1', status: 'ready', items: [], ocrLines: [{ text: 'secret' }] };
  state.broken = false;
});

describe('extraction routes', () => {
  it('queues a job without exposing the OCR cache', async () => {
    const res = await start();
    expect(res.statusCode).toBe(202);
    expect(res.json().job).toMatchObject({ id: 'ex_1' });
    expect(res.json().job.ocrLines).toBeUndefined();
  });

  it.each(['/api/v1/flyers/f1/extractions/latest', '/api/v1/flyer-extractions/ex_1'])('requires a session for %s', async (url) => {
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url, headers })).statusCode).toBe(200);
  });

  it('answers 404 and 422 with a stable error shape', async () => {
    state.flyer = undefined;
    const missing = await start();
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toMatchObject({ code: 'FLYER_NOT_FOUND', requestId: expect.any(String) });
    state.flyer = { id: 'f1', flyerImageUrl: 'data:image/png;base64,AAAA' };
    expect((await start()).statusCode).toBe(422);
    state.job = undefined;
    expect((await app.inject({ url: '/api/v1/flyer-extractions/nope', headers })).statusCode).toBe(404);
    expect((await apply({ items: [item] })).statusCode).toBe(404);
  });

  it.each([
    ['unknown start field', () => start({ apiKey: 'x' })],
    ['no items', () => apply({ items: [] })],
    ['negative price', () => apply({ items: [{ ...item, offerPrice: -1 }] })],
    ['box outside the flyer', () => apply({ items: [{ ...item, box: { ...item.box, x: 2 } }] })],
    ['unknown item field', () => apply({ items: [{ ...item, imageUrl: 'http://example.test' }] })],
    ['missing item id', () => apply({ items: [{ ...item, itemId: undefined }] })],
    ['missing offer price', () => apply({ items: [{ ...item, offerPrice: undefined }] })],
  ])('rejects %s with 400', async (_name, send) => {
    const res = await send();
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('checks hand-drawn regions and empty prices before writing anything', async () => {
    const unknown = await apply({ items: [{ ...item, itemId: 'i9' }] });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().error.code).toBe('UNKNOWN_ITEM');
    const regularOnly = await apply({ items: [{ ...item, itemId: null, offerPrice: null, regularPrice: 3 }] });
    expect(regularOnly.statusCode).toBe(422);
    expect(regularOnly.json().error.code).toBe('INVALID_PRICE');
  });

  it('does not leak internal errors', async () => {
    state.broken = true;
    const res = await app.inject({ url: '/api/v1/flyer-extractions/ex_1', headers });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('10.0.0.1');
  });
});
