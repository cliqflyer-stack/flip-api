import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// In-memory stand-in for the users table. `findFirst` answers lookups in call order:
// the first is the signed-in user (by id), the second the email-taken check.
const state = vi.hoisted(() => ({
  lookups: [] as unknown[],
  updates: [] as Record<string, unknown>[],
  updateError: undefined as unknown,
}));

vi.mock('../src/db/index.js', () => ({
  db: {
    query: {
      users: { findFirst: async () => state.lookups.shift() },
    },
    update: () => {
      let values: Record<string, unknown> = {};
      const chain = {
        set: (v: Record<string, unknown>) => ((values = v), chain),
        where: () => chain,
        returning: async () => {
          if (state.updateError) throw state.updateError;
          state.updates.push(values);
          return [{ ...user, ...values }];
        },
      };
      return chain;
    },
  },
}));

import { buildApp } from '../src/app.js';
import { signToken } from '../src/services/auth.js';

const SECRET = 'test-only-signing-secret';
const PASSWORD = 'correct-horse';
const user = {
  id: 'usr_admin',
  email: 'admin@example.test',
  name: 'Admin',
  role: 'admin',
  phone: null,
  avatarUrl: null,
  isActive: true,
  passwordHash: '',
};
const token = () => signToken({ id: user.id, email: user.email, role: user.role });

const patch = (payload: unknown, headers: Record<string, string> = { authorization: `Bearer ${token()}` }): InjectOptions => ({
  method: 'PATCH',
  url: '/api/v1/auth/me/email',
  headers,
  payload: payload as InjectOptions['payload'],
});

let app: FastifyInstance;

beforeAll(async () => {
  process.env.JWT_SECRET = SECRET;
  user.passwordHash = await bcrypt.hash(PASSWORD, 4);
});
beforeEach(async () => {
  process.env.JWT_SECRET = SECRET;
  state.lookups = [];
  state.updates = [];
  state.updateError = undefined;
  // A fresh app per test keeps the per-route rate limit from carrying over.
  app = await buildApp();
  await app.ready();
});
afterEach(async () => {
  await app.close();
});

describe('PATCH /api/v1/auth/me/email', () => {
  it('changes the email, normalized to lowercase, and returns a token with the new email', async () => {
    state.lookups = [user, undefined];
    const res = await app.inject(patch({ email: '  New.Admin@Example.TEST ', currentPassword: PASSWORD }));

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.user).toEqual({
      id: user.id,
      email: 'new.admin@example.test',
      name: 'Admin',
      role: 'admin',
      phone: null,
      avatarUrl: null,
      preferredCityId: null,
      hasPassword: true,
    });
    expect(JSON.stringify(body)).not.toContain('passwordHash');
    expect(JSON.stringify(body)).not.toContain(user.passwordHash);
    expect(state.updates).toHaveLength(1);
    expect(state.updates[0]?.email).toBe('new.admin@example.test');

    const claims = jwt.verify(body.token, SECRET, { algorithms: ['HS256'] }) as jwt.JwtPayload;
    expect(claims).toMatchObject({ id: user.id, email: 'new.admin@example.test', role: 'admin' });
  });

  it.each([
    ['an invalid email', { email: 'not-an-email', currentPassword: PASSWORD }],
    ['a missing email', { currentPassword: PASSWORD }],
    ['a missing password', { email: 'new@example.test' }],
    ['an empty password', { email: 'new@example.test', currentPassword: '' }],
    ['an unknown field', { email: 'new@example.test', currentPassword: PASSWORD, role: 'admin' }],
    ['a non-object body', ['new@example.test', PASSWORD]],
  ])('rejects %s with 400', async (_name, payload) => {
    state.lookups = [user, undefined];
    const res = await app.inject(patch(payload));
    expect(res.statusCode).toBe(400);
    expect(typeof res.json().error).toBe('string');
    expect(state.updates).toHaveLength(0);
  });

  it('rejects a wrong current password with 403 and changes nothing', async () => {
    state.lookups = [user, undefined];
    const res = await app.inject(patch({ email: 'new@example.test', currentPassword: 'wrong-password' }));
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('Current password is incorrect.');
    expect(state.updates).toHaveLength(0);
  });

  it.each([
    ['no token', {}],
    ['a malformed token', { authorization: 'Bearer not-a-token' }],
    ['a token signed with another secret', { authorization: `Bearer ${jwt.sign({ id: user.id }, 'other-secret')}` }],
  ])('rejects %s with 401', async (_name, headers) => {
    state.lookups = [user, undefined];
    const res = await app.inject(patch({ email: 'new@example.test', currentPassword: PASSWORD }, headers));
    expect(res.statusCode).toBe(401);
    expect(state.updates).toHaveLength(0);
  });

  it('rejects a deactivated account with 401', async () => {
    state.lookups = [{ ...user, isActive: false }];
    const res = await app.inject(patch({ email: 'new@example.test', currentPassword: PASSWORD }));
    expect(res.statusCode).toBe(401);
    expect(state.updates).toHaveLength(0);
  });

  it('rejects an email another account uses with 409', async () => {
    state.lookups = [user, { id: 'usr_other', email: 'taken@example.test' }];
    const res = await app.inject(patch({ email: 'Taken@Example.test', currentPassword: PASSWORD }));
    expect(res.statusCode).toBe(409);
    expect(state.updates).toHaveLength(0);
  });

  it('returns 409 when the unique constraint catches a concurrent change', async () => {
    state.lookups = [user, undefined];
    state.updateError = Object.assign(new Error('wrapped'), { cause: { code: '23505' } });
    const res = await app.inject(patch({ email: 'race@example.test', currentPassword: PASSWORD }));
    expect(res.statusCode).toBe(409);
  });

  it('rejects the current email with 400', async () => {
    state.lookups = [user, undefined];
    const res = await app.inject(patch({ email: user.email.toUpperCase(), currentPassword: PASSWORD }));
    expect(res.statusCode).toBe(400);
    expect(state.updates).toHaveLength(0);
  });

  it('is rate limited like the other auth endpoints', async () => {
    const seen: number[] = [];
    for (let i = 0; i < 11; i++) seen.push((await app.inject(patch({}))).statusCode);
    expect(seen.slice(0, 10)).not.toContain(429);
    expect(seen[10]).toBe(429);
  });
});
