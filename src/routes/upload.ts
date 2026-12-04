import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { cropFlyerArea } from '../services/image-crop.js';
import { ExtractionError } from '../services/extraction/errors.js';
import { db } from '../db/index.js';
import { products } from '../db/schema.js';
import { saveFile } from '../services/storage.js';
import { normalizeUpload, UploadRejectedError } from '../services/upload-file.js';
import { requireAdmin } from '../services/auth.js';
import { UPLOAD_RATE_LIMIT } from '../services/rate-limits.js';

const cropSchema = z.object({
  imageUrl: z.string().min(1),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0.01).max(1),
  height: z.number().min(0.01).max(1),
  productId: z.string().optional(),
});

export async function uploadRoutes(fastify: FastifyInstance) {
  fastify.post('/api/v1/upload', { preParsing: requireAdmin, config: { rateLimit: UPLOAD_RATE_LIMIT } }, async (req, reply) => {
    const data = await req.file();
    if (!data) {
      return reply.status(400).send({ error: 'No file provided' });
    }

    let upload;
    try {
      upload = await normalizeUpload(await data.toBuffer());
    } catch (err) {
      if (err instanceof UploadRejectedError) {
        return reply.status(err.status).send({ error: err.message });
      }
      throw err;
    }

    // The extension comes from the detected content, never from the client's file name.
    const safeName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${upload.ext}`;
    const publicUrl = await saveFile(safeName, upload.body);

    return reply.status(201).send({
      success: true,
      filename: safeName,
      url: publicUrl,
    });
  });

  // Crop any region from a flyer banner to create a product image
  fastify.post('/api/v1/upload/crop', { preParsing: requireAdmin, config: { rateLimit: UPLOAD_RATE_LIMIT } }, async (req, reply) => {
    try {
      const parsed = cropSchema.parse(req.body);
      const cropResult = await cropFlyerArea(parsed.imageUrl, {
        x: parsed.x,
        y: parsed.y,
        width: parsed.width,
        height: parsed.height,
      }, 'product');

      // If productId was provided, also update that product's imageUrl in database
      if (parsed.productId) {
        await db
          .update(products)
          .set({ imageUrl: cropResult.url })
          .where(eq(products.id, parsed.productId));
      }

      return reply.send({
        success: true,
        url: cropResult.url,
        filename: cropResult.filename,
        pixelWidth: cropResult.pixelWidth,
        pixelHeight: cropResult.pixelHeight,
      });
    } catch (err: any) {
      fastify.log.error(err);
      return reply.status(400).send({ error: err instanceof ExtractionError ? err.message : 'Crop failed' });
    }
  });
}
