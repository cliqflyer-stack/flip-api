import { randomBytes } from 'crypto';
import { and, asc, desc, eq, gt, inArray, isNotNull, lt, lte, or, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { flyerExtractionJobs as jobs } from '../../db/schema.js';
import type { AiDeal } from './ai.js';
import type { ExtractionError } from './errors.js';
import type { ExtractedItem, OcrLine } from './types.js';

export type Job = typeof jobs.$inferSelect;

export const MAX_ATTEMPTS = 3;
const LEASE_MS = 5 * 60_000;
const BACKOFF_MS = [15_000, 60_000];

const lease = () => new Date(Date.now() + LEASE_MS);
/** Only the worker holding the current attempt may write its result. */
const owned = (job: Job) => and(eq(jobs.id, job.id), eq(jobs.attempts, job.attempts), eq(jobs.status, 'processing'));

export async function findActiveJob(flyerId: string): Promise<Job | undefined> {
  const [job] = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.flyerId, flyerId), inArray(jobs.status, ['queued', 'processing'])));
  return job;
}

/** Returns the flyer's running job if there is one, otherwise queues a new one. */
export async function enqueueJob(input: { flyerId: string; imageUrl: string; autoApply: boolean }) {
  const id = `ex_${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
  // The partial unique index makes this safe against concurrent requests.
  // Queue times use the app clock throughout, so database clock skew cannot delay a job.
  const [created] = await db
    .insert(jobs)
    .values({ id, availableAt: new Date(), ...input })
    .onConflictDoNothing()
    .returning();
  if (created) return { job: created, created: true };
  const active = await findActiveJob(input.flyerId);
  if (!active) throw new Error('Could not queue the extraction job');
  return { job: active, created: false };
}

export async function getJob(id: string): Promise<Job | undefined> {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
  return job;
}

export async function getLatestJob(flyerId: string): Promise<Job | undefined> {
  const [job] = await db.select().from(jobs).where(eq(jobs.flyerId, flyerId)).orderBy(desc(jobs.createdAt)).limit(1);
  return job;
}

/** Takes the oldest runnable job, including one whose worker died. Safe across instances. */
export async function claimJob(): Promise<Job | undefined> {
  return db.transaction(async (tx) => {
    const now = new Date();
    await tx
      .update(jobs)
      .set({ status: 'failed', errorCode: 'WORKER_LOST', errorMessage: 'Processing was interrupted too many times', updatedAt: now })
      .where(and(eq(jobs.status, 'processing'), lt(jobs.lockedUntil, now), sql`${jobs.attempts} >= ${MAX_ATTEMPTS}`));
    const [next] = await tx
      .select()
      .from(jobs)
      .where(
        or(
          and(eq(jobs.status, 'queued'), lte(jobs.availableAt, now)),
          and(eq(jobs.status, 'processing'), lt(jobs.lockedUntil, now)),
        ),
      )
      .orderBy(asc(jobs.createdAt))
      .limit(1)
      .for('update', { skipLocked: true });
    if (!next) return undefined;
    const [claimed] = await tx
      .update(jobs)
      .set({ status: 'processing', attempts: next.attempts + 1, lockedUntil: lease(), updatedAt: now })
      .where(eq(jobs.id, next.id))
      .returning();
    return claimed;
  });
}

/** When the worker next has something to do, or null if the queue is empty. */
export async function nextRunAt(): Promise<Date | null> {
  const open = await db.select().from(jobs).where(inArray(jobs.status, ['queued', 'processing']));
  const times = open.map((j) => (j.status === 'queued' ? j.availableAt : (j.lockedUntil ?? new Date())).getTime());
  return times.length ? new Date(Math.min(...times)) : null;
}

export async function recordBilledPage(job: Job): Promise<void> {
  await db
    .update(jobs)
    .set({ pagesBilled: sql`${jobs.pagesBilled} + 1`, lockedUntil: lease(), updatedAt: new Date() })
    .where(owned(job));
}

export async function pagesBilledLastDay(): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${jobs.pagesBilled}), 0)` })
    .from(jobs)
    .where(gt(jobs.updatedAt, new Date(Date.now() - 24 * 60 * 60_000)));
  return Number(row?.total ?? 0);
}

export async function findCachedText(imageHash: string): Promise<OcrLine[] | null> {
  const [row] = await db
    .select({ ocrLines: jobs.ocrLines })
    .from(jobs)
    .where(and(eq(jobs.imageHash, imageHash), isNotNull(jobs.ocrLines)))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  return row?.ocrLines ?? null;
}

export async function saveText(job: Job, imageHash: string, ocrLines: OcrLine[]): Promise<void> {
  await db.update(jobs).set({ imageHash, ocrLines, lockedUntil: lease(), updatedAt: new Date() }).where(owned(job));
}

export async function findCachedDeals(imageHash: string, engine: string): Promise<AiDeal[] | null> {
  const [row] = await db
    .select({ aiDeals: jobs.aiDeals })
    .from(jobs)
    .where(and(eq(jobs.imageHash, imageHash), eq(jobs.aiEngine, engine), isNotNull(jobs.aiDeals)))
    .orderBy(desc(jobs.createdAt))
    .limit(1);
  return row?.aiDeals ?? null;
}

export async function saveDeals(job: Job, imageHash: string, aiEngine: string, aiDeals: AiDeal[]): Promise<void> {
  await db
    .update(jobs)
    .set({ imageHash, aiEngine, aiDeals, lockedUntil: lease(), updatedAt: new Date() })
    .where(owned(job));
}

export async function completeJob(job: Job, items: ExtractedItem[], parserVersion: number): Promise<Job | undefined> {
  const [done] = await db
    .update(jobs)
    .set({ status: 'ready', items, parserVersion, lockedUntil: null, errorCode: null, errorMessage: null, updatedAt: new Date() })
    .where(owned(job))
    .returning();
  return done;
}

export async function failJob(job: Job, error: ExtractionError): Promise<void> {
  const retry = error.retryable && job.attempts < MAX_ATTEMPTS;
  await db
    .update(jobs)
    .set({
      status: retry ? 'queued' : 'failed',
      availableAt: new Date(Date.now() + (retry ? BACKOFF_MS[job.attempts - 1]! : 0)),
      lockedUntil: null,
      errorCode: error.code,
      errorMessage: error.message,
      updatedAt: new Date(),
    })
    .where(owned(job));
}
