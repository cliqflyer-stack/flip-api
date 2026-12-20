-- 0010: SwippeAI search history (additive). One row per search, written only for signed-in
-- shoppers. `products` is a copy of what was found, because weekly flyers get deleted.

BEGIN;

CREATE TABLE IF NOT EXISTS ai_search_history (
  user_id text NOT NULL,
  id text NOT NULL,
  query text NOT NULL,
  query_key text NOT NULL,
  products jsonb NOT NULL DEFAULT '[]'::jsonb,
  searched_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_search_history_pk PRIMARY KEY (user_id, id),
  CONSTRAINT ai_search_history_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS ai_search_history_user_time_idx
  ON ai_search_history (user_id, searched_at);

COMMIT;
