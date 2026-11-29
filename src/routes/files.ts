import { FastifyInstance } from 'fastify';
import { contentTypeFor, openFile } from '../services/storage.js';

export async function fileRoutes(fastify: FastifyInstance) {
  fastify.get<{ Params: { '*': string } }>('/uploads/*', async (req, reply) => {
    const key = req.params['*'];
    const stream = await openFile(key);
    if (!stream) {
      return reply.status(404).send({ error: 'File not found' });
    }
    const type = contentTypeFor(key);
    if (type === 'application/octet-stream') reply.header('content-disposition', 'attachment');
    return reply
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'public, max-age=86400')
      .type(type)
      .send(stream);
  });
}
