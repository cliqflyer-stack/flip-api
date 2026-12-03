import { FastifyInstance } from 'fastify';
import { contentTypeFor, isS3Enabled, openFile, signedFileUrl } from '../services/storage.js';

/*
 * CloudFront (disabled until AWS Support verifies the account for CloudFront).
 * To enable: uncomment this function and the branch in fileRoutes below, import `safeKey` from
 * '../services/storage.js', uncomment the CloudFront resources in infra/aws/template.yaml, and
 * set FILES_BASE_URL=https://cdn.theswippe.com in /etc/flip/override.env. See infra/aws/README.md.
 *
 * export function filesBaseUrl(): string | null {
 *   const raw = process.env.FILES_BASE_URL?.trim();
 *   if (!raw) return null;
 *   let url: URL;
 *   try {
 *     url = new URL(raw);
 *   } catch {
 *     throw new Error('FILES_BASE_URL must be an absolute URL');
 *   }
 *   if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username) {
 *     throw new Error('FILES_BASE_URL must be an https origin with no path, e.g. https://cdn.example.com');
 *   }
 *   return url.origin;
 * }
 */

/**
 * Stored URLs stay `/uploads/<key>`. With S3, the API answers them with a redirect to a short-lived
 * signed S3 URL (the bucket stays private); otherwise it streams the file from local disk.
 */
export async function fileRoutes(fastify: FastifyInstance) {
  // const base = filesBaseUrl(); // CloudFront: checked at startup

  fastify.get<{ Params: { '*': string } }>('/uploads/*', async (req, reply) => {
    const key = req.params['*'];

    // CloudFront:
    // if (base) {
    //   const clean = safeKey(key);
    //   if (!clean) return reply.status(404).send({ error: 'File not found' });
    //   const target = `${base}/uploads/${clean.split('/').map(encodeURIComponent).join('/')}`;
    //   return reply.header('cache-control', 'public, max-age=86400').redirect(target, 302);
    // }

    if (isS3Enabled()) {
      const url = await signedFileUrl(key);
      if (!url) return reply.status(404).send({ error: 'File not found' });
      // Shorter than the URL's lifetime, so a cached redirect never points at an expired URL.
      return reply.header('cache-control', 'private, max-age=300').redirect(url, 302);
    }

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
