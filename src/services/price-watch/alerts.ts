import { and, asc, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import { db } from '../../db/index.js';
import { merchants, priceAlerts, priceWatches, pushDevices, users } from '../../db/schema.js';
import { newId } from '../sessions.js';
import { currentOffers, offersFor } from './offers.js';
import { PUSH_BATCH, PushRetryableError, type PushSender } from './push.js';

const MAX_ATTEMPTS = 3;
/** A send that never reported back may have gone out, so it is given up rather than repeated. */
const SENDING_TIMEOUT_MS = 10 * 60_000;
/** Expo has receipts ready after about 15 minutes and keeps them for a day. */
const RECEIPT_AFTER_MS = 15 * 60_000;
const KEEP_FINISHED_MS = 30 * 24 * 60 * 60_000;
const RECEIPT_BATCH = 300;
/** Any constant works; it only has to differ from other advisory locks on this database. */
const LOCK_KEY = 7_316_204;

/** Phones are only notified during the day. Stores are in Canada; this is the Toronto clock. */
const FIRST_HOUR = 9;
const LAST_HOUR = 20;
const torontoHour = new Intl.DateTimeFormat('en-CA', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Toronto' });

export function isDaytime(now: Date): boolean {
  const hour = Number(torontoHour.format(now));
  return hour >= FIRST_HOUR && hour < LAST_HOUR;
}

/**
 * Whether a price is news: lower than when the watch was added, and lower than anything already
 * announced. Back at (or above) the first price, earlier announcements are forgotten.
 */
export function decide(
  watch: { baselineCents: number; lastNotifiedCents: number | null },
  currentCents: number,
): 'notify' | 'reset' | 'nothing' {
  if (currentCents >= watch.baselineCents) return watch.lastNotifiedCents === null ? 'nothing' : 'reset';
  return currentCents < (watch.lastNotifiedCents ?? watch.baselineCents) ? 'notify' : 'nothing';
}

/**
 * Finds new price drops and queues one alert per phone. The queue row and the "already
 * announced" mark are written together, so a restart can neither lose nor repeat an alert.
 */
export async function queueAlerts(now: Date): Promise<number> {
  return db.transaction(async (tx) => {
    const lock = await tx.execute(sql`select pg_try_advisory_xact_lock(${LOCK_KEY}) as locked`);
    if (!(lock.rows[0] as { locked: boolean } | undefined)?.locked) return 0;

    // Only people with a phone to notify. Others hear of the drop once they register one.
    const rows = await tx
      .select({ watch: priceWatches, deviceId: pushDevices.id })
      .from(priceWatches)
      .innerJoin(users, eq(priceWatches.userId, users.id))
      .innerJoin(pushDevices, eq(pushDevices.userId, users.id))
      .where(and(eq(priceWatches.notify, true), eq(users.isActive, true)));
    const watches = new Map<string, { watch: (typeof rows)[number]['watch']; devices: string[] }>();
    for (const { watch, deviceId } of rows) {
      const entry = watches.get(watch.id) ?? { watch, devices: [] };
      entry.devices.push(deviceId);
      watches.set(watch.id, entry);
    }

    const offers = await currentOffers([...new Set(rows.map((r) => r.watch.merchantId))], now);
    let queued = 0;
    for (const { watch, devices } of watches.values()) {
      const best = offersFor(watch, offers)[0];
      if (!best) continue;
      const decision = decide(watch, best.priceCents);
      if (decision === 'nothing') continue;
      await tx
        .update(priceWatches)
        .set({ lastNotifiedCents: decision === 'notify' ? best.priceCents : null })
        .where(eq(priceWatches.id, watch.id));
      if (decision === 'reset') continue;
      await tx.insert(priceAlerts).values(
        devices.map((deviceId) => ({
          id: newId('alert'),
          watchId: watch.id,
          deviceId,
          priceCents: best.priceCents,
          productId: best.productId,
          flyerId: best.flyerId,
        })),
      );
      queued += devices.length;
    }
    return queued;
  });
}

const setStatus = (ids: string[], values: Partial<typeof priceAlerts.$inferInsert>) =>
  db
    .update(priceAlerts)
    .set({ ...values, updatedAt: new Date() })
    .where(inArray(priceAlerts.id, ids));

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

/** Sends what is queued. Returns how many alerts Expo accepted. */
export async function sendAlerts(push: PushSender, log: FastifyBaseLogger): Promise<number> {
  let sent = 0;
  for (;;) {
    // Claimed before sending: whatever happens next, no other run can send the same rows.
    const claimed = await db
      .update(priceAlerts)
      .set({ status: 'sending', attempts: sql`${priceAlerts.attempts} + 1`, updatedAt: new Date() })
      .where(
        inArray(
          priceAlerts.id,
          db
            .select({ id: priceAlerts.id })
            .from(priceAlerts)
            .where(eq(priceAlerts.status, 'pending'))
            .orderBy(asc(priceAlerts.createdAt))
            .limit(PUSH_BATCH)
            .for('update', { skipLocked: true }),
        ),
      )
      .returning({ id: priceAlerts.id, attempts: priceAlerts.attempts });
    if (claimed.length === 0) return sent;

    const rows = await db
      .select({ alert: priceAlerts, watch: priceWatches, token: pushDevices.token, merchantName: merchants.name })
      .from(priceAlerts)
      .innerJoin(priceWatches, eq(priceAlerts.watchId, priceWatches.id))
      .innerJoin(merchants, eq(priceWatches.merchantId, merchants.id))
      .innerJoin(pushDevices, eq(priceAlerts.deviceId, pushDevices.id))
      .where(inArray(priceAlerts.id, claimed.map((c) => c.id)));

    // The bell may have been turned off since the alert was queued.
    const cancelled = rows.filter((r) => !r.watch.notify).map((r) => r.alert.id);
    if (cancelled.length > 0) await setStatus(cancelled, { status: 'cancelled' });
    const ready = rows.filter((r) => r.watch.notify);
    if (ready.length === 0) continue;

    let results;
    try {
      results = await push.send(
        ready.map(({ alert, watch, token, merchantName }) => ({
          to: token,
          title: `Price drop: ${watch.name}`,
          body: `Now ${money(alert.priceCents)} at ${merchantName}. It was ${money(watch.baselineCents)} when you added it.`,
          data: { flyerId: alert.flyerId, productId: alert.productId },
        })),
      );
    } catch (err) {
      const retryable = err instanceof PushRetryableError;
      const again = ready.filter((r) => retryable && r.alert.attempts < MAX_ATTEMPTS).map((r) => r.alert.id);
      const failed = ready.map((r) => r.alert.id).filter((id) => !again.includes(id));
      if (again.length > 0) await setStatus(again, { status: 'pending' });
      if (failed.length > 0) await setStatus(failed, { status: 'failed' });
      log.warn({ err, retrying: again.length, failed: failed.length }, 'price alerts could not be sent');
      return sent; // the next run tries again
    }

    const gone: string[] = [];
    for (const [i, { alert }] of ready.entries()) {
      const result = results[i];
      if (result?.ok) {
        sent += 1;
        await setStatus([alert.id], { status: 'sent', ticketId: result.ticketId });
      } else {
        await setStatus([alert.id], { status: 'failed' });
        if (result?.gone) gone.push(alert.deviceId);
      }
    }
    if (gone.length > 0) await db.delete(pushDevices).where(inArray(pushDevices.id, gone));
  }
}

/** Reads delivery receipts, forgets phones that no longer have the app, and tidies the queue. */
export async function checkReceipts(push: PushSender, now: Date): Promise<void> {
  const before = (ms: number) => lt(priceAlerts.updatedAt, new Date(now.getTime() - ms));
  await db
    .update(priceAlerts)
    .set({ status: 'failed', updatedAt: now })
    .where(and(eq(priceAlerts.status, 'sending'), before(SENDING_TIMEOUT_MS)));
  await db
    .delete(priceAlerts)
    .where(and(inArray(priceAlerts.status, ['sent', 'delivered', 'failed', 'cancelled']), before(KEEP_FINISHED_MS)));

  const waiting = await db
    .select({ id: priceAlerts.id, ticketId: priceAlerts.ticketId, deviceId: priceAlerts.deviceId })
    .from(priceAlerts)
    .where(and(eq(priceAlerts.status, 'sent'), isNotNull(priceAlerts.ticketId), before(RECEIPT_AFTER_MS)))
    .orderBy(asc(priceAlerts.updatedAt))
    .limit(RECEIPT_BATCH);
  if (waiting.length === 0) return;

  const receipts = await push.receipts(waiting.map((w) => w.ticketId!));
  const gone: string[] = [];
  for (const { id, ticketId, deviceId } of waiting) {
    const receipt = receipts.get(ticketId!);
    if (!receipt) continue;
    await setStatus([id], { status: receipt.ok ? 'delivered' : 'failed' });
    if (receipt.gone) gone.push(deviceId);
  }
  if (gone.length > 0) await db.delete(pushDevices).where(inArray(pushDevices.id, gone));
}

/** One full pass. Does nothing at night: a drop that starts at midnight is announced at nine. */
export async function runPriceAlerts(push: PushSender, log: FastifyBaseLogger, now = new Date()): Promise<void> {
  if (!isDaytime(now)) return;
  const queued = await queueAlerts(now);
  const sent = await sendAlerts(push, log);
  if (queued > 0 || sent > 0) log.info({ queued, sent }, 'price alerts processed');
  await checkReceipts(push, now);
}
