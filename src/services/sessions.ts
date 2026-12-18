import { createHash, randomBytes, randomUUID } from 'crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { db } from '../db/index.js';
import { pushDevices, refreshTokens, users } from '../db/schema.js';
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken } from './auth.js';
import { PublicUser, toPublicUser } from './account.js';

const REFRESH_TOKEN_TTL_MS = 60 * 24 * 60 * 60 * 1000;

export interface SessionTokens {
  /** Short-lived access token, sent as `Authorization: Bearer`. */
  token: string;
  /** Opaque, single-use refresh token. Only its hash is stored. */
  refreshToken: string;
  /** Seconds until `token` expires. */
  expiresIn: number;
}

/** SHA-256 hex. Tokens are 256-bit random values, so a fast unsalted hash is enough. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

type UserRow = typeof users.$inferSelect;

/** Starts a session (new refresh-token family) or continues one when `familyId` is given. */
export async function issueSession(
  user: Pick<UserRow, 'id' | 'email' | 'role'>,
  familyId: string = newId('fam'),
): Promise<SessionTokens> {
  const refreshToken = randomBytes(32).toString('base64url');
  await db.insert(refreshTokens).values({
    id: newId('rt'),
    userId: user.id,
    tokenHash: hashToken(refreshToken),
    familyId,
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
  });
  return {
    token: signAccessToken({ id: user.id, email: user.email, role: user.role, fid: familyId }),
    refreshToken,
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
  };
}

export type RotateResult = { ok: true; user: PublicUser; session: SessionTokens } | { ok: false };

/**
 * Exchanges a refresh token for a new pair. The old token is revoked in one atomic UPDATE, so
 * two concurrent requests cannot both succeed. Presenting a token that was already used
 * revokes the whole family: either the legitimate client or a thief holds a stale copy.
 */
export async function rotateSession(presented: string): Promise<RotateResult> {
  const tokenHash = hashToken(presented);
  const now = new Date();

  const [claimed] = await db
    .update(refreshTokens)
    .set({ revokedAt: now })
    .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, now)))
    .returning();

  if (!claimed) {
    const known = await db.query.refreshTokens.findFirst({ where: eq(refreshTokens.tokenHash, tokenHash) });
    if (known?.revokedAt) await revokeFamily(known.familyId);
    return { ok: false };
  }

  const user = await db.query.users.findFirst({ where: eq(users.id, claimed.userId) });
  if (!user || !user.isActive) {
    await revokeFamily(claimed.familyId);
    return { ok: false };
  }
  return { ok: true, user: toPublicUser(user), session: await issueSession(user, claimed.familyId) };
}

/** Ends one session. Its phone stops getting price alerts, which may be about to change hands. */
export async function revokeFamily(familyId: string): Promise<void> {
  await db.delete(pushDevices).where(eq(pushDevices.familyId, familyId));
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
}

/** Signs a user out everywhere (used after a password reset). */
export async function revokeAllSessions(userId: string): Promise<void> {
  await db.delete(pushDevices).where(eq(pushDevices.userId, userId));
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

/** Logout: revokes the family of the presented token. Unknown tokens are ignored. */
export async function revokeSession(presented: string): Promise<void> {
  const known = await db.query.refreshTokens.findFirst({
    where: eq(refreshTokens.tokenHash, hashToken(presented)),
  });
  if (known) await revokeFamily(known.familyId);
}
