import { FastifyInstance } from 'fastify';
import { eq, desc, asc } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  categories,
  merchants,
  storeLocations,
  DEFAULT_PRIVACY_POLICY_URL,
  DEFAULT_TERMS_URL,
} from '../db/schema.js';
import { z } from 'zod';
import { requireAdmin } from '../services/auth.js';

const categorySchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'Category name is required'),
  icon: z.string().optional().nullable().default('tag'),
  displayOrder: z.number().optional().default(0),
});

const merchantSchema = z.object({
  id: z.string().optional(),
  name: z.string().min(1, 'Franchise brand name is required'),
  slug: z.string().optional().nullable(),
  initial: z.string().optional().nullable(),
  logoBg: z.string().optional().nullable().default('#075E50'),
  logoColor: z.string().optional().nullable().default('#FFFFFF'),
  logoUrl: z.string().optional().nullable(),
  bannerUrl: z.string().optional().nullable(),
  categoryId: z.string().optional().nullable(),
  website: z.string().optional().nullable(),
  privacyPolicyUrl: z.string().url().optional().nullable(),
  termsUrl: z.string().url().optional().nullable(),
});

const storeLocationSchema = z.object({
  id: z.string().optional(),
  merchantId: z.string().min(1),
  name: z.string().min(1),
  address: z.string().min(1),
  city: z.string().min(1),
  province: z.string().default('ON'),
  postalCode: z.string().optional().nullable(),
  latitude: z
    .union([
      z.number(),
      z.string().transform((v) => (v === '' || isNaN(Number(v)) ? undefined : Number(v))),
    ])
    .optional()
    .nullable(),
  longitude: z
    .union([
      z.number(),
      z.string().transform((v) => (v === '' || isNaN(Number(v)) ? undefined : Number(v))),
    ])
    .optional()
    .nullable(),
  phone: z.string().optional().nullable(),
  logoUrl: z.string().optional().nullable(),
  privacyPolicyUrl: z.string().url().optional().nullable(),
  termsUrl: z.string().url().optional().nullable(),
});

export async function merchantRoutes(fastify: FastifyInstance) {
  // List all categories
  fastify.get('/api/v1/categories', async (_req, reply) => {
    const list = await db.query.categories.findMany({
      orderBy: [asc(categories.displayOrder)],
    });
    return reply.send(list);
  });

  // Create category
  fastify.post('/api/v1/categories', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = categorySchema.parse(req.body);
    const id =
      (parsed.id && parsed.id.trim()) ||
      parsed.name
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/(^_|_$)/g, '') ||
      `cat_${Date.now().toString(36)}`;

    const [inserted] = await db
      .insert(categories)
      .values({
        id,
        name: parsed.name.trim(),
        icon: parsed.icon || 'tag',
        displayOrder: parsed.displayOrder ?? 0,
      })
      .returning();
    return reply.status(201).send(inserted);
  });

  // Update category
  fastify.put<{ Params: { id: string } }>('/api/v1/categories/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = categorySchema.partial().parse(req.body);
    const [updated] = await db
      .update(categories)
      .set({
        ...(parsed.name ? { name: parsed.name.trim() } : {}),
        ...(parsed.icon !== undefined ? { icon: parsed.icon } : {}),
        ...(parsed.displayOrder !== undefined ? { displayOrder: parsed.displayOrder } : {}),
      })
      .where(eq(categories.id, req.params.id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: 'Category not found' });
    }
    return reply.send(updated);
  });

  // Delete category
  fastify.delete<{ Params: { id: string } }>('/api/v1/categories/:id', { preParsing: requireAdmin }, async (req, reply) => {
    // Safely detach merchants referencing this category
    await db
      .update(merchants)
      .set({ categoryId: null })
      .where(eq(merchants.categoryId, req.params.id));

    const [deleted] = await db
      .delete(categories)
      .where(eq(categories.id, req.params.id))
      .returning();

    if (!deleted) {
      return reply.status(404).send({ error: 'Category not found' });
    }
    return reply.send({ success: true, deletedId: deleted.id });
  });

  // List all merchants / franchises
  fastify.get('/api/v1/merchants', async (_req, reply) => {
    const list = await db.query.merchants.findMany({
      with: {
        category: true,
        locations: true,
        flyers: true,
      },
      orderBy: [desc(merchants.createdAt)],
    });
    return reply.send(list);
  });

  // Get merchant by ID
  fastify.get<{ Params: { id: string } }>('/api/v1/merchants/:id', async (req, reply) => {
    const merchant = await db.query.merchants.findFirst({
      where: eq(merchants.id, req.params.id),
      with: {
        category: true,
        locations: true,
        flyers: true,
      },
    });

    if (!merchant) {
      return reply.status(404).send({ error: 'Franchise not found' });
    }
    return reply.send(merchant);
  });

  // Create merchant / franchise
  fastify.post('/api/v1/merchants', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = merchantSchema.parse(req.body);
    const id = parsed.id || `merch_${Date.now().toString(36)}`;
    const slug =
      (parsed.slug && parsed.slug.trim()) ||
      parsed.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '') ||
      `franchise-${Date.now().toString(36)}`;
    const initial =
      (parsed.initial && parsed.initial.trim()) ||
      parsed.name.trim().charAt(0).toUpperCase();

    const [inserted] = await db
      .insert(merchants)
      .values({
        id,
        name: parsed.name.trim(),
        slug,
        initial,
        logoBg: parsed.logoBg || '#075E50',
        logoColor: parsed.logoColor || '#FFFFFF',
        logoUrl: parsed.logoUrl || null,
        bannerUrl: parsed.bannerUrl || null,
        categoryId: parsed.categoryId || null,
        website: parsed.website || null,
        privacyPolicyUrl: parsed.privacyPolicyUrl || DEFAULT_PRIVACY_POLICY_URL,
        termsUrl: parsed.termsUrl || DEFAULT_TERMS_URL,
      })
      .returning();
    return reply.status(201).send(inserted);
  });

  // Update merchant / franchise
  fastify.put<{ Params: { id: string } }>('/api/v1/merchants/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = merchantSchema.partial().parse(req.body);
    const updateData: Record<string, unknown> = {
      ...parsed,
      updatedAt: new Date(),
    };
    // Legal URLs are NOT NULL on franchises: clearing them falls back to the static default
    if (parsed.privacyPolicyUrl === null || parsed.privacyPolicyUrl === '') {
      updateData.privacyPolicyUrl = DEFAULT_PRIVACY_POLICY_URL;
    }
    if (parsed.termsUrl === null || parsed.termsUrl === '') {
      updateData.termsUrl = DEFAULT_TERMS_URL;
    }
    if (parsed.name && !parsed.slug) {
      updateData.slug = parsed.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '');
    }
    if (parsed.name && !parsed.initial) {
      updateData.initial = parsed.name.trim().charAt(0).toUpperCase();
    }

    const [updated] = await db
      .update(merchants)
      .set(updateData)
      .where(eq(merchants.id, req.params.id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: 'Franchise not found' });
    }
    return reply.send(updated);
  });

  // Delete merchant / franchise
  fastify.delete<{ Params: { id: string } }>('/api/v1/merchants/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const [deleted] = await db
      .delete(merchants)
      .where(eq(merchants.id, req.params.id))
      .returning();

    if (!deleted) {
      return reply.status(404).send({ error: 'Franchise not found' });
    }
    return reply.send({ success: true, deletedId: deleted.id });
  });

  // --- STORE LOCATIONS (Franchise Branches) ---

  // List store locations (supports ?merchantId=...)
  fastify.get<{ Querystring: { merchantId?: string } }>(
    '/api/v1/store-locations',
    async (req, reply) => {
      const { merchantId } = req.query;
      const conditions = merchantId ? eq(storeLocations.merchantId, merchantId) : undefined;
      const list = await db.query.storeLocations.findMany({
        where: conditions,
        with: {
          merchant: true,
          flyers: true,
        },
      });
      return reply.send(list);
    }
  );

  // Create store location
  fastify.post('/api/v1/store-locations', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = storeLocationSchema.parse(req.body);
    const id = parsed.id || `loc_${Date.now().toString(36)}`;
    const [inserted] = await db
      .insert(storeLocations)
      .values({ ...parsed, id })
      .returning();
    return reply.status(201).send(inserted);
  });

  // Update store location
  fastify.put<{ Params: { id: string } }>('/api/v1/store-locations/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const parsed = storeLocationSchema.partial().parse(req.body);
    const [updated] = await db
      .update(storeLocations)
      .set(parsed)
      .where(eq(storeLocations.id, req.params.id))
      .returning();

    if (!updated) {
      return reply.status(404).send({ error: 'Store location not found' });
    }
    return reply.send(updated);
  });

  // Delete store location
  fastify.delete<{ Params: { id: string } }>('/api/v1/store-locations/:id', { preParsing: requireAdmin }, async (req, reply) => {
    const [deleted] = await db
      .delete(storeLocations)
      .where(eq(storeLocations.id, req.params.id))
      .returning();

    if (!deleted) {
      return reply.status(404).send({ error: 'Store location not found' });
    }
    return reply.send({ success: true, deletedId: deleted.id });
  });
}
