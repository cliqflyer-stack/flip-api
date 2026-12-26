/**
 * Sharing one shopping list between people. The items themselves stay on /api/v1/me/list, which
 * reads and changes the shared list for everybody on it.
 */
import { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../services/auth.js';
import { sendError } from '../services/http-errors.js';
import {
  acceptInvite,
  createInvite,
  getSharing,
  INVITE_TOKEN_RE,
  leaveList,
  MAX_LIST_PEOPLE,
  previewInvite,
  removePerson,
  type InviteProblem,
} from '../services/list-sharing.js';
import { LIST_INVITE_RATE_LIMIT, LIST_RATE_LIMIT } from '../services/rate-limits.js';
import { getList, MAX_LIST_ITEMS } from '../services/shopping-list.js';

const PATH = '/api/v1/me/list-sharing';

const inviteSchema = z.object({ token: z.string().regex(INVITE_TOKEN_RE) }).strict();
const personSchema = z.object({ userId: z.string().min(1).max(100) }).strict();

const PROBLEMS: Record<InviteProblem, [status: number, code: string, message: string]> = {
  invalid: [410, 'INVITE_INVALID', 'This invitation has expired or was already used. Ask for a new link.'],
  own_invite: [409, 'OWN_INVITE', 'This is your own invitation. Send the link to somebody else.'],
  already_member: [409, 'ALREADY_MEMBER', 'You already share this list.'],
  already_sharing: [409, 'ALREADY_SHARING', 'You already share a list with others. Leave it first, then open the link again.'],
  people_full: [409, 'PEOPLE_FULL', `A list can be shared by ${MAX_LIST_PEOPLE} people at most.`],
  too_many_items: [
    409,
    'LIST_FULL',
    `Together your lists have more than ${MAX_LIST_ITEMS} items. Remove some first, then open the link again.`,
  ],
};
const refuse = (reply: FastifyReply, reason: InviteProblem) => sendError(reply, ...PROBLEMS[reason]);

const guarded = { preParsing: requireUser, config: { rateLimit: LIST_RATE_LIMIT } };
const invited = { preParsing: requireUser, config: { rateLimit: LIST_INVITE_RATE_LIMIT } };

export async function listSharingRoutes(fastify: FastifyInstance) {
  fastify.get(PATH, guarded, (req) => getSharing(req.userId));

  // Leaves the shared list and keeps a copy of it.
  fastify.delete(PATH, guarded, async (req, reply) => {
    await leaveList(req.userId);
    return reply.status(204).send();
  });

  fastify.delete(`${PATH}/people/:userId`, guarded, async (req, reply) => {
    const params = personSchema.safeParse(req.params);
    if (!params.success || !(await removePerson(req.userId, params.data.userId))) {
      return sendError(reply, 404, 'PERSON_NOT_FOUND', 'This person is not on a list you started.');
    }
    return reply.status(204).send();
  });

  fastify.post(`${PATH}/invites`, invited, async (req, reply) => {
    const invite = await createInvite(req.userId);
    return invite.ok ? reply.status(201).send(invite.value) : refuse(reply, invite.reason);
  });

  // The token travels in the body, never in the address, so it stays out of logs.
  fastify.post(`${PATH}/invites/preview`, invited, async (req, reply) => {
    const body = inviteSchema.safeParse(req.body);
    if (!body.success) return refuse(reply, 'invalid');
    const preview = await previewInvite(req.userId, body.data.token);
    return preview.ok ? reply.send(preview.value) : refuse(reply, preview.reason);
  });

  fastify.post(`${PATH}/invites/accept`, invited, async (req, reply) => {
    const body = inviteSchema.safeParse(req.body);
    if (!body.success) return refuse(reply, 'invalid');
    const accepted = await acceptInvite(req.userId, body.data.token);
    if (!accepted.ok) return refuse(reply, accepted.reason);
    const [items, sharing] = await Promise.all([getList(req.userId), getSharing(req.userId)]);
    return reply.send({ items, sharing });
  });
}
