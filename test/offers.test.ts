import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { searchDeals, findDeal } = vi.hoisted(() => ({ searchDeals: vi.fn(), findDeal: vi.fn() }));
vi.mock('../src/db/index.js', () => ({ db: {} }));
vi.mock('../src/services/deal-search.js', async (original) => ({
  ...(await original<typeof import('../src/services/deal-search.js')>()),
  searchDeals,
  findDeal,
}));

import { buildApp } from '../src/app.js';
import { sortOffers, type DealOffer } from '../src/services/deal-search.js';

let app: FastifyInstance;
const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/v1/search/offers', payload });
const get = (path: string) => app.inject({ method: 'GET', url: `/api/v1/offers/${path}` });

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-only-signing-secret';
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  searchDeals.mockReset().mockResolvedValue({ offers: [] });
  findDeal.mockReset().mockResolvedValue(null);
});

describe('POST /api/v1/search/offers', () => {
  it('trims the query and fills in the defaults', async () => {
    const res = await post({ query: '  pepsi ' });
    expect(res.statusCode).toBe(200);
    expect(searchDeals).toHaveBeenCalledWith({ query: 'pepsi', sort: 'relevance', limit: 20, offset: 0 });
  });

  it.each([
    ['too short', { query: ' a ' }, 'INVALID_SEARCH'],
    ['too long', { query: 'a'.repeat(81) }, 'INVALID_SEARCH'],
    ['missing', {}, 'INVALID_SEARCH'],
    ['with an unknown sort', { query: 'pepsi', sort: 'cheap' }, 'VALIDATION_ERROR'],
    ['with too large a page', { query: 'pepsi', limit: 51 }, 'VALIDATION_ERROR'],
    ['with a malformed city', { query: 'pepsi', cityId: 'Markham, ON' }, 'VALIDATION_ERROR'],
    ['with too many stores', { query: 'pepsi', merchantIds: Array(201).fill('m') }, 'VALIDATION_ERROR'],
    ['with unknown fields', { query: 'pepsi', page: 2 }, 'VALIDATION_ERROR'],
  ])('rejects a search %s', async (_name, payload, code) => {
    const res = await post(payload);
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code, requestId: expect.any(String) });
    expect(searchDeals).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/offers/:productId', () => {
  it('returns the offer on the asked flyer', async () => {
    findDeal.mockResolvedValue({ productId: 'p1' });
    const res = await get('p1?flyerId=f1');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ offer: { productId: 'p1' } });
    expect(findDeal).toHaveBeenCalledWith('p1', 'f1');
  });

  it('answers 404 for an unknown product', async () => {
    const res = await get('nope');
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('OFFER_NOT_FOUND');
  });

  it.each(['bad%20id', 'p1?flyerId=a%20b', 'p1?draft=true'])('rejects %s', async (path) => {
    expect((await get(path)).statusCode).toBe(400);
    expect(findDeal).not.toHaveBeenCalled();
  });
});

describe('sortOffers', () => {
  const offer = (productId: string, over: Partial<DealOffer>) =>
    ({ productId, flyerId: 'f', name: 'Pepsi', brand: '', priceCents: 100, validTo: null, ...over }) as DealOffer;
  const order = (offers: DealOffer[], sort: 'relevance' | 'price' | 'ending') =>
    sortOffers(offers, sort, 'pepsi').map((o) => o.productId);

  it('puts missing prices and end dates last', () => {
    const offers = [offer('none', { priceCents: null }), offer('b', { priceCents: 300 }), offer('a', { priceCents: 200 })];
    expect(order(offers, 'price')).toEqual(['a', 'b', 'none']);
    const dated = [offer('open', {}), offer('late', { validTo: '2026-12-30T00:00:00.000Z' }), offer('soon', { validTo: '2026-12-20T00:00:00.000Z' })];
    expect(order(dated, 'ending')).toEqual(['soon', 'late', 'open']);
  });

  it('ranks whole words above partial ones, then by price', () => {
    const offers = [
      offer('partial', { name: 'Pepsico snack', priceCents: 50 }),
      offer('dear', { priceCents: 500 }),
      offer('cheap', { priceCents: 400 }),
    ];
    expect(order(offers, 'relevance')).toEqual(['cheap', 'dear', 'partial']);
  });
});
