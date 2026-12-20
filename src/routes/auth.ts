import { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { readBearerToken, requireUser, signToken } from '../services/auth.js';
import {
  AUTH_RATE_LIMIT,
  DELETE_ACCOUNT_RATE_LIMIT,
  FORGOT_PASSWORD_RATE_LIMIT,
  REFRESH_RATE_LIMIT,
  RESET_PASSWORD_RATE_LIMIT,
} from '../services/rate-limits.js';
import { changeEmail, deleteAccount, toPublicUser } from '../services/account.js';
import { sendError } from '../services/http-errors.js';
import { issueSession, newId, revokeSession, rotateSession } from '../services/sessions.js';
import { requestPasswordReset, resetPassword } from '../services/password-reset.js';
import { GoogleNotConfiguredError, verifyGoogleIdToken } from '../services/google-auth.js';
import { findCity } from '../services/locations.js';

const emailField = z
  .string({ required_error: 'Email is required' })
  .trim()
  .toLowerCase()
  .max(254, 'Email is too long')
  .email('Enter a valid email address');

// bcrypt only uses the first 72 bytes, so longer passwords would be silently truncated.
const newPasswordField = z
  .string({ required_error: 'Password is required' })
  .min(8, 'Password must be at least 8 characters long')
  .max(72, 'Password must be at most 72 characters long');

const registerSchema = z
  .object({
    email: emailField,
    password: newPasswordField,
    name: z.string().trim().min(2, 'Name must be at least 2 characters long').max(80, 'Name is too long'),
    phone: z.string().trim().max(32).optional(),
  })
  .strict();

const loginSchema = z
  .object({
    email: emailField,
    password: z.string().min(1, 'Password is required').max(200),
    adminOnly: z.boolean().optional().default(false),
  })
  .strict();

const refreshSchema = z.object({ refreshToken: z.string().min(20).max(200) }).strict();
const forgotSchema = z.object({ email: emailField }).strict();
const resetSchema = z
  .object({ token: z.string().min(20).max(200), password: newPasswordField })
  .strict();
const googleSchema = z.object({ idToken: z.string().min(20).max(4096) }).strict();
const locationSchema = z.object({ cityId: z.string().trim().min(1).max(100) }).strict();

const changeEmailSchema = z
  .object({
    email: emailField,
    currentPassword: z
      .string({ required_error: 'Current password is required' })
      .min(1, 'Current password is required'),
  })
  .strict();

// Exactly one proof that the account belongs to whoever holds the phone.
const deleteAccountSchema = z.union([
  z.object({ password: z.string().min(1).max(200) }).strict(),
  z.object({ googleIdToken: z.string().min(20).max(4096) }).strict(),
]);

// 403, not 401, for a wrong password: the session itself is still valid.
const CHANGE_EMAIL_ERRORS = {
  not_found: [401, 'User session expired or account deactivated'],
  wrong_password: [403, 'Current password is incorrect.'],
  unchanged: [400, 'The new email is the same as the current one.'],
  taken: [409, 'An account with this email address already exists.'],
} as const;

const FORGOT_PASSWORD_REPLY = {
  success: true,
  message: "If an account exists for that email, we've sent a link to reset the password.",
};

const joinIssues = (error: z.ZodError) => error.errors.map((e) => e.message).join(', ');

/** Postgres unique_violation, as raised directly or wrapped by Drizzle. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 3; depth++) {
    if (typeof e === 'object' && (e as { code?: unknown }).code === '23505') return true;
    e = typeof e === 'object' ? (e as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/**
 * The page the reset email links to. Custom URL schemes are not clickable in many mail
 * clients, so the email carries an https link and this page hands the token to the app.
 * It shows no account data and is never cached or sent as a referrer.
 */
function resetBouncePage(token: string): string {
  const deepLink = `swippe://reset-password?token=${encodeURIComponent(token)}`;
  const attr = deepLink.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex">
<title>Reset your password</title>
<style>body{font-family:system-ui,sans-serif;background:#f7f5ee;color:#123d38;margin:0;display:grid;place-items:center;min-height:100vh;text-align:center;padding:24px}
a{display:inline-block;margin-top:16px;background:#075e50;color:#fff;padding:14px 28px;border-radius:999px;text-decoration:none;font-weight:600}</style>
</head><body><main><h1>Reset your password</h1>
<p>Open the Swippe app to choose a new password.</p>
<a id="open" href="${attr}">Open the app</a>
<p><small>If nothing happens, make sure the app is installed on this device.</small></p></main>
<script>location.href=document.getElementById('open').href</script></body></html>`;
}

export async function authRoutes(fastify: FastifyInstance) {
  // Mobile / Web User Registration
  fastify.post('/api/v1/auth/register', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = registerSchema.safeParse(req.body);
    if (!parseResult.success) {
      return reply.status(400).send({ error: joinIssues(parseResult.error) });
    }

    const { email: cleanEmail, password, name, phone } = parseResult.data;

    const existing = await db.query.users.findFirst({ where: eq(users.email, cleanEmail) });
    if (existing) {
      return reply.status(409).send({ error: 'An account with this email address already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const id = `usr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const avatarUrl = `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(cleanEmail)}`;

    let newUser;
    try {
      [newUser] = await db
        .insert(users)
        .values({
          id,
          email: cleanEmail,
          passwordHash,
          name,
          role: 'user',
          phone: phone || null,
          avatarUrl,
          isActive: true,
        })
        .returning();
    } catch (err) {
      // Another request registered the same address between the check and the insert.
      if (isUniqueViolation(err)) {
        return reply.status(409).send({ error: 'An account with this email address already exists.' });
      }
      throw err;
    }

    const session = await issueSession(newUser);
    return reply.status(201).send({ success: true, user: toPublicUser(newUser), ...session });
  });

  // Login (supports both Admin and Shopper mobile logins)
  fastify.post('/api/v1/auth/login', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      return reply.status(400).send({ error: joinIssues(parseResult.error) });
    }

    const { email: cleanEmail, password, adminOnly } = parseResult.data;

    const user = await db.query.users.findFirst({ where: eq(users.email, cleanEmail) });

    // Same answer whether the account is missing, has no password (Google-only) or the password is wrong.
    const invalid = () => reply.status(401).send({ error: 'Invalid email address or password.' });
    if (!user) return invalid();

    if (!user.isActive) {
      return reply.status(403).send({ error: 'This account has been deactivated. Please contact support.' });
    }

    if (!user.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) {
      return invalid();
    }

    // Enforce role check if logging into Admin Portal
    if (adminOnly && user.role !== 'admin') {
      return reply.status(403).send({
        error: 'Access denied: Only administrator accounts can access the Admin Portal.',
      });
    }

    // The admin portal has no refresh flow yet, so it keeps the long-lived token.
    if (adminOnly) {
      const token = signToken({ id: user.id, email: user.email, role: user.role });
      return reply.send({ success: true, user: toPublicUser(user), token });
    }

    const session = await issueSession(user);
    return reply.send({ success: true, user: toPublicUser(user), ...session });
  });

  // Sign in (or up) with a Google ID token obtained by the mobile app.
  fastify.post('/api/v1/auth/google', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = googleSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', joinIssues(parseResult.error));
    }

    let profile;
    try {
      profile = await verifyGoogleIdToken(parseResult.data.idToken);
    } catch (err) {
      if (err instanceof GoogleNotConfiguredError) {
        return sendError(reply, 503, 'GOOGLE_NOT_CONFIGURED', 'Google sign-in is not available right now.');
      }
      throw err;
    }
    if (!profile) {
      return sendError(reply, 401, 'GOOGLE_TOKEN_INVALID', 'Google sign-in failed. Please try again.');
    }

    let user =
      (await db.query.users.findFirst({ where: eq(users.googleSub, profile.sub) })) ??
      (await db.query.users.findFirst({ where: eq(users.email, profile.email) }));

    if (user && user.googleSub && user.googleSub !== profile.sub) {
      // The email now belongs to a different Google account than the one linked.
      return sendError(reply, 409, 'GOOGLE_ACCOUNT_MISMATCH', 'This email is linked to another Google account.');
    }

    if (user && !user.isActive) {
      return sendError(reply, 403, 'ACCOUNT_DEACTIVATED', 'This account has been deactivated. Please contact support.');
    }

    try {
      if (user) {
        if (!user.googleSub) {
          // Link by verified email: Google confirmed the address belongs to this person.
          [user] = await db
            .update(users)
            .set({
              googleSub: profile.sub,
              emailVerifiedAt: user.emailVerifiedAt ?? new Date(),
              updatedAt: new Date(),
            })
            .where(eq(users.id, user.id))
            .returning();
        }
      } else {
        [user] = await db
          .insert(users)
          .values({
            id: newId('usr'),
            email: profile.email,
            passwordHash: null,
            name: profile.name ?? profile.email.split('@')[0],
            role: 'user',
            avatarUrl: profile.picture,
            isActive: true,
            googleSub: profile.sub,
            emailVerifiedAt: new Date(),
          })
          .returning();
      }
    } catch (err) {
      if (isUniqueViolation(err)) {
        return sendError(reply, 409, 'ACCOUNT_CONFLICT', 'Could not sign you in. Please try again.');
      }
      throw err;
    }

    const session = await issueSession(user!);
    return reply.send({ success: true, user: toPublicUser(user!), ...session });
  });

  // Exchange a refresh token for a new access + refresh token pair.
  fastify.post('/api/v1/auth/refresh', { config: { rateLimit: REFRESH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = refreshSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', 'A refresh token is required.');
    }
    const result = await rotateSession(parseResult.data.refreshToken);
    if (!result.ok) {
      return sendError(reply, 401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
    }
    return reply.send({ success: true, user: result.user, ...result.session });
  });

  // Sign out of this device. Always succeeds so the app can clear local state regardless.
  fastify.post('/api/v1/auth/logout', { config: { rateLimit: REFRESH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = refreshSchema.safeParse(req.body);
    if (parseResult.success) await revokeSession(parseResult.data.refreshToken);
    return reply.status(204).send();
  });

  // Ask for a password reset link. The answer is identical for every address, so it cannot
  // be used to find out who has an account.
  fastify.post(
    '/api/v1/auth/forgot-password',
    { config: { rateLimit: FORGOT_PASSWORD_RATE_LIMIT } },
    async (req, reply) => {
      const parseResult = forgotSchema.safeParse(req.body);
      if (!parseResult.success) {
        return sendError(reply, 400, 'VALIDATION_ERROR', joinIssues(parseResult.error));
      }
      try {
        await requestPasswordReset(parseResult.data.email, () =>
          // No address or link in the log: only that a send failed.
          req.log.error('Password reset email could not be sent'),
        );
      } catch {
        req.log.error('Password reset request failed');
      }
      return reply.status(202).send(FORGOT_PASSWORD_REPLY);
    },
  );

  // Choose a new password with the token from the reset email.
  fastify.post(
    '/api/v1/auth/reset-password',
    { config: { rateLimit: RESET_PASSWORD_RATE_LIMIT } },
    async (req, reply) => {
      const parseResult = resetSchema.safeParse(req.body);
      if (!parseResult.success) {
        return sendError(reply, 400, 'VALIDATION_ERROR', joinIssues(parseResult.error));
      }
      const ok = await resetPassword(parseResult.data.token, parseResult.data.password);
      if (!ok) {
        return sendError(reply, 400, 'RESET_TOKEN_INVALID', 'This reset link is invalid or has expired. Request a new one.');
      }
      return reply.send({ success: true });
    },
  );

  // Target of the link in the reset email: opens the app with the token.
  fastify.get(
    '/reset-password',
    { config: { rateLimit: RESET_PASSWORD_RATE_LIMIT } },
    async (req, reply) => {
      const parsed = z.object({ token: z.string().min(20).max(200) }).safeParse(req.query);
      if (!parsed.success) return reply.status(400).type('text/plain').send('Invalid reset link.');
      return reply
        .header('Cache-Control', 'no-store')
        .header('Referrer-Policy', 'no-referrer')
        .header('X-Content-Type-Options', 'nosniff')
        .header(
          'Content-Security-Policy',
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        )
        .type('text/html')
        .send(resetBouncePage(parsed.data.token));
    },
  );

  // Get current user profile from token
  fastify.get('/api/v1/auth/me', async (req, reply) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return reply.status(401).send({ error: 'Missing or invalid authorization header' });
    }

    const claims = readBearerToken(authHeader);
    if (!claims) {
      return reply.status(401).send({ error: 'Invalid or expired token' });
    }

    const user = await db.query.users.findFirst({ where: eq(users.id, claims.id) });
    if (!user || !user.isActive) {
      return reply.status(401).send({ error: 'User session expired or account deactivated' });
    }

    return reply.send({ user: toPublicUser(user) });
  });

  // Save the city picked on the neighbourhood screen (city only, never coordinates).
  fastify.patch('/api/v1/auth/me/location', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const claims = readBearerToken(req.headers.authorization);
    if (!claims) {
      return sendError(reply, 401, 'UNAUTHENTICATED', 'Authentication required');
    }
    const parseResult = locationSchema.safeParse(req.body);
    if (!parseResult.success) {
      return sendError(reply, 400, 'VALIDATION_ERROR', joinIssues(parseResult.error));
    }
    const city = await findCity(parseResult.data.cityId);
    if (!city) {
      return sendError(reply, 422, 'UNKNOWN_CITY', 'We do not have flyers for that city yet.');
    }

    const [updated] = await db
      .update(users)
      .set({ preferredCityId: city.id, updatedAt: new Date() })
      .where(eq(users.id, claims.id))
      .returning();
    if (!updated || !updated.isActive) {
      return sendError(reply, 401, 'SESSION_EXPIRED', 'User session expired or account deactivated');
    }
    return reply.send({ success: true, user: toPublicUser(updated) });
  });

  // Change the signed-in user's email. Requires the current password.
  // The response carries a fresh token with the new email claim. Earlier tokens stay valid
  // until they expire: every check reads the user by id from the database, never by email.
  fastify.patch('/api/v1/auth/me/email', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const claims = readBearerToken(req.headers.authorization);
    if (!claims) {
      return reply.status(401).send({ error: 'Authentication required' });
    }

    const parseResult = changeEmailSchema.safeParse(req.body);
    if (!parseResult.success) {
      return reply.status(400).send({ error: joinIssues(parseResult.error) });
    }

    const { email, currentPassword } = parseResult.data;
    const result = await changeEmail(claims.id, email, currentPassword);
    if (!result.ok) {
      const [status, error] = CHANGE_EMAIL_ERRORS[result.reason];
      return reply.status(status).send({ error });
    }

    const token = signToken({ id: result.user.id, email: result.user.email, role: result.user.role });
    return reply.send({ success: true, user: result.user, token });
  });

  // Permanently delete the signed-in shopper's account and everything saved with it. A POST,
  // because some proxies drop the body of a DELETE.
  fastify.post(
    '/api/v1/auth/me/delete',
    { preParsing: requireUser, config: { rateLimit: DELETE_ACCOUNT_RATE_LIMIT } },
    async (req, reply) => {
      const parseResult = deleteAccountSchema.safeParse(req.body);
      if (!parseResult.success) {
        return sendError(reply, 400, 'VALIDATION_ERROR', 'Confirm with your password or your Google account.');
      }

      let result;
      try {
        result = await deleteAccount(req.userId, parseResult.data);
      } catch (err) {
        if (err instanceof GoogleNotConfiguredError) {
          return sendError(reply, 503, 'GOOGLE_NOT_CONFIGURED', 'Google sign-in is not available right now.');
        }
        throw err;
      }

      switch (result) {
        case 'not_found':
          return sendError(reply, 401, 'SESSION_EXPIRED', 'Your session has expired. Please sign in again.');
        case 'admin':
          return sendError(reply, 403, 'ADMIN_ACCOUNT', 'Administrator accounts cannot be deleted in the app.');
        case 'not_confirmed':
          // 403, not 401: the session itself is still valid.
          return 'password' in parseResult.data
            ? sendError(reply, 403, 'WRONG_PASSWORD', 'That password is incorrect.')
            : sendError(reply, 403, 'WRONG_GOOGLE_ACCOUNT', 'That is not the Google account you sign in to Swippe with.');
        case 'deleted':
          // Audit trail without saying whose account it was.
          req.log.info({ event: 'account_deleted' }, 'a shopper deleted their account');
          return reply.status(204).send();
      }
    },
  );
}
