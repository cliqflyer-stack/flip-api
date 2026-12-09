import { FastifyReply } from 'fastify';

/**
 * The API's contract error shape: `{ error: { code, message, requestId } }`.
 * Messages must be safe to show to a user: no SQL, stack traces, tokens or other people's data.
 * (Older routes still return `{ error: "message" }`; clients accept both.)
 */
export function sendError(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.status(status).send({ error: { code, message, requestId: reply.request.id } });
}
