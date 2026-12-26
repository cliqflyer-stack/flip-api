import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { cityId, listCities, nearestCity, normalizePostalCode } from '../services/locations.js';
import { listMapStores } from '../services/map-stores.js';
import { geocodePostalCode, PlacesNotConfiguredError, PlacesUpstreamError, townAt, type Town } from '../services/places.js';
import { SEARCH_RATE_LIMIT } from '../services/rate-limits.js';
import { sendError } from '../services/http-errors.js';

// Exactly one way to describe the place. Coordinates are only used for this request.
const resolveSchema = z.union([
  z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
    })
    .strict(),
  z.object({ postalCode: z.string().trim().min(1).max(12) }).strict(),
]);

const mapStoresQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(500).default(200),
    offset: z.coerce.number().int().min(0).default(0),
  })
  .strict();

export async function locationRoutes(fastify: FastifyInstance) {
  // Cities we have store locations in.
  fastify.get('/api/v1/locations/cities', async (_req, reply) => {
    const cities = await listCities();
    return reply.header('Cache-Control', 'public, max-age=300').send({ cities });
  });

  // Stores for the shopper map. Takes no location: the app works out distances on the device.
  fastify.get('/api/v1/locations/stores', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const parsed = mapStoresQuery.safeParse(req.query);
    if (!parsed.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', 'limit must be 1 to 500 and offset 0 or more.');
    }
    return reply.header('Cache-Control', 'public, max-age=60').send(await listMapStores(parsed.data));
  });

  // For a device location or a postal code: `place` is the town the shopper is in (null when it
  // can't be named), `city` the served city whose flyers they get. They differ when the town has
  // no stores of its own. Nothing is stored or logged.
  fastify.post('/api/v1/locations/resolve', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const parsed = resolveSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', 'Send either latitude and longitude, or a postal code.');
    }

    let point: { latitude: number; longitude: number };
    let town: Town | null = null;
    if ('postalCode' in parsed.data) {
      const postalCode = normalizePostalCode(parsed.data.postalCode);
      if (!postalCode) {
        return sendError(reply, 400, 'INVALID_POSTAL_CODE', 'Enter a valid Canadian postal code, like L3R 0G5.');
      }
      try {
        const found = await geocodePostalCode(postalCode);
        if (!found) {
          return sendError(reply, 422, 'POSTAL_CODE_NOT_FOUND', "We couldn't find that postal code.");
        }
        point = found;
        town = found.town;
      } catch (err) {
        if (err instanceof PlacesNotConfiguredError || err instanceof PlacesUpstreamError) {
          req.log.warn('Postal code lookup unavailable');
          return sendError(reply, 503, 'LOOKUP_UNAVAILABLE', 'Postal code lookup is unavailable right now. Pick a city instead.');
        }
        throw err;
      }
    } else {
      point = parsed.data;
      try {
        town = await townAt(point.latitude, point.longitude);
      } catch (err) {
        if (!(err instanceof PlacesNotConfiguredError || err instanceof PlacesUpstreamError)) throw err;
        // The town only labels the result, so flyers still work without it.
        req.log.warn('Town lookup unavailable');
      }
    }

    const place = town ? { name: `${town.city}, ${town.province}` } : null;
    const match = await nearestCity(point.latitude, point.longitude, town);
    if (!match) {
      return sendError(reply, 422, 'OUTSIDE_SERVICE_AREA', `We don't have flyers near ${place?.name ?? 'that location'} yet. Pick a city instead.`);
    }
    // The same town can be spelled two ways (Montreal, Montréal): use the name the city list shows.
    const sameTown = town && cityId(town.city, town.province) === match.city.id;
    return reply.header('Cache-Control', 'no-store').send({ ...match, place: sameTown ? { name: match.city.name } : place });
  });
}
