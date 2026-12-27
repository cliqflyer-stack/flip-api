/** Words on the watch list, and today's deals for them. */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../services/auth.js';
import { sendError } from '../services/http-errors.js';
import { PRODUCT_ID_RE } from '../services/list-products.js';
import { LIST_RATE_LIMIT, SEARCH_RATE_LIMIT } from '../services/rate-limits.js';
import { dealsForWords } from '../services/watch-words/deals.js';
import { WATCH_SORTS } from '../services/watch-words/match.js';
import {
  addWord,
  getWords,
  MAX_WORDS,
  mergeWords,
  removeWord,
  updateWord,
  type WordRefusal,
} from '../services/watch-words/words.js';

export const cents = z.number().int().min(0).max(100_000_000);
const id = z.string().regex(PRODUCT_ID_RE, 'Invalid id');
const word = z.string().trim().min(2).max(80);
const sort = z.enum(WATCH_SORTS);

const settings = {
  word,
  minCents: cents.nullable().default(null),
  maxCents: cents.nullable().default(null),
  favoritesOnly: z.boolean().default(false),
  sort: sort.default('price'),
};
const inOrder = ({ minCents, maxCents }: { minCents: number | null; maxCents: number | null }) =>
  minCents === null || maxCents === null || minCents <= maxCents;
const RANGE = { message: 'The lowest price must not be above the highest', path: ['minCents'] };

const addSchema = z.object(settings).strict().refine(inOrder, RANGE);
const patchSchema = z
  .object({
    word: word.optional(),
    minCents: cents.nullable().optional(),
    maxCents: cents.nullable().optional(),
    favoritesOnly: z.boolean().optional(),
    sort: sort.optional(),
  })
  .strict()
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'Nothing to change');
const paramsSchema = z.object({ id }).strict();
const mergeSchema = z
  .object({
    words: z
      .array(z.object({ ...settings, id, addedAt: z.string().datetime() }).strict().refine(inOrder, RANGE))
      .max(MAX_WORDS),
  })
  .strict();
const dealsSchema = z
  .object({
    words: z.array(z.object({ ...settings, id }).strict().refine(inOrder, RANGE)).max(MAX_WORDS),
    cityId: z.string().regex(/^[a-z0-9-]{1,80}$/).optional(),
    favoriteIds: z.array(id).max(200).default([]),
  })
  .strict();

const invalid = (reply: FastifyReply, error: z.ZodError) =>
  sendError(reply, 400, 'VALIDATION_ERROR', error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));

const REFUSALS: Record<WordRefusal, [status: number, code: string, message: string]> = {
  no_words: [422, 'WORD_NOT_SEARCHABLE', 'Type the name of a product, such as milk.'],
  already_watched: [409, 'WORD_ALREADY_WATCHED', 'You are already watching this word.'],
  words_full: [409, 'WATCH_WORDS_FULL', `You can watch up to ${MAX_WORDS} words. Remove one first.`],
  not_found: [404, 'WATCH_WORD_NOT_FOUND', 'You are not watching this word.'],
  bad_range: [422, 'INVALID_PRICE_RANGE', 'The lowest price must not be above the highest.'],
};
const refuse = (reply: FastifyReply, reason: WordRefusal) => sendError(reply, ...REFUSALS[reason]);

const guarded = { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } };

export async function watchWordRoutes(fastify: FastifyInstance) {
  fastify.get('/api/v1/me/watch-words', guarded, async (req) => ({ words: await getWords(req.userId) }));

  fastify.post('/api/v1/me/watch-words', guarded, async (req, reply) => {
    const body = addSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    const result = await addWord(req.userId, body.data);
    return result.ok ? reply.status(201).send({ word: result.word }) : refuse(reply, result.reason);
  });

  fastify.patch('/api/v1/me/watch-words/:id', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    const body = patchSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    const result = await updateWord(req.userId, params.data.id, body.data);
    return result.ok ? reply.send({ word: result.word }) : refuse(reply, result.reason);
  });

  fastify.delete('/api/v1/me/watch-words/:id', guarded, async (req, reply) => {
    const params = paramsSchema.safeParse(req.params);
    if (!params.success) return invalid(reply, params.error);
    await removeWord(req.userId, params.data.id);
    return reply.status(204).send();
  });

  fastify.post('/api/v1/me/watch-words/merge', guarded, async (req, reply) => {
    const body = mergeSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    const { skipped } = await mergeWords(req.userId, body.data.words);
    return reply.send({ words: await getWords(req.userId), skipped });
  });

  // Public, and nothing is stored: these are deals anyone can find. POST keeps the words and the
  // favourite stores out of URLs and logs.
  fastify.post('/api/v1/watch-words/deals', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const body = dealsSchema.safeParse(req.body);
    if (!body.success) return invalid(reply, body.error);
    return reply.header('Cache-Control', 'no-store').send({ words: await dealsForWords(body.data) });
  });
}
