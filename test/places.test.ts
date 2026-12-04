import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const user = { id: 'u1', role: 'admin', isActive: true };
vi.mock('../src/db/index.js', () => ({
  db: { query: { users: { findFirst: async () => user } } },
}));

import { buildApp } from '../src/app.js';
import { signToken } from '../src/services/auth.js';
import { toPlaceDetails } from '../src/services/places.js';

const PLACE_ID = 'ChIJpTvG15DL1IkRd8S0KlBVNTI';
const TOKEN = 'b6f1c2d4-5e6f-4a7b-8c9d-0e1f2a3b4c5d';

let app: FastifyInstance;
let auth: string;
const fetchMock = vi.fn();
const realFetch = globalThis.fetch;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const get = (url: string, headers: Record<string, string> = { authorization: auth }) =>
  app.inject({ method: 'GET', url, headers });

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-only-signing-secret';
  auth = `Bearer ${signToken({ id: 'u1', email: 'a@example.test', role: 'admin' })}`;
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  process.env.GOOGLE_PLACES_API_KEY = 'test-places-key';
  delete process.env.PLACES_REGION_CODES;
  user.role = 'admin';
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('GET /api/v1/places/autocomplete', () => {
  it('returns suggestions and keeps the key server-side', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        suggestions: [
          {
            placePrediction: {
              placeId: PLACE_ID,
              text: { text: 'CF Markville, Highway 7, Markham, ON, Canada' },
              structuredFormat: { mainText: { text: 'CF Markville' }, secondaryText: { text: 'Highway 7, Markham, ON' } },
            },
          },
          { queryPrediction: { text: { text: 'markville mall' } } },
        ],
      }),
    );

    const res = await get(`/api/v1/places/autocomplete?q=markville&sessionToken=${TOKEN}&lat=43.85&lng=-79.33`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      suggestions: [
        {
          placeId: PLACE_ID,
          primaryText: 'CF Markville',
          secondaryText: 'Highway 7, Markham, ON',
          description: 'CF Markville, Highway 7, Markham, ON, Canada',
        },
      ],
    });
    expect(res.body).not.toContain('test-places-key');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://places.googleapis.com/v1/places:autocomplete');
    expect(init.headers['X-Goog-Api-Key']).toBe('test-places-key');
    const sent = JSON.parse(init.body);
    expect(sent).toMatchObject({
      input: 'markville',
      sessionToken: TOKEN,
      includedRegionCodes: ['ca'],
      locationBias: { circle: { center: { latitude: 43.85, longitude: -79.33 } } },
    });
  });

  it('rejects a missing or too-short query', async () => {
    expect((await get(`/api/v1/places/autocomplete?q=a&sessionToken=${TOKEN}`)).statusCode).toBe(400);
    expect((await get(`/api/v1/places/autocomplete?sessionToken=${TOKEN}`)).statusCode).toBe(400);
    expect((await get('/api/v1/places/autocomplete?q=markville')).statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unknown query fields', async () => {
    const res = await get(`/api/v1/places/autocomplete?q=markville&sessionToken=${TOKEN}&key=x`);
    expect(res.statusCode).toBe(400);
  });

  it('requires a signed-in admin', async () => {
    expect((await get(`/api/v1/places/autocomplete?q=markville&sessionToken=${TOKEN}`, {})).statusCode).toBe(401);
    user.role = 'user';
    expect((await get(`/api/v1/places/autocomplete?q=markville&sessionToken=${TOKEN}`)).statusCode).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns 503 when no key is configured', async () => {
    delete process.env.GOOGLE_PLACES_API_KEY;
    const res = await get(`/api/v1/places/autocomplete?q=markville&sessionToken=${TOKEN}`);
    expect(res.statusCode).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps upstream failures to 502 without leaking the Google error body', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'API key not valid. key=secret' } }, 400));
    const res = await get(`/api/v1/places/autocomplete?q=markville&sessionToken=${TOKEN}`);
    expect(res.statusCode).toBe(502);
    expect(res.body).not.toContain('secret');
  });
});

describe('GET /api/v1/places/:placeId', () => {
  it('returns coordinates and split address fields', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        id: PLACE_ID,
        displayName: { text: 'CF Markville' },
        formattedAddress: '5000 Hwy 7, Markham, ON L3R 4M9, Canada',
        location: { latitude: 43.86931234567, longitude: -79.28761234567 },
        addressComponents: [
          { longText: '5000', shortText: '5000', types: ['street_number'] },
          { longText: 'Highway 7', shortText: 'Hwy 7', types: ['route'] },
          { longText: 'Markham', shortText: 'Markham', types: ['locality', 'political'] },
          { longText: 'Ontario', shortText: 'ON', types: ['administrative_area_level_1', 'political'] },
          { longText: 'Canada', shortText: 'CA', types: ['country', 'political'] },
          { longText: 'L3R 4M9', shortText: 'L3R 4M9', types: ['postal_code'] },
        ],
      }),
    );

    const res = await get(`/api/v1/places/${PLACE_ID}?sessionToken=${TOKEN}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().place).toEqual({
      placeId: PLACE_ID,
      name: 'CF Markville',
      formattedAddress: '5000 Hwy 7, Markham, ON L3R 4M9, Canada',
      latitude: 43.869312,
      longitude: -79.287612,
      address: '5000 Highway 7',
      city: 'Markham',
      province: 'ON',
      postalCode: 'L3R 4M9',
      country: 'CA',
    });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toContain(`/places/${PLACE_ID}?`);
    expect(url).toContain(`sessionToken=${TOKEN}`);
    expect(init.headers['X-Goog-FieldMask']).toContain('location');
  });

  it('rejects place ids that could change the upstream path', async () => {
    const res = await get('/api/v1/places/..%2F..%2Fsomething-else-here');
    expect(res.statusCode).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes through not-found', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 404));
    expect((await get(`/api/v1/places/${PLACE_ID}`)).statusCode).toBe(404);
  });

  it('requires a signed-in admin', async () => {
    expect((await get(`/api/v1/places/${PLACE_ID}`, {})).statusCode).toBe(401);
  });
});

describe('toPlaceDetails', () => {
  it('rejects a place without coordinates', () => {
    expect(() => toPlaceDetails({ id: PLACE_ID })).toThrow('Place has no location');
  });

  it('includes the unit when present', () => {
    const d = toPlaceDetails({
      id: PLACE_ID,
      location: { latitude: 1, longitude: 2 },
      addressComponents: [
        { longText: '200', types: ['subpremise'] },
        { longText: '100', types: ['street_number'] },
        { longText: 'Main Street', types: ['route'] },
      ],
    });
    expect(d.address).toBe('100 Main Street, Unit 200');
  });
});
