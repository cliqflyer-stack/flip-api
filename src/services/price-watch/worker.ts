import type { FastifyBaseLogger } from 'fastify';
import { runPriceAlerts } from './alerts.js';
import { expoPush } from './push.js';

/** Hourly, because a price also drops when a flyer's start date arrives, which no request marks. */
const INTERVAL_MS = 60 * 60_000;
const FIRST_RUN_MS = 30_000;

let timer: NodeJS.Timeout | undefined;
let running: Promise<void> | null = null;
let stopped = true;

function schedule(log: FastifyBaseLogger, delay: number) {
  timer = setTimeout(() => {
    running = runPriceAlerts(expoPush, log)
      .catch((err) => log.error({ err }, 'price alert worker error'))
      .finally(() => {
        running = null;
        if (!stopped) schedule(log, INTERVAL_MS);
      });
  }, delay);
  timer.unref();
}

/** Off unless PRICE_ALERTS_ENABLED=true, so alerts only start once the push keys are in place. */
export const priceAlertWorker = {
  start(log: FastifyBaseLogger) {
    if (process.env.PRICE_ALERTS_ENABLED?.trim() !== 'true') {
      log.info('price alerts are off (PRICE_ALERTS_ENABLED is not "true")');
      return;
    }
    stopped = false;
    schedule(log, FIRST_RUN_MS);
  },

  async stop() {
    stopped = true;
    clearTimeout(timer);
    await running;
  },
};
