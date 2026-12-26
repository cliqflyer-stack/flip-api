import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { verifyGoogleIdToken } from './google-auth.js';
import { changeGroups, leaveGroup } from './list-access.js';

export type PublicUser = {
  id: string;
  email: string;
  name: string;
  role: string;
  phone: string | null;
  avatarUrl: string | null;
  preferredCityId: string | null;
  /** False for an account that only signs in with Google. */
  hasPassword: boolean;
};

export type ChangeEmailResult =
  | { ok: true; user: PublicUser }
  | { ok: false; reason: 'not_found' | 'wrong_password' | 'unchanged' | 'taken' };

/** The user fields that are safe to return to a client: never the password hash. */
export function toPublicUser(user: typeof users.$inferSelect): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    phone: user.phone,
    avatarUrl: user.avatarUrl,
    preferredCityId: user.preferredCityId ?? null,
    hasPassword: Boolean(user.passwordHash),
  };
}

/** Postgres unique_violation, as raised directly or wrapped by Drizzle. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 3; depth++) {
    if (typeof e === 'object' && (e as { code?: unknown }).code === '23505') return true;
    e = typeof e === 'object' ? (e as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * Changes the email of an active user after re-checking their current password.
 * `newEmail` must already be trimmed and lowercased.
 */
export async function changeEmail(
  userId: string,
  newEmail: string,
  currentPassword: string,
): Promise<ChangeEmailResult> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || !user.isActive) return { ok: false, reason: 'not_found' };

  if (!user.passwordHash || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    return { ok: false, reason: 'wrong_password' };
  }
  if (user.email === newEmail) return { ok: false, reason: 'unchanged' };

  const taken = await db.query.users.findFirst({ where: eq(users.email, newEmail) });
  if (taken) return { ok: false, reason: 'taken' };

  try {
    const [updated] = await db
      .update(users)
      .set({ email: newEmail, updatedAt: new Date() })
      .where(eq(users.id, user.id))
      .returning();
    if (!updated) return { ok: false, reason: 'not_found' };
    return { ok: true, user: toPublicUser(updated) };
  } catch (err) {
    // Another account took the address between the check and the update.
    if (isUniqueViolation(err)) return { ok: false, reason: 'taken' };
    throw err;
  }
}

/** How somebody proves the account is theirs: its password, or a fresh sign-in with its Google account. */
export type AccountProof = { password: string } | { googleIdToken: string };

export type DeleteAccountResult = 'deleted' | 'not_found' | 'not_confirmed' | 'admin';

async function proves(user: typeof users.$inferSelect, proof: AccountProof): Promise<boolean> {
  if ('password' in proof) {
    return Boolean(user.passwordHash) && bcrypt.compare(proof.password, user.passwordHash!);
  }
  const profile = await verifyGoogleIdToken(proof.googleIdToken);
  return profile !== null && user.googleSub !== null && profile.sub === user.googleSub;
}

/**
 * Permanently deletes a shopper's account. Sessions, reset links, lists, watches, alerts, phones
 * and searches all reference the user with ON DELETE CASCADE, so one statement removes everything.
 * Access tokens stop working too: every route reads the user from the database.
 * A shopping list shared with others is handed to them first, or they would lose it too.
 * Administrators are refused, so the portal cannot lose its last one from a phone.
 */
export async function deleteAccount(userId: string, proof: AccountProof): Promise<DeleteAccountResult> {
  const user = await db.query.users.findFirst({ where: eq(users.id, userId) });
  if (!user || !user.isActive) return 'not_found';
  if (user.role === 'admin') return 'admin';
  if (!(await proves(user, proof))) return 'not_confirmed';
  const deleted = await changeGroups([user.id], async (tx, [group]) => {
    await leaveGroup(tx, group!, user.id);
    return tx.delete(users).where(eq(users.id, user.id)).returning({ id: users.id });
  });
  return deleted.length > 0 ? 'deleted' : 'not_found';
}
