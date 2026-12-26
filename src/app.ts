import Fastify, { FastifyInstance, FastifyServerOptions, RouteOptions } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import rateLimit from '@fastify/rate-limit';

import { healthRoutes } from './routes/health.js';
import { merchantRoutes } from './routes/merchants.js';
import { flyerRoutes } from './routes/flyers.js';
import { extractionRoutes } from './routes/flyer-extractions.js';
import { productRoutes } from './routes/products.js';
import { dealRoutes } from './routes/deals.js';
import { statsRoutes } from './routes/stats.js';
import { uploadRoutes } from './routes/upload.js';
import { authRoutes } from './routes/auth.js';
import { searchRoutes } from './routes/search.js';
import { offerRoutes } from './routes/offers.js';
import { aiSearchRoutes } from './routes/ai-search.js';
import { fileRoutes } from './routes/files.js';
import { placesRoutes } from './routes/places.js';
import { locationRoutes } from './routes/locations.js';
import { shareRoutes } from './routes/share.js';
import { legalRoutes } from './routes/legal.js';
import { shoppingListRoutes } from './routes/shopping-list.js';
import { listSharingRoutes } from './routes/list-sharing.js';
import { searchHistoryRoutes } from './routes/search-history.js';
import { watchWordRoutes } from './routes/watch-words.js';
import { watchlistRoutes } from './routes/watchlist.js';
import { pushDeviceRoutes } from './routes/push-devices.js';
import { getJwtSecret } from './services/auth.js';
import { isS3Enabled, localUploadDir } from './services/storage.js';

export interface AppOptions {
  logger?: FastifyServerOptions['logger'];
  onRoute?: (route: RouteOptions) => void;
}

/**
 * Number of reverse proxies in front of the API (TRUST_PROXY). Unset means the API is
 * reached directly, so X-Forwarded-For is ignored and cannot be used to dodge rate limits.
 */
function proxyTrust(): false | ((address: string, hop: number) => boolean) {
  const raw = process.env.TRUST_PROXY?.trim();
  if (!raw) return false;
  const hops = Number(raw);
  if (!Number.isInteger(hops) || hops < 0) {
    throw new Error('TRUST_PROXY must be a whole number of proxy hops');
  }
  // Hop 0 is the socket peer; only the nearest `hops` addresses are believed.
  return (_address, hop) => hop < hops;
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  getJwtSecret(); // fail at startup, not on the first login

  const fastify = Fastify({
    logger: options.logger ?? false,
    trustProxy: proxyTrust(),
  });
  if (options.onRoute) fastify.addHook('onRoute', options.onRoute);

  // Enable CORS for Admin (Vercel) & Mobile App
  // CORS_ALLOWLIST (comma-separated origins) restricts access; unset keeps the previous behaviour.
  const allowlist = process.env.CORS_ALLOWLIST?.split(',').map((o) => o.trim()).filter(Boolean);
  await fastify.register(cors, {
    origin: allowlist?.length ? allowlist : true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  });

  // Filled in by requireUser.
  fastify.decorateRequest('userId', '');
  fastify.decorateRequest('sessionFamilyId', null);

  // Only routes that set `config.rateLimit` are limited. Must be registered before them.
  await fastify.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_req, context) => ({
      statusCode: context.statusCode,
      error: `Too many requests. Try again in ${context.after}.`,
    }),
  });

  // Multipart form-data for image uploads
  await fastify.register(multipart, {
    limits: {
      fileSize: 25 * 1024 * 1024, // 25 MB max flyer size
    },
  });

  // Serve uploaded images & flyers from S3 when configured, local disk otherwise
  if (isS3Enabled()) {
    await fastify.register(fileRoutes);
  } else {
    await fastify.register(fastifyStatic, {
      root: localUploadDir(),
      prefix: '/uploads/',
      decorateReply: false,
    });
  }

  // Register all API routes
  await fastify.register(healthRoutes);
  await fastify.register(merchantRoutes);
  await fastify.register(flyerRoutes);
  await fastify.register(extractionRoutes);
  await fastify.register(productRoutes);
  await fastify.register(dealRoutes);
  await fastify.register(statsRoutes);
  await fastify.register(uploadRoutes);
  await fastify.register(authRoutes);
  await fastify.register(searchRoutes);
  await fastify.register(offerRoutes);
  await fastify.register(aiSearchRoutes);
  await fastify.register(placesRoutes);
  await fastify.register(locationRoutes);
  await fastify.register(shareRoutes);
  await fastify.register(legalRoutes);
  await fastify.register(shoppingListRoutes);
  await fastify.register(listSharingRoutes);
  await fastify.register(searchHistoryRoutes);
  await fastify.register(watchlistRoutes);
  await fastify.register(watchWordRoutes);
  await fastify.register(pushDeviceRoutes);

  // Root route
  fastify.get('/', async (_req, reply) => {
    return reply.send({
      name: 'Flip Interactive Flyer API',
      version: '1.0.0',
      status: 'active',
      endpoints: {
        health: '/health',
        auth: '/api/v1/auth',
        locations: '/api/v1/locations',
        merchants: '/api/v1/merchants',
        flyers: '/api/v1/flyers',
        products: '/api/v1/products',
        deals: '/api/v1/deals',
        stats: '/api/v1/stats',
        upload: '/api/v1/upload',
      },
    });
  });

  return fastify;
}
