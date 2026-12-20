/** The signed-in shopper's list, plus a public price lookup for lists kept on a device. */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../services/auth.js';
import { sendError } from '../services/http-errors.js';
import { PRODUCT_ID_RE } from '../services/list-products.js';
import { LIST_RATE_LIMIT, SEARCH_RATE_LIMIT } from '../services/rate-limits.js';
import {
  CUSTOM_ID_RE,
  getList,
  MAX_CUSTOM_NAME,
  MAX_LIST_ITEMS,
  MAX_QUANTITY,
  mergeList,
  previewProducts,
  putCustomItem,
  putItem,
  type PutResult,
  removeItem,
  updateItem,
} from '../services/shopping-list.js';

const productId = z.string().regex(PRODUCT_ID_RE, 'Invalid product id');
const quantity = z.number().int().min(1).max(MAX_QUANTITY);
const source = z.enum(['flyer', 'ai']);

const customId = z.string().regex(CUSTOM_ID_RE, 'Invalid item id');
/** One line of text: line breaks and runs of spaces become single spaces. */
const customName = z
  .string()
  .max(1000)
  .transform((text) => text.replace(/[\s\p{Cc}]+/gu, ' ').trim())
  .pipe(z.string().min(1, 'Type a name').max(MAX_CUSTOM_NAME));
const merchantId = z.string().min(1).max(100).nullable();

const paramsSchema = z.object({ productId }).strict();
const putSchema = z.object({ quantity: quantity.optional(), source: source.optional() }).strict();
const customParamsSchema = z.object({ itemId: customId }).strict();
const putCustomSchema = z.object({ name: customName, merchantId, quantity: quantity.optional() }).strict();
const patchSchema = z
  .object({ quantity: quantity.optional(), completed: z.boolean().optional() })
  .strict()
  .refine((body) => body.quantity !== undefined || body.completed !== undefined, 'Nothing to change');
const mergeSchema = z
  .object({
    items: z
      .array(
        z.discriminatedUnion('source', [
          z.object({ productId, quantity, completed: z.boolean(), source }).strict(),
          z
            .object({
              productId: customId,
              quantity,
              completed: z.boolean(),
              source: z.literal('custom'),
              name: customName,
              merchantId,
            })
            .strict(),
        ]),
      )
      .max(MAX_LIST_ITEMS),
  })
  .strict();
const previewSchema = z.object({ productIds: z.array(productId).max(MAX_LIST_ITEMS) }).strict();

const invalid = (reply: FastifyReply, error: z.ZodError) =>
  sendError(reply, 400, 'VALIDATION_ERROR', error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));

function sendPut(reply: FastifyReply, result: PutResult) {
  if (result.ok) return reply.send({ item: result.item });
  return result.reason === 'list_full'
    ? sendError(reply, 409, 'LIST_FULL', `Your list is full (${MAX_LIST_ITEMS} items). Remove something first.`)
    : sendError(reply, 404, 'PRODUCT_NOT_FOUND', 'This product is no longer available.');
}

const guarded = { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } };

export async function shoppingListRoutes(fastify: FastifyInstance) {
  fastify.get('/api/v1/me/list', guarded, async (req) => ({ items: await getList(req.userId) }));

  fastify.put('/api/v1/me/list/:productId', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    const body = putSchema.safeParse(req.body ?? {});
    if (!body.success) return invalid(reply, body.error);

    return sendPut(reply, await putItem(req.userId, params.data.productId, body.data));
  });

  // Something typed in. It is changed and removed like any other item, through the routes below.
  fastify.put('/api/v1/me/list/custom/:itemId', guarded, async (req, reply) => {
    const params = customParamsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    const body = putCustomSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);

    return sendPut(reply, await putCustomItem(req.userId, params.data.itemId, body.data));
  });

  fastify.patch('/api/v1/me/list/:productId', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    const body = patchSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);

    const item = await updateItem(req.userId, params.data.productId, body.data);
    return item ? reply.send({ item }) : sendError(reply, 404, 'ITEM_NOT_FOUND', 'This item is not on your list.');
  });

  fastify.delete('/api/v1/me/list/:productId', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    await removeItem(req.userId, params.data.productId);
    return reply.status(204).send();
  });

  fastify.post('/api/v1/me/list/merge', guarded, async (req, reply) => {
    const body = mergeSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    const { skipped } = await mergeList(req.userId, body.data.items);
    return reply.send({ items: await getList(req.userId), skipped });
  });

  // Public: the same product details anyone can read on a flyer.
  fastify.post('/api/v1/list/preview', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const body = previewSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    return reply.send({ products: await previewProducts(body.data.productIds) });
  });
}
