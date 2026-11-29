import type { FastifyBaseLogger } from 'fastify';
import { claimJob, nextRunAt } from './jobs.js';
import { processJob } from './process.js';

const MAX_ERROR_DELAY_MS = 15 * 60_000;

let log: FastifyBaseLogger | null = null;
let timer: NodeJS.Timeout | undefined;
let running: Promise<void> | null = null;
let wakeAgain = false;
let errorDelay = 5_000;

function schedule(delay: number) {
  clearTimeout(timer);
  timer = setTimeout(() => extractionWorker.wake(), delay);
  timer.unref();
}

async function drain(logger: FastifyBaseLogger) {
  do {
    wakeAgain = false;
    for (let job = await claimJob(); job && log; job = await claimJob()) {
      await processJob(job, logger);
    }
  } while (wakeAgain && log);
  // No idle polling, so a serverless database can sleep between flyers.
  const next = await nextRunAt();
  if (next && log) schedule(Math.max(1_000, next.getTime() - Date.now()));
  errorDelay = 5_000;
}

/** One-at-a-time in-process queue consumer; the queue itself lives in Postgres. */
export const extractionWorker = {
  start(logger: FastifyBaseLogger) {
    log = logger;
    this.wake();
  },

  wake() {
    if (!log) return;
    if (running) {
      wakeAgain = true;
      return;
    }
    const logger = log;
    running = drain(logger)
      .catch((err) => {
        logger.error({ err }, 'flyer extraction worker error');
        schedule(errorDelay);
        errorDelay = Math.min(errorDelay * 2, MAX_ERROR_DELAY_MS);
      })
      .finally(() => {
        running = null;
      });
  },

  async stop() {
    log = null;
    clearTimeout(timer);
    await running;
  },
};
