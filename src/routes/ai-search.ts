import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AI_SEARCH_RATE_LIMIT } from '../services/rate-limits.js';
import { sendError } from '../services/http-errors.js';
import { searchShoppingList } from '../services/ai-search/search.js';

const bodySchema = z
  .object({
    query: z.string().trim().min(2).max(300),
    cityId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
    merchantId: z.string().min(1).max(100).optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
  })
  .strict()
  .refine((b) => (b.latitude == null) === (b.longitude == null), { message: 'Send both latitude and longitude' });

export async function aiSearchRoutes(fastify: FastifyInstance) {
  // Natural-language shopping search. Public like the other flyer reads; rate limited per IP.
  // The sentence is never logged: it can contain personal shopping habits.
  fastify.post('/api/v1/ai/search', { config: { rateLimit: AI_SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const parsed = bodySchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', 'Tell me what you are shopping for, in up to 300 characters.');
    }
    const result = await searchShoppingList(parsed.data);
    req.log.info({ engine: result.engine, items: result.items.length, found: result.matches.length }, 'ai search');
    return reply.header('Cache-Control', 'no-store').send(result);
  });
}
