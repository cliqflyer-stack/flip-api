import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db } from '../db/index.js';
import { flyers } from '../db/schema.js';
import { requireAdmin } from '../services/auth.js';
import { applyExtraction } from '../services/extraction/apply.js';
import { ExtractionError } from '../services/extraction/errors.js';
import { toUploadRef } from '../services/extraction/image.js';
import { enqueueJob, getJob, getLatestJob, type Job } from '../services/extraction/jobs.js';
import { extractionWorker } from '../services/extraction/worker.js';
import { UPLOAD_RATE_LIMIT } from '../services/rate-limits.js';

const idParams = z.object({ id: z.string().min(1).max(100) });
const startSchema = z.object({ autoApply: z.boolean().default(false) }).strict();

const price = z.number().positive().max(99_999);
const applySchema = z
  .object({
    replaceExisting: z.boolean().default(false),
    items: z
      .array(
        z
          .object({
            // null: a region the admin drew by hand rather than one the reader found.
            itemId: z.string().min(1).max(20).nullable(),
            name: z.string().trim().min(1).max(200),
            brand: z.string().max(100).default(''),
            description: z.string().max(500).default(''),
            category: z.string().min(1).max(80).default('General'),
            unit: z.string().min(1).max(40).default('each'),
            offerPrice: price.nullable(),
            regularPrice: price.nullable().default(null),
            productId: z.string().max(100).nullable().default(null),
            box: z
              .object({
                x: z.number().min(0).max(1),
                y: z.number().min(0).max(1),
                width: z.number().positive().max(1),
                height: z.number().positive().max(1),
              })
              .strict(),
          })
          .strict(),
      )
      .min(1)
      .max(300),
  })
  .strict();

/** The OCR cache and queue bookkeeping stay on the server. */
export function toJobView(job: Job) {
  const { id, flyerId, status, autoApply, imageUrl, items, attempts, pagesBilled, errorCode, errorMessage, createdAt, updatedAt } = job;
  return { id, flyerId, status, autoApply, imageUrl, items, attempts, pagesBilled, errorCode, errorMessage, createdAt, updatedAt };
}

const sendError = (req: FastifyRequest, reply: FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message, requestId: req.id } });

const guarded = (handler: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
  async (req: FastifyRequest, reply: FastifyReply) => {
    try {
      return await handler(req, reply);
    } catch (err) {
      if (err instanceof z.ZodError) {
        const issue = err.issues[0];
        return sendError(req, reply, 400, 'VALIDATION_ERROR', `${issue?.path.join('.') || 'request'}: ${issue?.message}`);
      }
      if (err instanceof ExtractionError) {
        return sendError(req, reply, err.options.status ?? 500, err.code, err.message);
      }
      req.log.error({ err }, 'flyer extraction request failed');
      return sendError(req, reply, 500, 'INTERNAL_ERROR', 'Something went wrong');
    }
  };

export async function extractionRoutes(fastify: FastifyInstance) {
  const admin = { preParsing: requireAdmin };
  const limited = { preParsing: requireAdmin, config: { rateLimit: UPLOAD_RATE_LIMIT } };

  // Queue a flyer for parsing; poll the returned job for the result.
  fastify.post('/api/v1/flyers/:id/extractions', limited, guarded(async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const { autoApply } = startSchema.parse(req.body ?? {});
    const flyer = await db.query.flyers.findFirst({ where: eq(flyers.id, id) });
    if (!flyer) throw new ExtractionError('FLYER_NOT_FOUND', 'Flyer not found', { status: 404 });
    if (!toUploadRef(flyer.flyerImageUrl)) {
      throw new ExtractionError('FLYER_IMAGE_NOT_FOUND', 'The flyer image must be an uploaded file', { status: 422 });
    }
    const { job } = await enqueueJob({ flyerId: id, imageUrl: flyer.flyerImageUrl, autoApply });
    extractionWorker.wake();
    return reply.status(202).send({ job: toJobView(job) });
  }));

  fastify.get('/api/v1/flyers/:id/extractions/latest', admin, guarded(async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const job = await getLatestJob(id);
    return reply.send({ job: job ? toJobView(job) : null });
  }));

  fastify.get('/api/v1/flyer-extractions/:id', admin, guarded(async (req, reply) => {
    const job = await getJob(idParams.parse(req.params).id);
    if (!job) throw new ExtractionError('EXTRACTION_NOT_FOUND', 'Extraction not found', { status: 404 });
    return reply.send({ job: toJobView(job) });
  }));

  fastify.post('/api/v1/flyer-extractions/:id/apply', limited, guarded(async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const { items, replaceExisting } = applySchema.parse(req.body);
    const job = await getJob(id);
    if (!job) throw new ExtractionError('EXTRACTION_NOT_FOUND', 'Extraction not found', { status: 404 });
    return reply.send(await applyExtraction(job, items, { replaceExisting }));
  }));
}
