-- 0012: words on the watch list (additive). Someone watches a word such as "milk" and sees every
-- matching deal, unlike price_watches, which follows one product at one chain.

BEGIN;

CREATE TABLE IF NOT EXISTS watch_words (
  id text NOT NULL,
  user_id text NOT NULL,
  word text NOT NULL,
  word_key text NOT NULL,
  min_cents integer,
  max_cents integer,
  favorites_only boolean NOT NULL DEFAULT false,
  sort text NOT NULL DEFAULT 'price',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT watch_words_pkey PRIMARY KEY (id),
  CONSTRAINT watch_words_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT watch_words_range_check
    CHECK (min_cents >= 0 AND max_cents >= 0 AND min_cents <= max_cents)
);
CREATE UNIQUE INDEX IF NOT EXISTS watch_words_user_word_idx ON watch_words (user_id, word_key);

COMMIT;
