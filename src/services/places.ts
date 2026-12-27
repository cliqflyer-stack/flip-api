/**
 * Google Places API (New) proxy. The API key stays on the server (GOOGLE_PLACES_API_KEY);
 * the admin app only ever talks to our own routes.
 *
 * Autocomplete and the following details lookup share one client-generated session token,
 * so Google bills them as a single autocomplete session.
 */

const PLACES_BASE = 'https://places.googleapis.com/v1';
const REQUEST_TIMEOUT_MS = 5_000;
const DETAILS_FIELD_MASK = 'id,displayName,formattedAddress,location,addressComponents';

/** Opaque Google place IDs: URL-safe characters only, so they cannot alter the request path. */
export const PLACE_ID_PATTERN = /^[A-Za-z0-9_-]{10,300}$/;
export const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

export class PlacesNotConfiguredError extends Error {
  constructor() {
    super('Place search is not configured');
  }
}

export class PlacesUpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export interface PlaceSuggestion {
  placeId: string;
  primaryText: string;
  secondaryText: string;
  description: string;
}

export interface PlaceDetails {
  placeId: string;
  name: string;
  formattedAddress: string;
  latitude: number;
  longitude: number;
  address: string;
  city: string;
  province: string;
  postalCode: string;
  country: string;
}

interface AddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

function apiKey(): string {
  const key = process.env.GOOGLE_PLACES_API_KEY?.trim();
  if (!key) throw new PlacesNotConfiguredError();
  return key;
}

/** ISO 3166-1 alpha-2 codes that results are limited to (PLACES_REGION_CODES, default "ca"). */
export function regionCodes(): string[] {
  const raw = process.env.PLACES_REGION_CODES ?? 'ca';
  return raw
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter((c) => /^[a-z]{2}$/.test(c))
    .slice(0, 15);
}

async function callPlaces(path: string, init: RequestInit & { fieldMask?: string }): Promise<unknown> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-Goog-Api-Key': apiKey(),
  };
  if (init.fieldMask) headers['X-Goog-FieldMask'] = init.fieldMask;

  let res: Response;
  try {
    res = await fetch(`${PLACES_BASE}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw new PlacesUpstreamError(timedOut ? 'Place search timed out' : 'Place search unavailable', 502);
  }

  if (res.status === 404) throw new PlacesUpstreamError('Place not found', 404);
  if (res.status === 429) throw new PlacesUpstreamError('Place search is busy, try again shortly', 429);
  if (!res.ok) {
    // Google's error body can echo request details; keep it out of the response and logs.
    throw new PlacesUpstreamError(`Place search failed (${res.status})`, 502);
  }
  return res.json();
}

export async function autocompletePlaces(params: {
  input: string;
  sessionToken: string;
  bias?: { latitude: number; longitude: number } | undefined;
}): Promise<PlaceSuggestion[]> {
  const body: Record<string, unknown> = {
    input: params.input,
    sessionToken: params.sessionToken,
    languageCode: 'en',
  };
  const regions = regionCodes();
  if (regions.length) body.includedRegionCodes = regions;
  if (params.bias) {
    body.locationBias = { circle: { center: params.bias, radius: 50_000 } };
  }

  const data = (await callPlaces('/places:autocomplete', {
    method: 'POST',
    body: JSON.stringify(body),
  })) as {
    suggestions?: Array<{
      placePrediction?: {
        placeId?: string;
        text?: { text?: string };
        structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
      };
    }>;
  };

  return (data.suggestions ?? []).flatMap((s) => {
    const p = s.placePrediction;
    if (!p?.placeId || !PLACE_ID_PATTERN.test(p.placeId)) return [];
    const description = p.text?.text ?? '';
    return [
      {
        placeId: p.placeId,
        primaryText: p.structuredFormat?.mainText?.text ?? description,
        secondaryText: p.structuredFormat?.secondaryText?.text ?? '',
        description,
      },
    ];
  });
}

function component(components: AddressComponent[], type: string, short = false): string {
  const c = components.find((x) => x.types?.includes(type));
  return (short ? c?.shortText : c?.longText) ?? '';
}

/** Splits Google's address components into the fields the store form uses. */
export function toPlaceDetails(raw: {
  id?: string;
  displayName?: { text?: string };
  formattedAddress?: string;
  location?: { latitude?: number; longitude?: number };
  addressComponents?: AddressComponent[];
}): PlaceDetails {
  const lat = raw.location?.latitude;
  const lng = raw.location?.longitude;
  if (!raw.id || typeof lat !== 'number' || typeof lng !== 'number') {
    throw new PlacesUpstreamError('Place has no location', 422);
  }
  const parts = raw.addressComponents ?? [];
  const street = [component(parts, 'street_number'), component(parts, 'route')].filter(Boolean).join(' ');
  const premise = component(parts, 'subpremise');

  return {
    placeId: raw.id,
    name: raw.displayName?.text ?? '',
    formattedAddress: raw.formattedAddress ?? '',
    latitude: Number(lat.toFixed(6)),
    longitude: Number(lng.toFixed(6)),
    address: premise && street ? `${street}, Unit ${premise}` : street || raw.formattedAddress?.split(',')[0] || '',
    city:
      component(parts, 'locality') ||
      component(parts, 'postal_town') ||
      component(parts, 'sublocality') ||
      component(parts, 'administrative_area_level_2'),
    province: component(parts, 'administrative_area_level_1', true),
    postalCode: component(parts, 'postal_code'),
    country: component(parts, 'country', true),
  };
}

export async function getPlaceDetails(placeId: string, sessionToken?: string): Promise<PlaceDetails> {
  if (!PLACE_ID_PATTERN.test(placeId)) throw new PlacesUpstreamError('Invalid place id', 400);
  const qs = new URLSearchParams({ languageCode: 'en' });
  if (sessionToken) qs.set('sessionToken', sessionToken);

  const data = await callPlaces(`/places/${placeId}?${qs.toString()}`, {
    method: 'GET',
    fieldMask: DETAILS_FIELD_MASK,
  });
  return toPlaceDetails(data as Parameters<typeof toPlaceDetails>[0]);
}

/** The town a point is in, as an address would name it. */
export interface Town {
  city: string;
  /** Two-letter province or state code. */
  province: string;
}

/**
 * The town in an address: the municipality, never the county, region or province. Places outside
 * a named locality (rural Ontario townships, say) carry the municipality one level up.
 */
export function townFrom(parts: AddressComponent[]): Town | null {
  const city = (
    component(parts, 'locality') ||
    component(parts, 'postal_town') ||
    component(parts, 'administrative_area_level_3') ||
    component(parts, 'sublocality')
  ).trim();
  const province = component(parts, 'administrative_area_level_1', true).trim();
  return city && province ? { city, province } : null;
}

/**
 * Turns a Canadian postal code into a point and the town it belongs to, for finding the nearest
 * city. Callers must not store the point. Returns null when Google finds nothing.
 */
export async function geocodePostalCode(
  postalCode: string,
): Promise<{ latitude: number; longitude: number; town: Town | null } | null> {
  const data = (await callPlaces('/places:searchText', {
    method: 'POST',
    fieldMask: 'places.location,places.addressComponents',
    body: JSON.stringify({
      textQuery: `${postalCode}, Canada`,
      regionCode: 'ca',
      languageCode: 'en',
      maxResultCount: 1,
    }),
  })) as {
    places?: Array<{ location?: { latitude?: number; longitude?: number }; addressComponents?: AddressComponent[] }>;
  };

  const place = data.places?.[0];
  const loc = place?.location;
  if (typeof loc?.latitude !== 'number' || typeof loc?.longitude !== 'number') return null;
  return { latitude: loc.latitude, longitude: loc.longitude, town: townFrom(place?.addressComponents ?? []) };
}

const TOWN_SEARCH_RADIUS_M = 10_000;
const TOWN_SEARCH_RESULTS = 5;

/**
 * The town a device is in, read from the addresses closest to it. Several are compared so one
 * odd listing, or one just across a town line, does not decide it; a tie goes to the closest.
 * The point is rounded to about 100 m first: Google needs the area, not the exact position.
 */
export async function townAt(latitude: number, longitude: number): Promise<Town | null> {
  const round = (degrees: number) => Number(degrees.toFixed(3));
  const data = (await callPlaces('/places:searchNearby', {
    method: 'POST',
    fieldMask: 'places.addressComponents',
    body: JSON.stringify({
      locationRestriction: {
        circle: { center: { latitude: round(latitude), longitude: round(longitude) }, radius: TOWN_SEARCH_RADIUS_M },
      },
      rankPreference: 'DISTANCE',
      languageCode: 'en',
      maxResultCount: TOWN_SEARCH_RESULTS,
    }),
  })) as { places?: Array<{ addressComponents?: AddressComponent[] }> };

  const votes = new Map<string, { town: Town; count: number }>();
  for (const place of data.places ?? []) {
    const town = townFrom(place.addressComponents ?? []);
    if (!town) continue;
    const key = `${town.city}|${town.province}`.toLowerCase();
    const seen = votes.get(key);
    if (seen) seen.count += 1;
    else votes.set(key, { town, count: 1 });
  }
  let best: { town: Town; count: number } | null = null;
  for (const vote of votes.values()) if (!best || vote.count > best.count) best = vote;
  return best?.town ?? null;
}
