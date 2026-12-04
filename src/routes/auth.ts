import { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { readBearerToken, signToken } from '../services/auth.js';
import { AUTH_RATE_LIMIT } from '../services/rate-limits.js';
import { changeEmail } from '../services/account.js';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6, 'Password must be at least 6 characters long'),
  name: z.string().min(2, 'Name must be at least 2 characters long'),
  phone: z.string().optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1, 'Password is required'),
  adminOnly: z.boolean().optional().default(false),
});

export async function authRoutes(fastify: FastifyInstance) {
  // Mobile / Web User Registration
  fastify.post('/api/v1/auth/register', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = registerSchema.safeParse(req.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: parseResult.error.errors.map((e) => e.message).join(', '),
      });
    }

    const { email, password, name, phone } = parseResult.data;
    const cleanEmail = email.trim().toLowerCase();

    // Check if user already exists
    const existing = await db.query.users.findFirst({
      where: eq(users.email, cleanEmail),
    });

    if (existing) {
      return reply.status(409).send({
        error: 'An account with this email address already exists.',
      });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 10);
    const id = `usr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const avatarUrl = `https://api.dicebear.com/7.x/avataaars/svg?seed=${cleanEmail}`;

    const [newUser] = await db
      .insert(users)
      .values({
        id,
        email: cleanEmail,
        passwordHash,
        name: name.trim(),
        role: 'user',
        phone: phone?.trim() || null,
        avatarUrl,
        isActive: true,
      })
      .returning();

    // Sign JWT token
    const token = signToken({ id: newUser.id, email: newUser.email, role: newUser.role });

    return reply.status(201).send({
      success: true,
      user: {
        id: newUser.id,
        email: newUser.email,
        name: newUser.name,
        role: newUser.role,
        phone: newUser.phone,
        avatarUrl: newUser.avatarUrl,
      },
      token,
    });
  });

  // Login (supports both Admin and Shopper mobile logins)
  fastify.post('/api/v1/auth/login', { config: { rateLimit: AUTH_RATE_LIMIT } }, async (req, reply) => {
    const parseResult = loginSchema.safeParse(req.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: parseResult.error.errors.map((e) => e.message).join(', '),
      });
    }

    const { email, password, adminOnly } = parseResult.data;
    const cleanEmail = email.trim().toLowerCase();

    // Find user by email
    const user = await db.query.users.findFirst({
      where: eq(users.email, cleanEmail),
    });

    if (!user) {
      return reply.status(401).send({
        error: 'Invalid email address or password.',
      });
    }

    if (!user.isActive) {
      return reply.status(403).send({
        error: 'This account has been deactivated. Please contact support.',
      });
    }

    // Verify bcrypt password hash
    const isValid = await bcrypt.compare(password, user.passwordHash);
    if (!isValid) {
      return reply.status(401).send({
        error: 'Invalid email address or password.',
      });
    }

    // Enforce role check if logging into Admin Portal
    if (adminOnly && user.role !== 'admin') {
      return reply.status(403).send({
        error: 'Access denied: Only administrator accounts can access the Admin Portal.',
      });
    }

    // Sign JWT token
    const token = signToken({ id: user.id, email: user.email, role: user.role });

    return reply.send({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
      },
      token,
    });
  });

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

    const user = await db.query.users.findFirst({
      where: eq(users.id, claims.id),
    });

    if (!user || !user.isActive) {
      return reply.status(401).send({ error: 'User session expired or account deactivated' });
    }

    return reply.send({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        phone: user.phone,
        avatarUrl: user.avatarUrl,
      },
    });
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
      return reply.status(400).send({
        error: parseResult.error.errors.map((e) => e.message).join(', '),
      });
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
}

const changeEmailSchema = z
  .object({
    email: z
      .string({ required_error: 'Email is required' })
      .trim()
      .toLowerCase()
      .max(254, 'Email is too long')
      .email('Enter a valid email address'),
    currentPassword: z
      .string({ required_error: 'Current password is required' })
      .min(1, 'Current password is required'),
  })
  .strict();

// 403, not 401, for a wrong password: the session itself is still valid.
const CHANGE_EMAIL_ERRORS = {
  not_found: [401, 'User session expired or account deactivated'],
  wrong_password: [403, 'Current password is incorrect.'],
  unchanged: [400, 'The new email is the same as the current one.'],
  taken: [409, 'An account with this email address already exists.'],
} as const;
