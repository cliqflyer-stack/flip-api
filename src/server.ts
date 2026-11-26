import * as dotenv from 'dotenv';

import { buildApp } from './app.js';

dotenv.config();

async function start() {
  const fastify = await buildApp({
    logger: {
      level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    },
  });

  const port = Number(process.env.PORT) || 3001;
  const host = '0.0.0.0';

  try {
    await fastify.listen({ port, host });
    console.log(`🚀 Flip API Server listening on http://${host}:${port}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
}

start().catch((err) => {
  console.error('Failed to start Flip API:', err instanceof Error ? err.message : err);
  process.exit(1);
});
