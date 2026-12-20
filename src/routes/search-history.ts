/** The signed-in shopper's SwippeAI searches. Queries are personal: they are never logged. */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../services/auth.js';
import { sendError } from '../services/http-errors.js';
import { PRODUCT_ID_RE } from '../services/list-products.js';
import { LIST_RATE_LIMIT } from '../services/rate-limits.js';
import {
  clearSearchHistory,
  getSearchHistory,
  MAX_SEARCHES,
  MAX_SEARCH_PRODUCTS,
  removeSearch,
  saveSearches,
} from '../services/search-history.js';

const id = z.string().uuid();
const paramsSchema = z.object({ id }).strict();
const saveSchema = z
  .object({
    searches: z
      .array(
        z
          .object({
            id,
            // Postgres cannot store a NUL character.
            query: z.string().trim().min(1).max(300).refine((q) => !q.includes('\0'), 'Invalid text'),
            searchedAt: z.string().datetime({ offset: true }),
            productIds: z.array(z.string().regex(PRODUCT_ID_RE, 'Invalid product id')).max(MAX_SEARCH_PRODUCTS),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_SEARCHES),
  })
  .strict();

const invalid = (reply: FastifyReply, error: z.ZodError) =>
  sendError(reply, 400, 'VALIDATION_ERROR', error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));

const guarded = { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } };
const PATH = '/api/v1/me/search-history';

export async function searchHistoryRoutes(fastify: FastifyInstance) {
  // Never longer than MAX_SEARCHES, so there are no pages.
  fastify.get(PATH, guarded, async (req, reply) =>
    reply.header('Cache-Control', 'no-store').send({ searches: await getSearchHistory(req.userId) }),
  );

  // One search, or all those made while signed out or offline.
  fastify.post(PATH, guarded, async (req, reply) => {
    const body = saveSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    await saveSearches(
      req.userId,
      body.data.searches.map((s) => ({ ...s, searchedAt: new Date(s.searchedAt) })),
    );
    return reply.status(204).send();
  });

  fastify.delete(PATH, guarded, async (req, reply) => {
    await clearSearchHistory(req.userId);
    return reply.status(204).send();
  });

  fastify.delete(`${PATH}/:id`, guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    await removeSearch(req.userId, params.data.id);
    return reply.status(204).send();
  });
}
