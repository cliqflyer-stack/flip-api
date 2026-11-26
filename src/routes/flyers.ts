import { FastifyInstance } from 'fastify';
import { eq, desc, and, or, isNull, gt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { flyers, flyerPages, hotspots, products } from '../db/schema.js';
import { z } from 'zod';
import { autoDetectFlyerProducts, DetectedItem } from '../services/ai-vision.js';
import { requireAdmin } from '../services/auth.js';
import { UPLOAD_RATE_LIMIT } from '../services/rate-limits.js';

const flyerSchema = z.object({
  id: z.string().optional(),
  merchantId: z.string().min(1),
  storeLocationId: z.string().optional().nullable(),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  badgeText: z.string().default('NEW'),
  badgeVariant: z.string().default('lime'),
  validFrom: z.string().optional().transform((val) => (val ? new Date(val) : undefined)),
  validTo: z.string().optional().transform((val) => (val ? new Date(val) : undefined)),
  flyerImageUrl: z.string().min(1),
  aspectRatio: z.number().default(1.7778),
  status: z.enum(['draft', 'published', 'archived']).default('published'),
  pageCount: z.number().default(1),
});

const hotspotItemSchema = z.object({
  id: z.string().optional(),
  productId: z.string().min(1),
  flyerPageId: z.string().optional(),
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
  titleOverride: z.string().optional(),
  priceOverride: z.string().optional(),
});

const batchHotspotsSchema = z.object({
  hotspots: z.array(hotspotItemSchema),
});

const autoDetectSchema = z.object({
  flyerId: z.string().optional(),
  flyerImageUrl: z.string().optional(),
  merchantId: z.string().optional(),
  useAi: z.boolean().default(true),
  apiKey: z.string().optional(),
  createMissingProducts: z.boolean().default(true),
  applyImmediately: z.boolean().default(false),
});

/**
 * Basic string similarity metric (token overlap)
 */
function calculateSimilarity(str1: string, str2: string): number {
  const s1 = str1.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean);
  const s2 = str2.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/).filter(Boolean);
  if (s1.length === 0 || s2.length === 0) return 0;

  let common = 0;
  for (const w1 of s1) {
    if (s2.includes(w1)) common++;
  }
  return (2 * common) / (s1.length + s2.length);
}

export async function flyerRoutes(fastify: FastifyInstance) {
  // List all flyers
  fastify.get<{ Querystring: { status?: string; merchantId?: string; storeLocationId?: string; includeExpired?: string } }>(
    '/api/v1/flyers',
    async (req, reply) => {
      const { status, merchantId, storeLocationId, includeExpired } = req.query;
      const conditions = [];

      if (status) {
        conditions.push(eq(flyers.status, status));
      }
      if (merchantId) {
        conditions.push(eq(flyers.merchantId, merchantId));
      }
      if (storeLocationId) {
        conditions.push(eq(flyers.storeLocationId, storeLocationId));
      }
      // If includeExpired is not requested (e.g. mobile shopper or public view), exclude expired flyers
      if (includeExpired !== 'true') {
        conditions.push(or(isNull(flyers.validTo), gt(flyers.validTo, new Date())));
      }

      const list = await db.query.flyers.findMany({
        where: conditions.length > 0 ? and(...conditions) : undefined,
        with: {
          merchant: true,
          storeLocation: true,
          pages: true,
          hotspots: {
            with: {
              product: true,
            },
          },
        },
        orderBy: [desc(flyers.createdAt)],
      });
      return reply.send(list);
    }
  );

  // Get flyer by ID (with merchant, pages, and all hotspots + products)
  fastify.get<{ Params: { id: string } }>('/api/v1/flyers/:id', async (req, reply) => {
    const flyer = await db.query.flyers.findFirst({
      where: eq(flyers.id, req.params.id),
      with: {
        merchant: true,
        storeLocation: true,
        pages: {
          orderBy: [flyerPages.pageNumber],
        },
        hotspots: {
          with: {
            product: true,
          },
        },
      },
    });

    if (!flyer) {
      return reply.status(404).send({ error: 'Flyer not found' });
    }
    return reply.send(flyer);
  });

  // Create flyer
  fastify.post('/api/v1/flyers', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = flyerSchema.parse(req.body);
    const id = parsed.id || `flyer_${Date.now().toString(36)}`;
    const [inserted] = await db
      .insert(flyers)
      .values({ ...parsed, id })
      .returning();

    // Automatically create page 1 for the flyer
    await db.insert(flyerPages).values({
      id: `page_${id}_1`,
      flyerId: id,
      pageNumber: 1,
      imageUrl: parsed.flyerImageUrl,
      aspectRatio: parsed.aspectRatio,
    });

    return reply.status(201).send(inserted);
  });

  // Update flyer
  fastify.put<{ Params: { id: string } }>('/api/v1/flyers/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = flyerSchema.partial().parse(req.body);
    const [updated] = await db
      .update(flyers)
      .set({ ...parsed, updatedAt: new Date() })
      .where(eq(flyers.id, req.params.id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: 'Flyer not found' });
    }
    return reply.send(updated);
  });

  // Delete flyer
  fastify.delete<{ Params: { id: string } }>('/api/v1/flyers/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const [deleted] = await db.delete(flyers).where(eq(flyers.id, req.params.id)).returning();
    if (!deleted) {
      return reply.status(404).send({ error: 'Flyer not found' });
    }
    return reply.send({ success: true, deletedId: deleted.id });
  });

  // Get hotspots for a flyer
  fastify.get<{ Params: { id: string } }>('/api/v1/flyers/:id/hotspots', async (req, reply) => {
    const list = await db.query.hotspots.findMany({
      where: eq(hotspots.flyerId, req.params.id),
      with: {
        product: true,
      },
    });
    return reply.send(list);
  });

  // Batch save hotspots for a flyer (from the Admin Konva Editor Canvas)
  fastify.post<{ Params: { id: string } }>(
    '/api/v1/flyers/:id/hotspots/batch',
    { preParsing: requireAdmin },
    async (req, reply) => {
      const flyerId = req.params.id;
      const { hotspots: items } = batchHotspotsSchema.parse(req.body);

      // Verify flyer exists
      const flyer = await db.query.flyers.findFirst({
        where: eq(flyers.id, flyerId),
      });
      if (!flyer) {
        return reply.status(404).send({ error: 'Flyer not found' });
      }

      // First delete existing hotspots for this flyer
      await db.delete(hotspots).where(eq(hotspots.flyerId, flyerId));

      if (items.length === 0) {
        return reply.send({ success: true, count: 0, hotspots: [] });
      }

      // Insert new batch of hotspots
      const newHotspots = items.map((item) => ({
        id: item.id || `hs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
        flyerId,
        flyerPageId: item.flyerPageId || null,
        productId: item.productId,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        titleOverride: item.titleOverride || null,
        priceOverride: item.priceOverride || null,
      }));

      const inserted = await db.insert(hotspots).values(newHotspots).returning();

      // Return inserted hotspots with their product details
      const result = await db.query.hotspots.findMany({
        where: eq(hotspots.flyerId, flyerId),
        with: {
          product: true,
        },
      });

      return reply.send({ success: true, count: inserted.length, hotspots: result });
    }
  );

  // Auto-detect areas, prices, and products from a flyer using AI and OCR
  fastify.post('/api/v1/flyers/auto-detect', { preParsing: requireAdmin, config: { rateLimit: UPLOAD_RATE_LIMIT } }, async (req, reply) => {
    try {
      const body = autoDetectSchema.parse(req.body);

      let targetImageUrl = body.flyerImageUrl;
      let targetMerchantId = body.merchantId;

      if (body.flyerId) {
        const existingFlyer = await db.query.flyers.findFirst({
          where: eq(flyers.id, body.flyerId),
        });
        if (existingFlyer) {
          targetImageUrl = targetImageUrl || existingFlyer.flyerImageUrl;
          targetMerchantId = targetMerchantId || existingFlyer.merchantId;
        }
      }

      if (!targetImageUrl) {
        return reply.status(400).send({ error: 'Missing flyerImageUrl or flyerId' });
      }

      // 1. Run AI/OCR auto-detection & automatic thumbnail cropping
      const detectedItems = await autoDetectFlyerProducts({
        imagePathOrUrl: targetImageUrl,
        merchantId: targetMerchantId,
        useAi: body.useAi,
        apiKey: body.apiKey,
        cropThumbnails: true,
      });

      // 2. Products are scoped per flyer: only match against this flyer's products
      const existingProducts = body.flyerId
        ? await db.query.products.findMany({ where: eq(products.flyerId, body.flyerId) })
        : [];

      const processedItems = [];
      const newHotspotsToInsert = [];

      for (const item of detectedItems) {
        let bestMatch = null;
        let highestSim = 0;

        for (const ep of existingProducts) {
          const sim = calculateSimilarity(item.name, ep.name);
          if (sim > highestSim && sim >= 0.45) {
            highestSim = sim;
            bestMatch = ep;
          }
        }

        let assignedProductId = bestMatch?.id;

        // If no match and createMissingProducts is true, automatically create product
        if (!assignedProductId && body.createMissingProducts) {
          const newProdId = `prod_auto_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
          const [created] = await db
            .insert(products)
            .values({
              id: newProdId,
              merchantId: targetMerchantId || null,
              name: item.name,
              brand: item.brand || '',
              description: item.description || `Auto-detected from flyer`,
              regularPrice: String(item.regularPrice || (item.offerPrice * 1.25)),
              offerPrice: String(item.offerPrice),
              unit: item.unit || 'each',
              category: item.category || 'General',
              imageUrl: item.croppedImageUrl || targetImageUrl,
              flyerId: body.flyerId || null,
              options: [],
            })
            .returning();

          assignedProductId = created.id;
          bestMatch = created;
          item.isNew = true;
        }

        item.matchedProductId = assignedProductId || null;

        processedItems.push({
          ...item,
          product: bestMatch,
        });

        if (assignedProductId && body.flyerId) {
          newHotspotsToInsert.push({
            id: `hs_auto_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            flyerId: body.flyerId || '',
            productId: assignedProductId,
            x: item.box.x,
            y: item.box.y,
            width: item.box.width,
            height: item.box.height,
            titleOverride: item.name,
            priceOverride: item.offerPrice ? String(item.offerPrice) : null,
          });
        }
      }

      // If applyImmediately and flyerId provided, automatically save hotspots to DB
      if (body.applyImmediately && body.flyerId && newHotspotsToInsert.length > 0) {
        await db.delete(hotspots).where(eq(hotspots.flyerId, body.flyerId));
        await db.insert(hotspots).values(newHotspotsToInsert);
      }

      return reply.send({
        success: true,
        count: processedItems.length,
        items: processedItems,
        applied: body.applyImmediately && Boolean(body.flyerId),
      });
    } catch (err: any) {
      fastify.log.error(err);
      return reply.status(500).send({ error: err.message || 'Auto-detection failed' });
    }
  });
}
