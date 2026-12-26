import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { DEAL_SORTS, findDeal, searchDeals } from '../services/deal-search.js';
import { sendError } from '../services/http-errors.js';
import { PRODUCT_ID_RE } from '../services/list-products.js';
import { SEARCH_RATE_LIMIT } from '../services/rate-limits.js';
import { cents } from './watch-words.js';

const id = z.string().regex(PRODUCT_ID_RE);

/** Favourite stores can be sent as a filter, so this follows how many somebody may have. */
const MAX_STORES = 200;

const searchSchema = z
  .object({
    query: z.string().trim().min(2).max(80),
    cityId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
    merchantIds: z.array(id).max(MAX_STORES).optional(),
    firstMerchantIds: z.array(id).max(MAX_STORES).optional(),
    wholeWords: z.boolean().optional(),
    minCents: cents.nullish(),
    maxCents: cents.nullish(),
    onSale: z.boolean().optional(),
    sort: z.enum(DEAL_SORTS).default('relevance'),
    limit: z.number().int().min(1).max(50).default(20),
    offset: z.number().int().min(0).max(1000).default(0),
  })
  .strict();

const paramsSchema = z.object({ productId: id }).strict();
const offerQuery = z.object({ flyerId: id.optional() }).strict();

export async function offerRoutes(fastify: FastifyInstance) {
  // Deal results. POST keeps what people type out of URLs and access logs.
  fastify.post('/api/v1/search/offers', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const parsed = searchSchema.safeParse(req.body);
    if (!parsed.success) {
      const badQuery = parsed.error.issues.some((issue) => issue.path[0] === 'query');
      return badQuery
        ? sendError(reply, 400, 'INVALID_SEARCH', 'Search for 2 to 80 characters.')
        : sendError(reply, 400, 'VALIDATION_ERROR', 'Those search filters are not valid.');
    }
    return reply.header('Cache-Control', 'no-store').send(await searchDeals(parsed.data));
  });

  // Deal details. Public, like the flyer the product is on.
  fastify.get('/api/v1/offers/:productId', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    const query = offerQuery.safeParse(req.query);
    if (!params.success || !query.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', 'That product or flyer id is not valid.');
    }
    const offer = await findDeal(params.data.productId, query.data.flyerId);
    if (!offer) return sendError(reply, 404, 'OFFER_NOT_FOUND', 'This deal is no longer available.');
    return reply.header('Cache-Control', 'public, max-age=60').send({ offer });
  });
}
