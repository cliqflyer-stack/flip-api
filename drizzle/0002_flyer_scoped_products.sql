-- 0002: products belong to a flyer; UPC + options on products;
-- privacy policy / terms URLs on franchises and stores (static defaults).

BEGIN;

-- Products -> flyer scope
ALTER TABLE products ADD COLUMN IF NOT EXISTS flyer_id text REFERENCES flyers(id) ON DELETE CASCADE;
ALTER TABLE products ADD COLUMN IF NOT EXISTS upc text;
ALTER TABLE products ADD COLUMN IF NOT EXISTS options jsonb NOT NULL DEFAULT '[]'::jsonb;
CREATE INDEX IF NOT EXISTS products_flyer_id_idx ON products (flyer_id);

-- Backfill: attach each existing product to the first flyer that maps it.
UPDATE products p
SET flyer_id = h.flyer_id
FROM (
  SELECT DISTINCT ON (product_id) product_id, flyer_id
  FROM hotspots
  ORDER BY product_id, created_at
) h
WHERE p.id = h.product_id AND p.flyer_id IS NULL;

-- Franchise legal URLs (static defaults, applied to existing rows too)
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS privacy_policy_url text NOT NULL DEFAULT 'https://flip.app/privacy';
ALTER TABLE merchants ADD COLUMN IF NOT EXISTS terms_url text NOT NULL DEFAULT 'https://flip.app/terms';
UPDATE merchants SET privacy_policy_url = 'https://flip.app/privacy' WHERE privacy_policy_url IS NULL OR privacy_policy_url = '';
UPDATE merchants SET terms_url = 'https://flip.app/terms' WHERE terms_url IS NULL OR terms_url = '';

-- Store-level overrides (null = inherit franchise)
ALTER TABLE store_locations ADD COLUMN IF NOT EXISTS privacy_policy_url text;
ALTER TABLE store_locations ADD COLUMN IF NOT EXISTS terms_url text;

COMMIT;
