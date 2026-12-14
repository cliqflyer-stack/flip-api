import { FastifyInstance } from 'fastify';
import { ilike, or, and, eq, desc } from 'drizzle-orm';
import { db } from '../db/index.js';
import { products, hotspots, flyers, merchants, storeLocations } from '../db/schema.js';
import { SEARCH_RATE_LIMIT } from '../services/rate-limits.js';
import { searchCatalog } from '../services/catalog-search.js';
import { z } from 'zod';

const catalogSearchSchema = z.object({ query: z.string().trim().min(2).max(80) }).strict();

export interface DealSearchResult {
  id: string; // product id or hotspot id
  productId: string;
  name: string;
  brand: string;
  description: string;
  category: string;
  regularPrice: string | number | null;
  offerPrice: string | number | null;
  unit: string;
  productImageUrl: string;
  hasHotspot: boolean;
  hotspotId?: string;
  flyerId?: string;
  flyerTitle?: string;
  flyerImageUrl?: string;
  merchantId?: string | null;
  merchantName?: string;
  merchantLogoBg?: string;
  merchantLogoColor?: string;
  storeLocationId?: string | null;
  storeName?: string;
  // Bounding box of product on flyer
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  titleOverride?: string | null;
  priceOverride?: string | null;
}

export async function searchRoutes(fastify: FastifyInstance) {
  // Home screen search. POST keeps what people type out of URLs and access logs.
  fastify.post('/api/v1/search', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const parsed = catalogSearchSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: { code: 'INVALID_SEARCH', message: 'Search for 2 to 80 characters.', requestId: req.id },
      });
    }
    const { query } = parsed.data;
    return reply.send({ query, ...(await searchCatalog(query)) });
  });

  fastify.get<{
    Querystring: {
      q?: string;
      merchantId?: string;
      storeLocationId?: string;
      limit?: string;
    };
  }>('/api/v1/search/deals', { config: { rateLimit: SEARCH_RATE_LIMIT } }, async (req, reply) => {
    const { q = '', merchantId, storeLocationId, limit = '30' } = req.query;
    const searchLimit = Math.min(60, Math.max(1, parseInt(limit, 10) || 30));
    const query = q.trim();

    // 1. First, search active circular hotspots where product or title matches query
    const allHotspots = await db.query.hotspots.findMany({
      with: {
        product: true,
        flyer: {
          with: {
            merchant: true,
            storeLocation: true,
          },
        },
      },
    });

    const matchedResults: DealSearchResult[] = [];
    const seenProductIds = new Set<string>();

    for (const hs of allHotspots) {
      if (!hs.product || !hs.flyer) continue;

      // Filter by merchant or store if specified
      if (merchantId && hs.flyer.merchantId !== merchantId) continue;
      if (storeLocationId && hs.flyer.storeLocationId && hs.flyer.storeLocationId !== storeLocationId) continue;

      const p = hs.product;
      const titleMatch = query === '' ||
        p.name.toLowerCase().includes(query.toLowerCase()) ||
        p.brand.toLowerCase().includes(query.toLowerCase()) ||
        p.category.toLowerCase().includes(query.toLowerCase()) ||
        (hs.titleOverride && hs.titleOverride.toLowerCase().includes(query.toLowerCase()));

      if (titleMatch) {
        seenProductIds.add(p.id);
        matchedResults.push({
          id: `hs_${hs.id}`,
          productId: p.id,
          name: hs.titleOverride || p.name,
          brand: p.brand || '',
          description: p.description || '',
          category: p.category || 'General',
          regularPrice: p.regularPrice,
          offerPrice: hs.priceOverride || p.offerPrice,
          unit: p.unit || 'each',
          productImageUrl: p.imageUrl,
          hasHotspot: true,
          hotspotId: hs.id,
          flyerId: hs.flyer.id,
          flyerTitle: hs.flyer.title,
          flyerImageUrl: hs.flyer.flyerImageUrl,
          merchantId: hs.flyer.merchantId,
          merchantName: hs.flyer.merchant?.name || 'Retail Store',
          merchantLogoBg: hs.flyer.merchant?.logoBg || '#075E50',
          merchantLogoColor: hs.flyer.merchant?.logoColor || '#FFFFFF',
          storeLocationId: hs.flyer.storeLocationId,
          storeName: hs.flyer.storeLocation?.name,
          x: hs.x,
          y: hs.y,
          width: hs.width,
          height: hs.height,
          titleOverride: hs.titleOverride,
          priceOverride: hs.priceOverride,
        });
      }
    }

    // 2. Also search general products catalog if query is provided and we haven't hit limit
    if (query.length > 0 && matchedResults.length < searchLimit) {
      const prodConditions = [];
      prodConditions.push(
        or(
          ilike(products.name, `%${query}%`),
          ilike(products.brand, `%${query}%`),
          ilike(products.category, `%${query}%`)
        )
      );
      if (merchantId) {
        prodConditions.push(eq(products.merchantId, merchantId));
      }

      const catalogMatches = await db.query.products.findMany({
        where: and(...prodConditions),
        with: {
          merchant: true,
        },
        limit: searchLimit - matchedResults.length,
      });

      for (const p of catalogMatches) {
        if (!seenProductIds.has(p.id)) {
          matchedResults.push({
            id: `prod_${p.id}`,
            productId: p.id,
            name: p.name,
            brand: p.brand || '',
            description: p.description || '',
            category: p.category || 'General',
            regularPrice: p.regularPrice,
            offerPrice: p.offerPrice,
            unit: p.unit || 'each',
            productImageUrl: p.imageUrl,
            hasHotspot: false,
            merchantId: p.merchantId,
            merchantName: p.merchant?.name,
            merchantLogoBg: p.merchant?.logoBg || '#075E50',
            merchantLogoColor: p.merchant?.logoColor || '#FFFFFF',
          });
        }
      }
    }

    return reply.send({
      query,
      count: matchedResults.length,
      results: matchedResults.slice(0, searchLimit),
    });
  });
}
