import { createHash } from 'crypto';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '../../db/index.js';
import { products } from '../../db/schema.js';
import { applyExtraction, selectionFromItem } from './apply.js';
import { ExtractionError } from './errors.js';
import { loadUploadedImage, prepareImage } from './image.js';
import * as queue from './jobs.js';
import { matchProducts } from './matching.js';
import { PARSER_VERSION } from './parser.js';
import { readItems, type Readers } from './reader.js';

/** Runs one claimed job to completion. Never throws for job-level failures. */
export async function processJob(job: queue.Job, log: FastifyBaseLogger, readers?: Readers): Promise<void> {
  try {
    const source = await loadUploadedImage(job.imageUrl);
    const imageHash = createHash('sha256').update(source).digest('hex');
    const image = await prepareImage(source);

    const existing = await db.select().from(products).where(eq(products.flyerId, job.flyerId));
    const knownBrands = [...new Set(existing.map((p) => p.brand))];
    const items = matchProducts(await readItems(job, imageHash, image, knownBrands, readers), existing);
    const done = await queue.completeJob(job, items, PARSER_VERSION);
    if (!done) return;
    log.info({ jobId: job.id, items: items.length }, 'flyer extraction finished');

    const confident = items.filter((i) => !i.needsReview);
    if (done.autoApply && confident.length > 0) {
      // A failed auto-apply leaves the results ready for manual review.
      await applyExtraction(done, confident.map(selectionFromItem), { onlyIfEmpty: true }).catch((err) =>
        log.error({ err, jobId: job.id }, 'flyer extraction auto-apply failed'),
      );
    }
  } catch (err) {
    const failure =
      err instanceof ExtractionError
        ? err
        : new ExtractionError('EXTRACTION_FAILED', 'Flyer processing failed unexpectedly', { retryable: true });
    log.warn({ err, jobId: job.id, code: failure.code, attempt: job.attempts }, 'flyer extraction failed');
    await queue.failJob(job, failure);
  }
}
