import { FastifyInstance } from 'fastify';
import { eq, desc, ilike, or, and } from 'drizzle-orm';
import { db } from '../db/index.js';
import { products } from '../db/schema.js';
import { z } from 'zod';
import { requireAdmin } from '../services/auth.js';

/**
 * A third-party page for the product. The apps open whatever is stored here, so only web
 * addresses are accepted (never javascript:, data: or app schemes). Empty means none.
 * The server never fetches it.
 */
const webUrlSchema = z.preprocess(
  (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
  z
    .string()
    .trim()
    .max(2048)
    .url()
    .refine((url) => /^https?:\/\//i.test(url), 'webUrl must start with http:// or https://')
    .nullable()
    .optional(),
);

const productSchema = z.object({
  id: z.string().optional(),
  merchantId: z.string().optional().nullable(),
  name: z.string().min(1),
  brand: z.string().default(''),
  description: z.string().default(''),
  regularPrice: z.union([z.string(), z.number()]).nullable().transform((n) => (n === null || n === '' ? null : String(n))),
  offerPrice: z.union([z.string(), z.number()]).nullable().transform((n) => (n === null || n === '' ? null : String(n))),
  unit: z.string().default('each'),
  category: z.string().default('General'),
  sku: z.string().optional().nullable(),
  upc: z.string().optional().nullable(),
  options: z
    .array(z.object({ label: z.string().min(1), value: z.string() }))
    .optional()
    .default([]),
  flyerId: z.string().optional().nullable(),
  imageUrl: z.string().min(1),
  webUrl: webUrlSchema,
});

const invalidProduct = (error: z.ZodError) => ({
  error: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
});

export async function productRoutes(fastify: FastifyInstance) {
  // List products with optional search query & category filter
  fastify.get<{ Querystring: { q?: string; category?: string; merchantId?: string; flyerId?: string } }>(
    '/api/v1/products',
    async (req, reply) => {
      const { q, category, merchantId, flyerId } = req.query;
      const conditions = [];

      // Products are scoped to the flyer they belong to
      if (flyerId) {
        conditions.push(eq(products.flyerId, flyerId));
      }

      if (category) {
        conditions.push(eq(products.category, category));
      }
      if (merchantId) {
        conditions.push(eq(products.merchantId, merchantId));
      }
      if (q) {
        conditions.push(
          or(
            ilike(products.name, `%${q}%`),
            ilike(products.brand, `%${q}%`),
            ilike(products.category, `%${q}%`)
          )
        );
      }

      const list = await db.query.products.findMany({
        where: conditions.length > 0 ? and(...conditions) : undefined,
        with: {
          merchant: true,
        },
        orderBy: [desc(products.createdAt)],
      });

      return reply.send(list);
    }
  );

  // Get product by ID
  fastify.get<{ Params: { id: string } }>('/api/v1/products/:id', async (req, reply) => {
    const product = await db.query.products.findFirst({
      where: eq(products.id, req.params.id),
      with: {
        merchant: true,
      },
    });

    if (!product) {
      return reply.status(404).send({ error: 'Product not found' });
    }
    return reply.send(product);
  });

  // Create product
  fastify.post('/api/v1/products', { preParsing: requireAdmin }, async (req, reply) => {
    const result = productSchema.safeParse(req.body);
    if (!result.success) return reply.status(400).send(invalidProduct(result.error));
    const parsed = result.data;
    const id = parsed.id || `prod_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const [inserted] = await db
      .insert(products)
      .values({
        ...parsed,
        id,
      })
      .returning();
    return reply.status(201).send(inserted);
  });

  // Update product
  fastify.put<{ Params: { id: string } }>('/api/v1/products/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const result = productSchema.partial().safeParse(req.body);
    if (!result.success) return reply.status(400).send(invalidProduct(result.error));
    const parsed = result.data;
    const [updated] = await db
      .update(products)
      .set(parsed)
      .where(eq(products.id, req.params.id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: 'Product not found' });
    }
    return reply.send(updated);
  });

  // Delete product
  fastify.delete<{ Params: { id: string } }>('/api/v1/products/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const [deleted] = await db
      .delete(products)
      .where(eq(products.id, req.params.id))
      .returning();

    if (!deleted) {
      return reply.status(404).send({ error: 'Product not found' });
    }
    return reply.send({ success: true, deletedId: deleted.id });
  });
}
