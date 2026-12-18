import { FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { sendError } from './http-errors.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** The signed-in user, on routes guarded by requireUser. Empty everywhere else. */
    userId: string;
    /** The session the access token belongs to; null for tokens issued before it was recorded. */
    sessionFamilyId: string | null;
  }
}

export interface TokenClaims {
  id: string;
  email: string;
  role: string;
  /** Session (refresh-token family) the token was issued for. Mobile access tokens only. */
  fid?: string;
}

// Read lazily: dotenv may run after this module is imported. There is deliberately no fallback.
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) {
    throw new Error('JWT_SECRET is not set. Refusing to start without a token signing secret.');
  }
  return secret;
}

/** Lifetime of mobile access tokens. Clients renew them with a refresh token. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

/** Short-lived token for mobile sessions (see services/sessions.ts). */
export function signAccessToken(claims: TokenClaims): string {
  return jwt.sign({ ...claims, typ: 'access' }, getJwtSecret(), {
    algorithm: 'HS256',
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  });
}

/** Long-lived token kept for the admin portal, which has no refresh flow yet. */
export function signToken(claims: TokenClaims): string {
  return jwt.sign(claims, getJwtSecret(), { algorithm: 'HS256', expiresIn: '30d' });
}

/** Returns the claims of a valid `Authorization: Bearer` token, otherwise null. */
export function readBearerToken(header: string | undefined): TokenClaims | null {
  if (!header?.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(header.slice('Bearer '.length), getJwtSecret(), {
      algorithms: ['HS256'],
    });
    if (typeof decoded === 'string' || typeof decoded.id !== 'string') return null;
    return decoded as unknown as TokenClaims;
  } catch {
    return null;
  }
}

/**
 * Route guard for admin-only endpoints. Use as `preParsing`: it then runs after the rate
 * limiter (an `onRequest` hook) and before any request body is read.
 * Role and active flag come from the database, so demotion takes effect immediately.
 */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  const claims = readBearerToken(req.headers.authorization);
  if (!claims) {
    return reply.status(401).send({ error: 'Authentication required' });
  }

  const user = await db.query.users.findFirst({ where: eq(users.id, claims.id) });
  if (!user || !user.isActive) {
    return reply.status(401).send({ error: 'User session expired or account deactivated' });
  }
  if (user.role !== 'admin') {
    return reply.status(403).send({ error: 'Administrator access required' });
  }
}

/**
 * Route guard for a shopper's own data. Use as `preParsing`, like requireAdmin. It sets
 * `req.userId`, the only user id these routes may filter by.
 */
export async function requireUser(req: FastifyRequest, reply: FastifyReply) {
  const claims = readBearerToken(req.headers.authorization);
  if (!claims) return sendError(reply, 401, 'UNAUTHENTICATED', 'Please sign in to continue.');

  const user = await db.query.users.findFirst({ where: eq(users.id, claims.id) });
  if (!user || !user.isActive) {
    return sendError(reply, 401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
  }
  req.userId = user.id;
  req.sessionFamilyId = claims.fid ?? null;
}
