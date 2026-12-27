/** Naming the shopper's town, as opposed to the served city their flyers come from. */
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const served = vi.hoisted(() => ({
  rows: [] as { city: string; province: string; storeCount: number; latitude: number; longitude: number }[],
}));
vi.mock('../src/db/index.js', () => ({
  db: { select: () => ({ from: () => ({ groupBy: async () => served.rows }) }) },
}));

import { buildApp } from '../src/app.js';
import { townFrom } from '../src/services/places.js';

const city = (name: string, province: string, latitude: number, longitude: number) => ({
  city: name,
  province,
  storeCount: 1,
  latitude,
  longitude,
});
const TORONTO = city('Toronto', 'ON', 43.6525, -79.3837);

/** Google's address components for a town. */
const address = (town: string, province = 'ON', region = 'York Region') => ({
  addressComponents: [
    { longText: town, shortText: town, types: ['locality', 'political'] },
    { longText: region, shortText: region, types: ['administrative_area_level_2', 'political'] },
    { longText: 'Province', shortText: province, types: ['administrative_area_level_1', 'political'] },
  ],
});

let app: FastifyInstance;
const fetchMock = vi.fn();
const realFetch = globalThis.fetch;
const google = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }));
const resolve = (payload: object) => app.inject({ method: 'POST', url: '/api/v1/locations/resolve', payload });

beforeAll(async () => {
  process.env.JWT_SECRET = 'test-only-signing-secret';
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  process.env.GOOGLE_PLACES_API_KEY = 'test-places-key';
  served.rows = [TORONTO];
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('POST /api/v1/locations/resolve', () => {
  const MARKHAM = { latitude: 43.856123, longitude: -79.337456 };

  it('names the town a device is in, not the nearest city with stores', async () => {
    google({ places: [address('Markham'), address('Markham')] });
    const res = await resolve(MARKHAM);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ place: { name: 'Markham, ON' }, city: { id: 'toronto-on', name: 'Toronto, ON' } });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://places.googleapis.com/v1/places:searchNearby');
    const sent = JSON.parse(init.body);
    expect(sent.rankPreference).toBe('DISTANCE');
    // Google gets the area, not the exact position.
    expect(sent.locationRestriction.circle.center).toEqual({ latitude: 43.856, longitude: -79.337 });
  });

  it('names the town of a postal code', async () => {
    google({ places: [{ ...address('Markham'), location: { latitude: 43.85, longitude: -79.33 } }] });
    const res = await resolve({ postalCode: 'l3r0g5' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ place: { name: 'Markham, ON' }, city: { id: 'toronto-on' } });
    expect(fetchMock.mock.calls[0]![1].headers['X-Goog-FieldMask']).toContain('places.addressComponents');
  });

  it("uses the shopper's own town when it has stores, even if a neighbour's are closer", async () => {
    served.rows = [city('Richmond Hill', 'ON', 43.857, -79.338), city('Markham', 'ON', 43.88, -79.26)];
    google({ places: [address('Markham')] });
    expect((await resolve(MARKHAM)).json()).toMatchObject({ place: { name: 'Markham, ON' }, city: { id: 'markham-on' } });
  });

  it('does not let one address across the town line decide', async () => {
    google({ places: [address('Toronto'), address('Markham'), address('Markham')] });
    expect((await resolve(MARKHAM)).json().place).toEqual({ name: 'Markham, ON' });
  });

  it('shows one spelling when the town is a served city', async () => {
    served.rows = [city('Montréal', 'QC', 45.5048, -73.5571)];
    google({ places: [address('Montreal', 'QC')] });
    const body = (await resolve({ latitude: 45.5, longitude: -73.56 })).json();
    expect(body.place.name).toBe('Montréal, QC');
    expect(body.city.name).toBe('Montréal, QC');
  });

  it('still finds flyers when the town cannot be named', async () => {
    google({ error: { message: 'key=secret' } }, 500);
    const failed = await resolve(MARKHAM);
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toMatchObject({ place: null, city: { id: 'toronto-on' } });
    expect(failed.body).not.toContain('secret');

    google({});
    expect((await resolve(MARKHAM)).json().place).toBeNull();

    delete process.env.GOOGLE_PLACES_API_KEY;
    expect((await resolve(MARKHAM)).json().place).toBeNull();
  });

  it('names the town when it is outside the service area', async () => {
    google({ places: [address('Thunder Bay')] });
    const res = await resolve({ latitude: 48.38, longitude: -89.25 });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({ code: 'OUTSIDE_SERVICE_AREA' });
    expect(res.json().error.message).toContain('Thunder Bay, ON');
  });

  it('reports an unknown postal code', async () => {
    google({});
    expect((await resolve({ postalCode: 'L3R 0G5' })).json().error.code).toBe('POSTAL_CODE_NOT_FOUND');
  });
});

describe('townFrom', () => {
  const part = (longText: string, type: string, shortText = longText) => ({ longText, shortText, types: [type] });
  const ontario = part('Ontario', 'administrative_area_level_1', 'ON');

  it('falls back to the township, never the region or province', () => {
    const region = part('Wellington County', 'administrative_area_level_2');
    expect(townFrom([part('Puslinch', 'administrative_area_level_3'), region, ontario])).toEqual({ city: 'Puslinch', province: 'ON' });
    expect(townFrom([region, ontario])).toBeNull();
    expect(townFrom([ontario])).toBeNull();
  });
});
