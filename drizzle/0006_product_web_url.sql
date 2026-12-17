-- 0006: optional third-party web page for a product (additive). The previous API release never
-- reads or writes the column, so it keeps working while this runs.

BEGIN;

ALTER TABLE products ADD COLUMN IF NOT EXISTS web_url text;

COMMIT;
