import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { requireAdmin } from '../services/auth.js';
import { PLACES_RATE_LIMIT } from '../services/rate-limits.js';
import {
  autocompletePlaces,
  getPlaceDetails,
  PLACE_ID_PATTERN,
  PlacesNotConfiguredError,
  PlacesUpstreamError,
  SESSION_TOKEN_PATTERN,
} from '../services/places.js';

const autocompleteQuery = z
  .object({
    q: z.string().trim().min(2).max(200),
    sessionToken: z.string().regex(SESSION_TOKEN_PATTERN),
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
  })
  .strict();

const detailsParams = z.object({ placeId: z.string().regex(PLACE_ID_PATTERN) }).strict();
const detailsQuery = z.object({ sessionToken: z.string().regex(SESSION_TOKEN_PATTERN).optional() }).strict();

function sendPlacesError(fastify: FastifyInstance, reply: FastifyReply, err: unknown) {
  if (err instanceof PlacesNotConfiguredError) {
    return reply.status(503).send({ error: err.message });
  }
  if (err instanceof PlacesUpstreamError) {
    if (err.status >= 500) fastify.log.warn({ status: err.status }, err.message);
    return reply.status(err.status).send({ error: err.message });
  }
  throw err;
}

/** Store-location search for the admin store form. Admin only: every call is billed by Google. */
export async function placesRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/v1/places/autocomplete',
    { config: { rateLimit: PLACES_RATE_LIMIT }, preParsing: requireAdmin },
    async (req, reply) => {
      const parsed = autocompleteQuery.safeParse(req.query);
      if (!parsed.success) {
        return reply.status(400).send({ error: 'Invalid search', details: parsed.error.issues });
      }
      const { q, sessionToken, lat, lng } = parsed.data;
      try {
        const suggestions = await autocompletePlaces({
          input: q,
          sessionToken,
          bias: lat !== undefined && lng !== undefined ? { latitude: lat, longitude: lng } : undefined,
        });
        return reply.send({ suggestions });
      } catch (err) {
        return sendPlacesError(fastify, reply, err);
      }
    },
  );

  fastify.get(
    '/api/v1/places/:placeId',
    { config: { rateLimit: PLACES_RATE_LIMIT }, preParsing: requireAdmin },
    async (req, reply) => {
      const params = detailsParams.safeParse(req.params);
      const query = detailsQuery.safeParse(req.query);
      if (!params.success || !query.success) {
        return reply.status(400).send({ error: 'Invalid place' });
      }
      try {
        const place = await getPlaceDetails(params.data.placeId, query.data.sessionToken);
        return reply.send({ place });
      } catch (err) {
        return sendPlacesError(fastify, reply, err);
      }
    },
  );
}
