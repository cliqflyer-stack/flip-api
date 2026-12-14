import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { searchCatalog } = vi.hoisted(() => ({ searchCatalog: vi.fn() }));
vi.mock('../src/db/index.js', () => ({ db: {} }));
vi.mock('../src/services/catalog-search.js', () => ({ searchCatalog }));

import { buildApp } from '../src/app.js';

let app: FastifyInstance;
const empty = { franchises: [], stores: [], flyers: [], products: [] };
const post = (payload: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/v1/search', payload });

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-only-signing-secret';
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  searchCatalog.mockReset().mockResolvedValue(empty);
});

describe('POST /api/v1/search', () => {
  it('searches for the trimmed words', async () => {
    const res = await post({ query: '  pepsi ' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ query: 'pepsi', ...empty });
    expect(searchCatalog).toHaveBeenCalledWith('pepsi');
  });

  it.each([
    ['too short', { query: ' a ' }],
    ['too long', { query: 'a'.repeat(81) }],
    ['missing', {}],
    ['carrying unknown fields', { query: 'pepsi', limit: 1000 }],
  ])('rejects a query that is %s', async (_name, payload) => {
    const res = await post(payload);
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_SEARCH');
    expect(searchCatalog).not.toHaveBeenCalled();
  });
});
