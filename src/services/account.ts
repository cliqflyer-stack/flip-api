import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';

export type PublicUser = {
  id: string;
  email: string;
  name: string;
  role: string;
  phone: string | null;
  avatarUrl: string | null;
  preferredCityId: string | null;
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
