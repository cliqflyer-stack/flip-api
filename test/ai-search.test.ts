import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ rows: [] as unknown[][], seen: [] as unknown[] }));
vi.mock('../src/db/index.js', () => ({ db: {} }));
vi.mock('../src/services/ai-search/match.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/ai-search/match.js')>()),
  findCandidates: async (item: { label: string }, filter: unknown) => {
    state.seen.push(filter);
    const i = Number(item.label.match(/\d+$/)?.[0] ?? -1);
    return (state.rows[i] as unknown[]) ?? [];
  },
}));

import { buildApp } from '../src/app.js';
import { rankCandidates, scoreTerm } from '../src/services/ai-search/match.js';
import { parseAiReply, parseShoppingRequest, resetParseState } from '../src/services/ai-search/parse.js';
import { keywordsFrom, parseWithRules } from '../src/services/ai-search/rules.js';
import { buildResponse } from '../src/services/ai-search/search.js';
import type { Candidate, ShoppingItem } from '../src/services/ai-search/types.js';

let seq = 0;
function product(over: Partial<Candidate> & { name: string }): Candidate {
  seq += 1;
  return {
    productId: `p${seq}`,
    brand: '',
    description: '',
    category: 'Groceries',
    unit: 'each',
    imageUrl: '/uploads/x.png',
    priceCents: 500,
    regularPriceCents: null,
    flyerId: `f${seq}`,
    flyerTitle: 'Weekly',
    validFrom: null,
    validTo: new Date('2030-01-01T00:00:00Z'),
    merchantId: `m${seq}`,
    merchantName: `Store ${seq}`,
    storeName: null,
    city: 'Markham',
    cityId: 'markham-on',
    latitude: null,
    longitude: null,
    ...over,
  };
}
const item = (label: string, ...terms: string[]): ShoppingItem => ({ label, terms: terms.length ? terms : [label.toLowerCase()] });
const labels = (q: string) => parseWithRules(q).map((i) => i.label);

describe('rule-based parser', () => {
  it('splits the Figma example into five items and drops the request for deals', () => {
    expect(labels('I want to buy Pepsi, Coke, milk, bread and eggs. Find the best deals near me.')).toEqual([
      'Pepsi',
      'Coke',
      'Milk',
      'Bread',
      'Eggs',
    ]);
  });

  it.each([
    ['2% milk and a loaf of white bread', ['2% Milk', 'White Bread']],
    ['can you find me some cheap chicken breasts please', ['Chicken Breasts']],
    ['looking for coca cola + doritos', ['Coca Cola', 'Doritos']],
    ['Tide', ['Tide']],
  ])('reads %j', (query, expected) => {
    expect(labels(query)).toEqual(expected);
  });

  it('finds nothing in a message with no product, and caps the list', () => {
    expect(labels('Find the best deals near me')).toEqual([]);
    expect(labels('!!!')).toEqual([]);
    expect(labels(Array.from({ length: 30 }, (_, i) => `item${i}x`).join(', '))).toHaveLength(10);
  });

  it('adds everyday synonyms as search terms', () => {
    expect(parseWithRules('coke')[0].terms).toEqual(['coke', 'coca-cola', 'coca cola']);
  });
});

describe('words for the fallback search', () => {
  it('keeps the words that could name a product and drops the rest of the sentence', () => {
    expect(keywordsFrom('Hey, could you find something with chicken for tonight? Cheap deals near me.')).toEqual(['chicken']);
    expect(keywordsFrom('Coca-Cola, coca-cola and 2% milk')).toEqual(['coca-cola', 'milk']);
    expect(keywordsFrom('show me the best deals this week')).toEqual([]);
  });
});

describe('AI reply validation', () => {
  it('keeps valid items, merges synonyms and removes duplicates', () => {
    const items = parseAiReply('```json\n{"items":[{"label":"Coke","terms":["coca-cola"]},{"label":"coke","terms":[]},{"label":"Milk"}]}\n```');
    expect(items.map((i) => i.label)).toEqual(['Coke', 'Milk']);
    expect(items[0].terms).toContain('coca-cola');
  });

  it.each(['not json', '{"items":"milk"}', '{"items":[{"label":""}]}', '{}'])('rejects %j', (reply) => {
    expect(() => parseAiReply(reply)).toThrow();
  });
});

describe('parseShoppingRequest', () => {
  const realFetch = globalThis.fetch;
  const fetchMock = vi.fn();
  beforeEach(() => {
    resetParseState();
    fetchMock.mockReset();
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.AI_SEARCH_DAILY_LIMIT;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
  });
  const geminiReply = (text: string) =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });

  it('uses AI when configured and sends the key in a header, not the URL', async () => {
    fetchMock.mockResolvedValueOnce(geminiReply('{"items":[{"label":"Oat milk","terms":["oat drink"]}]}'));
    const result = await parseShoppingRequest('something plant based for my coffee');
    expect(result.engine).toBe('ai');
    expect(result.items[0].label).toBe('Oat milk');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).not.toContain('test-key');
    expect((init as RequestInit).headers).toMatchObject({ 'x-goog-api-key': 'test-key' });
  });

  it('falls back to rules when AI fails, and caches the answer', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    const first = await parseShoppingRequest('milk and eggs');
    expect(first).toMatchObject({ engine: 'rules' });
    expect(first.items.map((i) => i.label)).toEqual(['Milk', 'Eggs']);
    await parseShoppingRequest('Milk and  eggs');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops calling AI after the daily limit', async () => {
    process.env.AI_SEARCH_DAILY_LIMIT = '1';
    fetchMock.mockResolvedValue(geminiReply('{"items":[{"label":"Tea"}]}'));
    expect((await parseShoppingRequest('tea')).engine).toBe('ai');
    expect((await parseShoppingRequest('coffee')).engine).toBe('rules');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not call AI when it is not configured', async () => {
    delete process.env.GEMINI_API_KEY;
    expect((await parseShoppingRequest('rice')).engine).toBe('rules');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('matching and ranking', () => {
  it('scores name and brand words in full and description words in part', () => {
    const c = product({ name: 'Large White Eggs', brand: 'Burnbrae' });
    expect(scoreTerm('eggs', c)).toBe(1);
    expect(scoreTerm('burnbrae egg', c)).toBe(1);
    expect(scoreTerm('milk', c)).toBe(0);
    expect(scoreTerm('chocolate', product({ name: 'Cookies', description: 'chocolate chip' }))).toBe(0.5);
  });

  it('picks the lowest price among equal matches and one alternative per store', () => {
    const cheap = product({ name: 'Pepsi 12 x 355 mL', priceCents: 599, merchantId: 'a', merchantName: 'A' });
    const dear = product({ name: 'Pepsi 12 x 355 mL', priceCents: 649, merchantId: 'b', merchantName: 'B' });
    const dearer = product({ name: 'Pepsi 12 x 355 mL', priceCents: 699, merchantId: 'b', merchantName: 'B' });
    const unrelated = product({ name: 'Colgate toothpaste', priceCents: 100, merchantId: 'c' });
    const ranked = rankCandidates(item('Pepsi'), [dearer, dear, cheap, unrelated])!;
    expect(ranked.best.priceCents).toBe(599);
    expect(ranked.alternatives.map((a) => a.merchantId)).toContain('b');
    expect(ranked.alternatives.filter((a) => a.merchantId === 'b')).toHaveLength(1);
    expect(ranked.compared).toBe(ranked.alternatives.length + 1);
  });

  it('keeps the other products that fit just as well, such as another variety in the same store', () => {
    const at = { merchantId: 'a', merchantName: 'Mart', flyerId: 'f' };
    const regular = product({ ...at, name: 'Tylenol Regular Strength Caplet', unit: '24s', priceCents: 199 });
    const muscle = product({ ...at, name: 'Tylenol Muscle Aches Caplet', unit: '16s', priceCents: 199 });
    const kids = product({ ...at, name: "Tylenol Children's", unit: '100ml', priceCents: 1077 });
    const repeated = product({ ...at, name: regular.name, unit: '24s', priceCents: 199 });
    const ranked = rankCandidates(item('Tylenol'), [kids, repeated, regular, muscle])!;
    expect(ranked.best.productId).toBe(muscle.productId);
    expect(ranked.alternatives).toEqual([]);
    expect(ranked.others.map((c) => c.name)).toEqual([regular.name, kids.name]);
  });

  it('prefers a better match over a cheaper loose one', () => {
    const exact = product({ name: 'Milk 2%', priceCents: 599 });
    const loose = product({ name: 'Chocolate bar', description: 'made with milk', priceCents: 99 });
    expect(rankCandidates(item('Milk'), [loose, exact])!.best.productId).toBe(exact.productId);
  });

  it('shows an unpriced product only when no priced one fits', () => {
    const free = product({ name: 'Eggs', priceCents: null });
    const priced = product({ name: 'Eggs', priceCents: 349 });
    expect(rankCandidates(item('Eggs'), [free, priced])!.best.priceCents).toBe(349);
    expect(rankCandidates(item('Eggs'), [free])!.best.priceCents).toBeNull();
  });

  it('returns null when nothing is close enough', () => {
    expect(rankCandidates(item('Pepsi'), [product({ name: 'Colgate toothpaste' })])).toBeNull();
    expect(rankCandidates(item('Pepsi'), [])).toBeNull();
  });
});

describe('buildResponse', () => {
  const items = [item('Pepsi'), item('Milk'), item('Unicorn meat')];
  const pepsi = product({ name: 'Pepsi', priceCents: 599, merchantId: 'a', merchantName: 'No Frills', latitude: 43.85, longitude: -79.33 });
  const milk = product({ name: 'Milk', priceCents: 489, merchantId: 'b', merchantName: 'FreshCo' });

  it('reports a partial result with a basket, a not-found list and a store suggestion', () => {
    const r = buildResponse({ query: 'q', latitude: 43.86, longitude: -79.34 }, items, 'rules', [[pepsi], [milk], []]);
    expect(r.status).toBe('partial');
    expect(r.assistantTitle).toBe('2 of 3 found.');
    expect(r.notFound).toEqual([{ itemId: 'i3', label: 'Unicorn meat' }]);
    expect(r.assistantSummary).toContain('Unicorn meat');
    expect(r.basket).toMatchObject({ itemCount: 2, storesCount: 2, totalCents: 1088, currency: 'CAD' });
    expect(r.shopOnlyAt).toMatchObject({ name: 'FreshCo' });
    expect(r.matches[0].best.distanceKm).toBeGreaterThan(0);
    expect(r.matches[1].best.distanceKm).toBeNull();
  });

  it('lists the other matching products under the best one, each once across items', () => {
    const at = { merchantId: 'a', merchantName: 'Mart', flyerId: 'f' };
    const cheap = product({ ...at, name: 'Tylenol Regular', priceCents: 199 });
    const dear = product({ ...at, name: 'Tylenol Rapid Release', priceCents: 1299 });
    const one = buildResponse({ query: 'q' }, [item('Tylenol')], 'rules', [[dear, cheap]]);
    expect(one.matches[0].product.id).toBe(cheap.productId);
    expect(one.matches[0].others).toEqual([
      expect.objectContaining({ priceCents: 1299, product: expect.objectContaining({ id: dear.productId }) }),
    ]);
    expect(one.assistantSummary).toContain('2 products');
    expect(one.basket).toMatchObject({ itemCount: 1, totalCents: 199 });

    const two = buildResponse({ query: 'q' }, [item('Tylenol'), item('Release')], 'rules', [[cheap, dear], [dear]]);
    expect(two.matches.map((m) => m.others.length)).toEqual([0, 0]);
  });

  it('says so plainly when nothing is found or nothing was asked for', () => {
    const none = buildResponse({ query: 'q' }, [item('Unicorn meat')], 'ai', [[]]);
    expect(none).toMatchObject({ status: 'none', matches: [], basket: null, shopOnlyAt: null });
    expect(none.assistantTitle).toBe('No match this week.');
    expect(buildResponse({ query: 'hi' }, [], 'ai', []).status).toBe('no_items');
  });

  it('words an all-found result like the design', () => {
    const r = buildResponse({ query: 'q' }, [item('Pepsi')], 'rules', [[pepsi]]);
    expect(r.status).toBe('ok');
    expect(r.assistantTitle).toBe('Here’s your best match.');
  });
});

describe('POST /api/v1/ai/search', () => {
  let app: FastifyInstance;
  const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/v1/ai/search', payload: payload as object });

  beforeAll(async () => {
    process.env.JWT_SECRET = 'test-only-signing-secret';
    delete process.env.GEMINI_API_KEY;
    app = await buildApp();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    resetParseState();
    state.seen = [];
    state.rows = [];
  });

  it('answers a natural-language request without needing a session', async () => {
    state.rows = [[product({ name: 'Milk0 4 L', priceCents: 589, merchantName: 'No Frills' })]];
    const res = await post({ query: 'I need milk0', cityId: 'markham-on' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json();
    expect(body).toMatchObject({ status: 'ok', engine: 'rules' });
    expect(body.matches[0]).toMatchObject({ priceCents: 589, currency: 'CAD', best: { merchantName: 'No Frills' } });
    expect(state.seen[0]).toEqual({ cityId: 'markham-on', merchantId: undefined });
  });

  it('falls back to single words when the sentence as a whole matches nothing', async () => {
    state.rows = [[product({ name: 'Milk0 4 L', priceCents: 589 })]];
    const res = await post({ query: 'something tasty with unicorns milk0', merchantId: 'm9' });
    const body = res.json();
    expect(body).toMatchObject({ status: 'ok', matchedBy: 'keywords', basket: null, shopOnlyAt: null, notFound: [] });
    expect(body.items).toEqual([{ id: 'i1', label: 'Milk0' }]);
    expect(body.matches[0]).toMatchObject({ priceCents: 589 });
    // The store and city filters also apply to the word search.
    expect(state.seen.at(-1)).toEqual({ cityId: undefined, merchantId: 'm9' });
  });

  it('returns 200 with a not-found list when nothing matches', async () => {
    const res = await post({ query: 'unicorn meat' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'none', notFound: [{ label: 'Unicorn Meat' }] });
  });

  it.each([
    ['too short', { query: 'a' }],
    ['too long', { query: 'x'.repeat(301) }],
    ['unknown field', { query: 'milk', admin: true }],
    ['bad city', { query: 'milk', cityId: 'Markham; drop' }],
    ['half a position', { query: 'milk', latitude: 43.8 }],
    ['position out of range', { query: 'milk', latitude: 143, longitude: 1 }],
    ['not an object', 'milk'],
  ])('rejects %s with 400 and the standard error shape', async (_name, payload) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/search',
      headers: typeof payload === 'string' ? { 'content-type': 'application/json' } : undefined,
      payload: typeof payload === 'string' ? JSON.stringify(payload) : payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 'VALIDATION_ERROR', requestId: expect.any(String) });
  });
});
