import type { FastifyRequest } from 'fastify';

/** The token of an invitation is all it takes to join a list, so it must not be readable in the logs. */
export const loggedUrl = (url: string): string => url.replace(/^\/l\/[^/?#]+/, '/l/[token]');

/** What the log says about a request: Fastify's own fields, with secrets taken out of the address. */
export const logRequest = (req: FastifyRequest) => ({
  method: req.method,
  url: loggedUrl(req.url),
  host: req.host,
  remoteAddress: req.ip,
  remotePort: req.socket?.remotePort,
});
