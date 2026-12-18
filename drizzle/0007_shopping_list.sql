-- 0007: shopping lists (additive). product_id has no foreign key on purpose: an item outlives
-- the weekly flyer it came from. Also indexes the hotspot foreign keys the lookups use.

BEGIN;

CREATE TABLE IF NOT EXISTS shopping_list_items (
  user_id text NOT NULL,
  product_id text NOT NULL,
  quantity integer NOT NULL DEFAULT 1,
  completed_at timestamptz,
  source text NOT NULL DEFAULT 'flyer',
  flyer_id text,
  merchant_id text,
  merchant_name text NOT NULL,
  name text NOT NULL,
  brand text NOT NULL DEFAULT '',
  unit text,
  image_url text NOT NULL,
  price_cents integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopping_list_items_pk PRIMARY KEY (user_id, product_id),
  CONSTRAINT shopping_list_items_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT shopping_list_items_quantity_check CHECK (quantity BETWEEN 1 AND 99)
);

CREATE INDEX IF NOT EXISTS hotspots_flyer_idx ON hotspots (flyer_id);
CREATE INDEX IF NOT EXISTS hotspots_product_idx ON hotspots (product_id);

COMMIT;
