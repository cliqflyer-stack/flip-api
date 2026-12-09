import { randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { passwordResetTokens, refreshTokens, users } from '../db/schema.js';
import { getMailer } from './mailer.js';
import { hashToken, newId } from './sessions.js';

const MAX_LINKS_PER_HOUR = 3;

function ttlMinutes(): number {
  const n = Number(process.env.RESET_TOKEN_TTL_MINUTES);
  return Number.isInteger(n) && n >= 5 && n <= 24 * 60 ? n : 30;
}

/** Public base URL the emailed link points at (this API serves the bounce page). */
function resetLink(token: string): string {
  const configured = process.env.PUBLIC_BASE_URL?.trim();
  // A missing or plain-http base in production would email a link that cannot work (or leaks
  // the token over http), so refuse to build it. The caller logs the failure and sends nothing.
  if (process.env.NODE_ENV === 'production' && !configured?.startsWith('https://')) {
    throw new Error('PUBLIC_BASE_URL must be an https URL in production; no reset email was sent');
  }
  const base = (configured || 'http://localhost:3001').replace(/\/+$/, '');
  return `${base}/reset-password?token=${encodeURIComponent(token)}`;
}

/**
 * Starts a reset for `email` (already trimmed and lowercased). Does nothing observable for an
 * unknown or deactivated address, so callers can answer every request identically. The mail
 * is sent after the response path has finished (not awaited) so timing does not reveal
 * whether the account exists.
 */
export async function requestPasswordReset(email: string, onMailError: (err: unknown) => void): Promise<void> {
  const user = await db.query.users.findFirst({ where: eq(users.email, email) });
  if (!user || !user.isActive) return;

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const [{ recent }] = await db
    .select({ recent: sql<number>`count(*)::int` })
    .from(passwordResetTokens)
    .where(and(eq(passwordResetTokens.userId, user.id), gt(passwordResetTokens.createdAt, hourAgo)));
  if (recent >= MAX_LINKS_PER_HOUR) return;

  // Only the newest link works.
  await db
    .update(passwordResetTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));

  const token = randomBytes(32).toString('base64url');
  const minutes = ttlMinutes();
  await db.insert(passwordResetTokens).values({
    id: newId('prt'),
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + minutes * 60 * 1000),
  });

  // Built inside the promise so a configuration error is reported like any send failure.
  void Promise.resolve()
    .then(() => getMailer().sendPasswordReset({ to: user.email, link: resetLink(token), ttlMinutes: minutes }))
    .catch(onMailError);
}

/**
 * Sets a new password from a reset token. The token is claimed with one atomic UPDATE (single
 * use even under concurrent requests); all sessions are revoked so a stolen device is signed out.
 */
export async function resetPassword(token: string, newPassword: string): Promise<boolean> {
  const passwordHash = await bcrypt.hash(newPassword, 10);
  const now = new Date();

  return db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(passwordResetTokens.tokenHash, hashToken(token)),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, now),
        ),
      )
      .returning();
    if (!claimed) return false;

    const [updated] = await tx
      .update(users)
      .set({ passwordHash, updatedAt: now })
      .where(and(eq(users.id, claimed.userId), eq(users.isActive, true)))
      .returning({ id: users.id });
    if (!updated) return false;

    await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(refreshTokens.userId, claimed.userId), isNull(refreshTokens.revokedAt)));
    return true;
  });
}
