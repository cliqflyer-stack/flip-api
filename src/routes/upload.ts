import { FastifyInstance } from 'fastify';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { cropFlyerArea } from '../services/image-crop.js';
import { db } from '../db/index.js';
import { products } from '../db/schema.js';

const cropSchema = z.object({
  imageUrl: z.string().min(1),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0.01).max(1),
  height: z.number().min(0.01).max(1),
  productId: z.string().optional(),
});

export async function uploadRoutes(fastify: FastifyInstance) {
  fastify.post('/api/v1/upload', async (req, reply) => {
    const data = await req.file();
    if (!data) {
      return reply.status(400).send({ error: 'No file provided' });
    }

    const uploadDir = path.resolve(process.env.UPLOAD_DIR || './uploads');
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    const ext = path.extname(data.filename) || '.jpg';
    const safeName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
    const targetPath = path.join(uploadDir, safeName);

    await pipeline(data.file, fs.createWriteStream(targetPath));

    const publicUrl = `/uploads/${safeName}`;
    return reply.status(201).send({
      success: true,
      filename: safeName,
      url: publicUrl,
    });
  });

  // Crop any region from a flyer banner to create a product image
  fastify.post('/api/v1/upload/crop', async (req, reply) => {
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
      return reply.status(400).send({ error: err.message || 'Crop failed' });
    }
  });
}
