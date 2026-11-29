-- 0003: background flyer-parsing jobs (additive only; safe with the previous API release).

BEGIN;

CREATE TABLE IF NOT EXISTS flyer_extraction_jobs (
  id text PRIMARY KEY,
  flyer_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  auto_apply boolean NOT NULL DEFAULT false,
  image_url text NOT NULL,
  image_hash text,
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  pages_billed integer NOT NULL DEFAULT 0,
  parser_version integer,
  ocr_lines jsonb,
  ai_engine text,
  ai_deals jsonb,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  error_code text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT flyer_extraction_jobs_flyer_id_flyers_id_fk
    FOREIGN KEY (flyer_id) REFERENCES flyers(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS flyer_extraction_jobs_flyer_idx ON flyer_extraction_jobs (flyer_id, created_at);
CREATE INDEX IF NOT EXISTS flyer_extraction_jobs_status_idx ON flyer_extraction_jobs (status, available_at);
CREATE INDEX IF NOT EXISTS flyer_extraction_jobs_hash_idx ON flyer_extraction_jobs (image_hash);
CREATE UNIQUE INDEX IF NOT EXISTS flyer_extraction_jobs_active_idx
  ON flyer_extraction_jobs (flyer_id) WHERE status IN ('queued', 'processing');

COMMIT;
