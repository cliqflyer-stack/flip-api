import { and, eq } from 'drizzle-orm';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db/index.js';
import { pushDevices } from '../db/schema.js';
import { requireUser } from '../services/auth.js';
import { sendError } from '../services/http-errors.js';
import { LIST_RATE_LIMIT } from '../services/rate-limits.js';
import { newId } from '../services/sessions.js';

const bodySchema = z
  .object({
    token: z.string().max(200).regex(/^Expo(nent)?PushToken\[[A-Za-z0-9_-]+\]$/, 'Invalid push token'),
    platform: z.enum(['ios', 'android']),
  })
  .strict();

export async function pushDeviceRoutes(fastify: FastifyInstance) {
  // Registers this phone for price alerts. It is dropped when the session ends (revokeFamily).
  fastify.put(
    '/api/v1/me/push-device',
    { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } },
    async (req, reply) => {
      const body = bodySchema.safeParse(req.body);
      if (!body.success) return sendError(reply, 400, 'VALIDATION_ERROR', body.error.issues.map((i) => i.message).join('; '));
      // Without a session there would be no way to stop alerts at sign-out. The app's next
      // refreshed token has one.
      if (!req.sessionFamilyId) return sendError(reply, 409, 'SESSION_REQUIRED', 'Please try again in a moment.');

      const owner = { userId: req.userId, familyId: req.sessionFamilyId, platform: body.data.platform };
      await db
        .insert(pushDevices)
        .values({ id: newId('dev'), token: body.data.token, ...owner })
        // The same phone, possibly now used by someone else.
        .onConflictDoUpdate({ target: pushDevices.token, set: { ...owner, updatedAt: new Date() } });
      return reply.status(204).send();
    },
  );

  // Alerts switched off on this phone. The bells keep their setting, for the account's other
  // phones and for when alerts are switched on again.
  fastify.delete(
    '/api/v1/me/push-device',
    { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } },
    async (req, reply) => {
      if (!req.sessionFamilyId) return sendError(reply, 409, 'SESSION_REQUIRED', 'Please try again in a moment.');
      await db
        .delete(pushDevices)
        .where(and(eq(pushDevices.userId, req.userId), eq(pushDevices.familyId, req.sessionFamilyId)));
      return reply.status(204).send();
    },
  );
}
