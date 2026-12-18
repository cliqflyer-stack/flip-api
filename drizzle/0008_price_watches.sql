-- 0008: watch list (additive). A watch follows match_key at one chain, because every flyer
-- creates new product rows.

BEGIN;

CREATE TABLE IF NOT EXISTS price_watches (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  merchant_id text NOT NULL,
  match_key text NOT NULL,
  upc text,
  product_id text NOT NULL,
  flyer_id text,
  name text NOT NULL,
  unit text,
  image_url text NOT NULL,
  baseline_cents integer NOT NULL,
  notify boolean NOT NULL DEFAULT false,
  last_notified_cents integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT price_watches_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT price_watches_merchant_id_merchants_id_fk
    FOREIGN KEY (merchant_id) REFERENCES merchants(id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS price_watches_user_product_idx
  ON price_watches (user_id, merchant_id, match_key);
CREATE INDEX IF NOT EXISTS price_watches_merchant_idx ON price_watches (merchant_id);

COMMIT;
