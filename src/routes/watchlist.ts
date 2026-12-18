import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../services/auth.js';
import { sendError } from '../services/http-errors.js';
import { PRODUCT_ID_RE } from '../services/list-products.js';
import { addWatch, getWatchlist, MAX_WATCHES, removeWatch, setNotify } from '../services/price-watch/watchlist.js';
import { LIST_RATE_LIMIT } from '../services/rate-limits.js';

const addSchema = z.object({ productId: z.string().regex(PRODUCT_ID_RE, 'Invalid product id') }).strict();
const paramsSchema = z.object({ id: z.string().regex(PRODUCT_ID_RE, 'Invalid id') }).strict();
const patchSchema = z.object({ notify: z.boolean() }).strict();

const invalid = (reply: FastifyReply, error: z.ZodError) =>
  sendError(reply, 400, 'VALIDATION_ERROR', error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));

const ADD_ERRORS = {
  unknown_product: [404, 'PRODUCT_NOT_FOUND', 'This product is no longer available.'],
  no_price: [422, 'PRODUCT_HAS_NO_PRICE', "This flyer doesn't show a price, so there is nothing to compare later."],
  watchlist_full: [409, 'WATCHLIST_FULL', `You can watch up to ${MAX_WATCHES} products. Remove one first.`],
} as const;

const guarded = { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } };

export async function watchlistRoutes(fastify: FastifyInstance) {
  fastify.get('/api/v1/me/watchlist', guarded, async (req) => ({ items: await getWatchlist(req.userId) }));

  fastify.post('/api/v1/me/watchlist', guarded, async (req, reply) => {
    const body = addSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    const result = await addWatch(req.userId, body.data.productId);
    if (!result.ok) {
      const [status, code, message] = ADD_ERRORS[result.reason];
      return sendError(reply, status, code, message);
    }
    return reply.status(result.created ? 201 : 200).send({ item: result.item });
  });

  fastify.patch('/api/v1/me/watchlist/:id', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    const body = patchSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    const item = await setNotify(req.userId, params.data.id, body.data.notify);
    return item ? reply.send({ item }) : sendError(reply, 404, 'WATCH_NOT_FOUND', 'You are not watching this product.');
  });

  fastify.delete('/api/v1/me/watchlist/:id', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    await removeWatch(req.userId, params.data.id);
    return reply.status(204).send();
  });
}
