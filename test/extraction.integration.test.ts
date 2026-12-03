/**
 * Queue and apply behaviour against a real Postgres. Needs a throwaway local database
 * with the schema pushed: TEST_DATABASE_URL=postgresql://u:p@localhost:5432/db
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { eq, sql } from 'drizzle-orm';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { OcrLine } from '../src/services/extraction/types.js';

const url = process.env.TEST_DATABASE_URL ?? '';
const local = /^postgres(ql)?:\/\/[^@/?]+@(localhost|127\.0\.0\.1)(:\d+)?\/\w+$/.test(url);
if (local) process.env.DATABASE_URL = url;

describe.skipIf(!local)('extraction queue (Postgres)', async () => {
  // Imported lazily so DATABASE_URL is set first and nothing connects when skipped.
  const { db, pool } = local ? await import('../src/db/index.js') : ({} as typeof import('../src/db/index.js'));
  const schema = await import('../src/db/schema.js');
  const queue = local ? await import('../src/services/extraction/jobs.js') : ({} as typeof import('../src/services/extraction/jobs.js'));
  const { processJob } = local ? await import('../src/services/extraction/process.js') : ({} as typeof import('../src/services/extraction/process.js'));
  const { applyExtraction, selectionFromItem } = local ? await import('../src/services/extraction/apply.js') : ({} as typeof import('../src/services/extraction/apply.js'));
  const { ExtractionError } = await import('../src/services/extraction/errors.js');
  const { flyers, merchants, products, hotspots, flyerExtractionJobs } = schema;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-int-'));
  const log = { info() {}, warn() {}, error() {} } as never;
  const line = (text: string, y: number, height: number): OcrLine => ({
    text,
    confidence: 0.98,
    box: { x: 0.1, y, width: 0.3, height },
    words: [],
  });
  let calls = 0;
  const detect = async () => {
    calls++;
    return [line('Honeycrisp Apples', 0.2, 0.025), line('$4.99', 0.24, 0.05)];
  };

  let aiCalls = 0;
  const detectAi = async () => {
    aiCalls++;
    return [{ n: 'Bananas', b: '', s: 'lb', t: '', p: 0.69, box: { x: 0.1, y: 0.1, width: 0.3, height: 0.2 } }];
  };
  const unavailable = async (): Promise<OcrLine[]> => {
    throw new ExtractionError('OCR_NOT_SUBSCRIBED', 'no Textract');
  };

  const run = async (autoApply = false, detectFn = detect) => {
    await queue.enqueueJob({ flyerId: 'f_int', imageUrl: '/uploads/f.png', autoApply });
    const job = (await queue.claimJob())!;
    await processJob(job, log, { text: detectFn, ai: detectAi });
    return (await queue.getJob(job.id))!;
  };
  const count = async () => ({
    products: (await db.select().from(products).where(eq(products.flyerId, 'f_int'))).length,
    hotspots: (await db.select().from(hotspots).where(eq(hotspots.flyerId, 'f_int'))).length,
  });

  beforeAll(async () => {
    process.env.UPLOAD_DIR = dir;
    delete process.env.S3_BUCKET;
    await sharp({ create: { width: 600, height: 900, channels: 3, background: '#fff' } }).png().toFile(path.join(dir, 'f.png'));
  });
  beforeEach(async () => {
    calls = 0;
    aiCalls = 0;
    delete process.env.TEXTRACT_DAILY_PAGE_LIMIT;
    delete process.env.GEMINI_API_KEY;
    delete process.env.FLYER_READER;
    delete process.env.FLYER_AI_AUTO_APPLY;
    await db.execute(sql`delete from merchants where id = 'm_int'`);
    await db.insert(merchants).values({ id: 'm_int', name: 'Test', slug: 'm-int' });
    await db.insert(flyers).values({ id: 'f_int', merchantId: 'm_int', title: 'T', flyerImageUrl: '/uploads/f.png' });
  });
  afterAll(async () => {
    await db.execute(sql`delete from merchants where id = 'm_int'`);
    await pool.end();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps one active job per flyer and hands it to one worker', async () => {
    const request = { flyerId: 'f_int', imageUrl: '/uploads/f.png', autoApply: false };
    const [a, b] = await Promise.all([queue.enqueueJob(request), queue.enqueueJob(request)]);
    expect(a.job.id).toBe(b.job.id);
    const claims = await Promise.all([queue.claimJob(), queue.claimJob()]);
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('parses without writing products, then applies idempotently', async () => {
    const job = await run();
    expect(job).toMatchObject({ status: 'ready', pagesBilled: 1 });
    expect(job.items).toHaveLength(1);
    expect(await count()).toEqual({ products: 0, hotspots: 0 });

    const selections = job.items.map(selectionFromItem);
    expect(await applyExtraction(job, selections)).toEqual({ applied: 1, skipped: 0 });
    await applyExtraction((await queue.getJob(job.id))!, selections);
    expect(await count()).toEqual({ products: 1, hotspots: 1 });
    const [product] = await db.select().from(products).where(eq(products.flyerId, 'f_int'));
    expect(product).toMatchObject({ offerPrice: '4.99', regularPrice: '4.99' });
    expect(fs.existsSync(path.join(dir, product!.imageUrl.replace('/uploads/', '')))).toBe(true);
  });

  it('reuses the cached text instead of paying twice, without duplicating deals', async () => {
    const first = await run(true);
    expect(first.status).toBe('applied');
    const second = await run(true);
    expect(calls).toBe(1);
    expect(second).toMatchObject({ pagesBilled: 0, status: 'ready' });
    expect(await count()).toEqual({ products: 1, hotspots: 1 });
    expect(await applyExtraction(second, second.items.map(selectionFromItem))).toEqual({ applied: 0, skipped: 1 });
  });

  it('refuses another flyer’s product and a replaced image, writing nothing', async () => {
    const job = await run();
    const selections = job.items.map(selectionFromItem);
    await expect(applyExtraction(job, [{ ...selections[0]!, productId: 'someone_else' }])).rejects.toMatchObject({ code: 'UNKNOWN_PRODUCT' });
    await db.update(flyers).set({ flyerImageUrl: '/uploads/new.png' }).where(eq(flyers.id, 'f_int'));
    await expect(applyExtraction(job, selections)).rejects.toMatchObject({ code: 'STALE_EXTRACTION' });
    expect(await count()).toEqual({ products: 0, hotspots: 0 });
  });

  it('backs off on a temporary failure and stops on a permanent one', async () => {
    const throttled = async (): Promise<OcrLine[]> => {
      throw new ExtractionError('OCR_FAILED', 'busy', { retryable: true });
    };
    const retry = await run(false, throttled);
    expect(retry).toMatchObject({ status: 'queued', attempts: 1, errorCode: 'OCR_FAILED' });
    expect(await queue.claimJob()).toBeUndefined();
    expect((await queue.nextRunAt())!.getTime()).toBeGreaterThan(Date.now());

    await db.delete(flyerExtractionJobs).where(eq(flyerExtractionJobs.id, retry.id));
    process.env.TEXTRACT_DAILY_PAGE_LIMIT = '0';
    expect(await run()).toMatchObject({ status: 'failed', errorCode: 'OCR_BUDGET_EXCEEDED' });
    expect(calls).toBe(0);
  });

  it('falls back to AI without Textract, caches the reply and waits for review', async () => {
    expect(await run(false, unavailable)).toMatchObject({ status: 'failed', errorCode: 'OCR_NOT_SUBSCRIBED' });
    expect(aiCalls).toBe(0);

    process.env.GEMINI_API_KEY = 'test-only';
    const first = await run(true, unavailable);
    // 600x900 is read as two overlapping slices; the product is kept from one of them.
    expect(first).toMatchObject({ status: 'ready', pagesBilled: 2 });
    expect(first.items).toMatchObject([{ name: 'Bananas', offerPrice: 0.69, regularPrice: null, flags: ['AI_READ'] }]);
    expect(await count()).toEqual({ products: 0, hotspots: 0 });

    process.env.FLYER_AI_AUTO_APPLY = 'true';
    const second = await run(true, unavailable);
    expect(aiCalls).toBe(2);
    expect(second).toMatchObject({ status: 'applied', pagesBilled: 0 });
    expect(await count()).toEqual({ products: 1, hotspots: 1 });
  });

  it('does not use AI for a temporary Textract failure or when Textract is forced', async () => {
    process.env.GEMINI_API_KEY = 'test-only';
    const throttled = async (): Promise<OcrLine[]> => {
      throw new ExtractionError('OCR_FAILED', 'busy', { retryable: true });
    };
    const job = await run(false, throttled);
    expect(job.status).toBe('queued');
    await db.delete(flyerExtractionJobs).where(eq(flyerExtractionJobs.id, job.id));
    process.env.FLYER_READER = 'textract';
    expect(await run(false, unavailable)).toMatchObject({ status: 'failed' });
    expect(aiCalls).toBe(0);
  });

  it('reclaims a job whose worker died', async () => {
    await queue.enqueueJob({ flyerId: 'f_int', imageUrl: '/uploads/f.png', autoApply: false });
    const first = (await queue.claimJob())!;
    await db.update(flyerExtractionJobs).set({ lockedUntil: new Date(0) }).where(eq(flyerExtractionJobs.id, first.id));
    const second = (await queue.claimJob())!;
    expect(second).toMatchObject({ id: first.id, attempts: 2 });
    // The first worker's late result is ignored.
    expect(await queue.completeJob(first, [], 1)).toBeUndefined();
  });
});
