import { sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { storeLocations } from '../db/schema.js';

export interface City {
  /** Stable slug, e.g. `markham-on`. */
  id: string;
  /** Display name, e.g. `Markham, ON`. */
  name: string;
  storeCount: number;
}

interface CityWithCentre extends City {
  latitude: number | null;
  longitude: number | null;
}

/** Cities further than this from the point are treated as outside the service area. */
export const SERVICE_RADIUS_KM = 100;

/** Canadian postal code: no D, F, I, O, Q, U; W and Z never start one. */
const POSTAL_CODE = /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d$/i;

export function normalizePostalCode(input: string): string | null {
  const trimmed = input.trim();
  if (!POSTAL_CODE.test(trimmed)) return null;
  const compact = trimmed.replace(/[ -]/g, '').toUpperCase();
  return `${compact.slice(0, 3)} ${compact.slice(3)}`;
}

export function cityId(city: string, province: string): string {
  const slug = (v: string) =>
    v
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  return `${slug(city)}-${slug(province)}`;
}

/** Cities that have at least one store location, with the centre of their stores. */
async function loadCities(): Promise<CityWithCentre[]> {
  const rows = await db
    .select({
      city: storeLocations.city,
      province: storeLocations.province,
      storeCount: sql<number>`count(*)::int`,
      latitude: sql<number | null>`avg(${storeLocations.latitude})`,
      longitude: sql<number | null>`avg(${storeLocations.longitude})`,
    })
    .from(storeLocations)
    .groupBy(storeLocations.city, storeLocations.province);

  // "markham" and "Markham" are one city; merge by slug and keep the larger group's spelling.
  const byId = new Map<string, CityWithCentre & { weight: number; spellingCount: number }>();
  for (const r of rows) {
    const name = r.city.trim();
    if (!name) continue;
    const id = cityId(name, r.province);
    const prior = byId.get(id);
    const lat = r.latitude == null ? null : Number(r.latitude);
    const lng = r.longitude == null ? null : Number(r.longitude);
    if (!prior) {
      byId.set(id, {
        id,
        name: `${name}, ${r.province.toUpperCase()}`,
        storeCount: r.storeCount,
        latitude: lat,
        longitude: lng,
        weight: r.storeCount,
        spellingCount: r.storeCount,
      });
    } else {
      // The spelling used by more stores wins; on a tie prefer the capitalised one.
      const better =
        r.storeCount > prior.spellingCount ||
        (r.storeCount === prior.spellingCount && /^\p{Lu}/u.test(name) && !/^\p{Lu}/u.test(prior.name));
      if (better) {
        prior.name = `${name}, ${r.province.toUpperCase()}`;
        prior.spellingCount = r.storeCount;
      }
      const total = prior.storeCount + r.storeCount;
      if (lat != null && lng != null) {
        prior.latitude = prior.latitude == null ? lat : (prior.latitude * prior.weight + lat * r.storeCount) / total;
        prior.longitude = prior.longitude == null ? lng : (prior.longitude * prior.weight + lng * r.storeCount) / total;
      }
      prior.storeCount = total;
      prior.weight = total;
    }
  }
  return [...byId.values()].sort((a, b) => b.storeCount - a.storeCount || a.name.localeCompare(b.name));
}

export async function listCities(): Promise<City[]> {
  return (await loadCities()).map(({ id, name, storeCount }) => ({ id, name, storeCount }));
}

export async function findCity(id: string): Promise<City | undefined> {
  return (await listCities()).find((c) => c.id === id);
}

export function haversineKm(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(bLat - aLat);
  const dLng = rad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/**
 * The served city whose flyers suit a point, or null when none is within SERVICE_RADIUS_KM.
 * That is the shopper's own town when it has stores, otherwise the nearest city: distances run to
 * the centre of a city's stores, so near a town line the nearest one can be the neighbour.
 */
export async function nearestCity(
  latitude: number,
  longitude: number,
  town: { city: string; province: string } | null = null,
): Promise<{ city: City; distanceKm: number } | null> {
  const townId = town ? cityId(town.city, town.province) : null;
  let best: { city: CityWithCentre; distanceKm: number } | null = null;
  for (const c of await loadCities()) {
    if (c.latitude == null || c.longitude == null) continue;
    const distanceKm = haversineKm(latitude, longitude, c.latitude, c.longitude);
    if (distanceKm > SERVICE_RADIUS_KM) continue;
    if (c.id === townId) {
      best = { city: c, distanceKm };
      break;
    }
    if (!best || distanceKm < best.distanceKm) best = { city: c, distanceKm };
  }
  if (!best) return null;
  const { id, name, storeCount } = best.city;
  return { city: { id, name, storeCount }, distanceKm: Math.round(best.distanceKm) };
}
