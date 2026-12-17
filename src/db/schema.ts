import {
  pgTable,
  text,
  timestamp,
  numeric,
  doublePrecision,
  integer,
  boolean,
  uuid,
  jsonb,
  index,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';
import type { AiDeal } from '../services/extraction/ai.js';
import type { ExtractedItem, OcrLine } from '../services/extraction/types.js';

/** Static default legal URLs applied to every franchise (existing and new). */
export const DEFAULT_PRIVACY_POLICY_URL = 'https://flip.app/privacy';
export const DEFAULT_TERMS_URL = 'https://flip.app/terms';

export const categories = pgTable('categories', {
  id: text('id').primaryKey(), // e.g. 'groceries', 'pharmacy', 'home', 'beauty'
  name: text('name').notNull(),
  icon: text('icon'),
  displayOrder: integer('display_order').default(0),
});

export const merchants = pgTable('merchants', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  initial: text('initial').notNull().default('M'),
  logoBg: text('logo_bg').notNull().default('#075E50'),
  logoColor: text('logo_color').notNull().default('#FFFFFF'),
  logoUrl: text('logo_url'),
  bannerUrl: text('banner_url'),
  categoryId: text('category_id').references(() => categories.id),
  website: text('website'),
  privacyPolicyUrl: text('privacy_policy_url').notNull().default(DEFAULT_PRIVACY_POLICY_URL),
  termsUrl: text('terms_url').notNull().default(DEFAULT_TERMS_URL),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const storeLocations = pgTable('store_locations', {
  id: text('id').primaryKey(),
  merchantId: text('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  address: text('address').notNull(),
  city: text('city').notNull(),
  province: text('province').notNull().default('ON'),
  postalCode: text('postal_code'),
  latitude: doublePrecision('latitude'),
  longitude: doublePrecision('longitude'),
  phone: text('phone'),
  logoUrl: text('logo_url'),
  /** Optional per-store overrides; null means "use the franchise default". */
  privacyPolicyUrl: text('privacy_policy_url'),
  termsUrl: text('terms_url'),
}, (t) => [index('store_locations_city_idx').on(t.city, t.province)]);

export const flyers = pgTable('flyers', {
  id: text('id').primaryKey(),
  merchantId: text('merchant_id')
    .notNull()
    .references(() => merchants.id, { onDelete: 'cascade' }),
  storeLocationId: text('store_location_id').references(() => storeLocations.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  subtitle: text('subtitle'),
  badgeText: text('badge_text').default('NEW'),
  badgeVariant: text('badge_variant').default('lime'), // 'lime', 'dark', 'red'
  validFrom: timestamp('valid_from', { withTimezone: true }),
  validTo: timestamp('valid_to', { withTimezone: true }),
  flyerImageUrl: text('flyer_image_url').notNull(),
  aspectRatio: doublePrecision('aspect_ratio').default(1.414).notNull(),
  status: text('status').default('published').notNull(), // 'draft', 'published', 'archived'
  pageCount: integer('page_count').default(1).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const flyerPages = pgTable('flyer_pages', {
  id: text('id').primaryKey(),
  flyerId: text('flyer_id')
    .notNull()
    .references(() => flyers.id, { onDelete: 'cascade' }),
  pageNumber: integer('page_number').default(1).notNull(),
  imageUrl: text('image_url').notNull(),
  aspectRatio: doublePrecision('aspect_ratio').default(1.414).notNull(),
  width: integer('width'),
  height: integer('height'),
});

/** Product options / variants, e.g. [{ "label": "Size", "value": "500 g" }] */
export interface ProductOption {
  label: string;
  value: string;
}

export const products = pgTable('products', {
  id: text('id').primaryKey(),
  /** Products belong to the flyer they were parsed from / created for. */
  flyerId: text('flyer_id').references(() => flyers.id, { onDelete: 'cascade' }),
  merchantId: text('merchant_id').references(() => merchants.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  brand: text('brand').notNull().default(''),
  description: text('description').notNull().default(''),
  /** Null when the flyer shows the product without a price. */
  regularPrice: numeric('regular_price', { precision: 10, scale: 2 }),
  offerPrice: numeric('offer_price', { precision: 10, scale: 2 }),
  unit: text('unit').default('each'),
  category: text('category').notNull().default('General'),
  sku: text('sku'),
  upc: text('upc'),
  options: jsonb('options').$type<ProductOption[]>().default([]).notNull(),
  imageUrl: text('image_url').notNull(),
  /** Third-party web page for this product (http/https only). Null: shoppers get "Share Deal". */
  webUrl: text('web_url'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const hotspots = pgTable('hotspots', {
  id: text('id').primaryKey(),
  flyerId: text('flyer_id')
    .notNull()
    .references(() => flyers.id, { onDelete: 'cascade' }),
  flyerPageId: text('flyer_page_id').references(() => flyerPages.id, { onDelete: 'set null' }),
  productId: text('product_id')
    .notNull()
    .references(() => products.id, { onDelete: 'cascade' }),
  /** Normalized 0–1 coordinates relative to flyer width and height */
  x: doublePrecision('x').notNull(),
  y: doublePrecision('y').notNull(),
  width: doublePrecision('width').notNull(),
  height: doublePrecision('height').notNull(),
  titleOverride: text('title_override'),
  priceOverride: numeric('price_override', { precision: 10, scale: 2 }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export type ExtractionStatus = 'queued' | 'processing' | 'ready' | 'applied' | 'failed';

/** Background flyer-parsing jobs. Also the OCR cache, so an unchanged image is billed once. */
export const flyerExtractionJobs = pgTable(
  'flyer_extraction_jobs',
  {
    id: text('id').primaryKey(),
    flyerId: text('flyer_id')
      .notNull()
      .references(() => flyers.id, { onDelete: 'cascade' }),
    status: text('status').$type<ExtractionStatus>().default('queued').notNull(),
    autoApply: boolean('auto_apply').default(false).notNull(),
    imageUrl: text('image_url').notNull(),
    imageHash: text('image_hash'),
    attempts: integer('attempts').default(0).notNull(),
    availableAt: timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    pagesBilled: integer('pages_billed').default(0).notNull(),
    parserVersion: integer('parser_version'),
    ocrLines: jsonb('ocr_lines').$type<OcrLine[]>(),
    /** Set when AI read the flyer: model and prompt version, with its validated reply. */
    aiEngine: text('ai_engine'),
    aiDeals: jsonb('ai_deals').$type<AiDeal[]>(),
    items: jsonb('items').$type<ExtractedItem[]>().default([]).notNull(),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [
    index('flyer_extraction_jobs_flyer_idx').on(t.flyerId, t.createdAt),
    index('flyer_extraction_jobs_status_idx').on(t.status, t.availableAt),
    index('flyer_extraction_jobs_hash_idx').on(t.imageHash),
    uniqueIndex('flyer_extraction_jobs_active_idx')
      .on(t.flyerId)
      .where(sql`${t.status} in ('queued', 'processing')`),
  ],
);

export const deals = pgTable('deals', {
  id: text('id').primaryKey(),
  merchantId: text('merchant_id').references(() => merchants.id, { onDelete: 'cascade' }),
  productId: text('product_id').references(() => products.id, { onDelete: 'set null' }),
  flyerId: text('flyer_id').references(() => flyers.id, { onDelete: 'set null' }),
  title: text('title').notNull(),
  details: text('details'),
  priceText: text('price_text').notNull(),
  discountPercent: integer('discount_percent'),
  badgeText: text('badge_text'),
  imageUrl: text('image_url').notNull(),
  isFeatured: boolean('is_featured').default(false).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  /** Null for accounts that only sign in with Google: password login is then refused. */
  passwordHash: text('password_hash'),
  name: text('name').notNull(),
  role: text('role').notNull().default('user'), // 'admin' | 'user'
  phone: text('phone'),
  avatarUrl: text('avatar_url'),
  isActive: boolean('is_active').notNull().default(true),
  /** Google account id (the `sub` claim); set once the account has signed in with Google. */
  googleSub: text('google_sub').unique(),
  emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
  /** Slug of the city picked on the neighbourhood screen, e.g. `markham-on`. City only, never coordinates. */
  preferredCityId: text('preferred_city_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Mobile sessions. Only a SHA-256 of the token is stored. Each rotation keeps the family id;
 * presenting an already-used token revokes the whole family (it was stolen or replayed).
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    familyId: text('family_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('refresh_tokens_user_idx').on(t.userId), index('refresh_tokens_family_idx').on(t.familyId)],
);

/** Single-use password reset links. Only a SHA-256 of the token is stored. */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [index('password_reset_tokens_user_idx').on(t.userId, t.createdAt)],
);

// Relations
export const storeLocationsRelations = relations(storeLocations, ({ one, many }) => ({
  merchant: one(merchants, {
    fields: [storeLocations.merchantId],
    references: [merchants.id],
  }),
  flyers: many(flyers),
}));

export const merchantsRelations = relations(merchants, ({ many, one }) => ({
  locations: many(storeLocations),
  flyers: many(flyers),
  products: many(products),
  deals: many(deals),
  category: one(categories, {
    fields: [merchants.categoryId],
    references: [categories.id],
  }),
}));

export const flyersRelations = relations(flyers, ({ one, many }) => ({
  merchant: one(merchants, {
    fields: [flyers.merchantId],
    references: [merchants.id],
  }),
  storeLocation: one(storeLocations, {
    fields: [flyers.storeLocationId],
    references: [storeLocations.id],
  }),
  pages: many(flyerPages),
  hotspots: many(hotspots),
  products: many(products),
}));

export const flyerPagesRelations = relations(flyerPages, ({ one, many }) => ({
  flyer: one(flyers, {
    fields: [flyerPages.flyerId],
    references: [flyers.id],
  }),
  hotspots: many(hotspots),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  merchant: one(merchants, {
    fields: [products.merchantId],
    references: [merchants.id],
  }),
  flyer: one(flyers, {
    fields: [products.flyerId],
    references: [flyers.id],
  }),
  hotspots: many(hotspots),
  deals: many(deals),
}));

export const hotspotsRelations = relations(hotspots, ({ one }) => ({
  flyer: one(flyers, {
    fields: [hotspots.flyerId],
    references: [flyers.id],
  }),
  page: one(flyerPages, {
    fields: [hotspots.flyerPageId],
    references: [flyerPages.id],
  }),
  product: one(products, {
    fields: [hotspots.productId],
    references: [products.id],
  }),
}));

export const dealsRelations = relations(deals, ({ one }) => ({
  merchant: one(merchants, {
    fields: [deals.merchantId],
    references: [merchants.id],
  }),
  product: one(products, {
    fields: [deals.productId],
    references: [products.id],
  }),
  flyer: one(flyers, {
    fields: [deals.flyerId],
    references: [flyers.id],
  }),
}));
