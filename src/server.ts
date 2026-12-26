import * as dotenv from 'dotenv';

import { buildApp } from './app.js';
import { logRequest } from './services/request-log.js';
import { extractionWorker } from './services/extraction/worker.js';
import { priceAlertWorker } from './services/price-watch/worker.js';

dotenv.config();

async function start() {
  const fastify = await buildApp({
    logger: {
      level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
      serializers: { req: logRequest },
    },
  });

  // systemd stops the process with SIGTERM on deploy. An interrupted job is retried once
  // its lease expires.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      const forced = setTimeout(() => process.exit(0), 10_000);
      forced.unref();
      Promise.all([extractionWorker.stop(), priceAlertWorker.stop(), fastify.close()])
        .catch((err) => fastify.log.error(err))
        .finally(() => process.exit(0));
    });
  }

  const port = Number(process.env.PORT) || 3001;
  const host = '0.0.0.0';

  try {
    await fastify.listen({ port, host });
    console.log(`🚀 Flip API Server listening on http://${host}:${port}`);
    extractionWorker.start(fastify.log);
    priceAlertWorker.start(fastify.log);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

start().catch((err) => {
  console.error('Failed to start Flip API:', err instanceof Error ? err.message : err);
  process.exit(1);
});
