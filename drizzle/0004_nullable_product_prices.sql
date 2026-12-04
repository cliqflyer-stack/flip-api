-- 0004: products may be shown on a flyer without a price (additive: only relaxes NOT NULL).
-- Existing rows are untouched. The previous API release keeps working because it always
-- writes both prices; only clients reading products created after this need to accept null.

BEGIN;

ALTER TABLE products ALTER COLUMN offer_price DROP NOT NULL;
ALTER TABLE products ALTER COLUMN regular_price DROP NOT NULL;

COMMIT;
