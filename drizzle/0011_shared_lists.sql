-- 0011: shared shopping lists (additive). A shared list stays under its owner's user_id in
-- shopping_list_items; the other people point to the owner here. Somebody without a row uses
-- their own list, so nothing changes for lists that are not shared.

BEGIN;

CREATE TABLE IF NOT EXISTS shopping_list_members (
  user_id text NOT NULL,
  owner_id text NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopping_list_members_pkey PRIMARY KEY (user_id),
  CONSTRAINT shopping_list_members_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT shopping_list_members_owner_id_users_id_fk
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT shopping_list_members_not_self_check CHECK (user_id <> owner_id)
);
CREATE INDEX IF NOT EXISTS shopping_list_members_owner_idx ON shopping_list_members (owner_id);

CREATE TABLE IF NOT EXISTS shopping_list_invites (
  id text NOT NULL,
  inviter_id text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT shopping_list_invites_pkey PRIMARY KEY (id),
  CONSTRAINT shopping_list_invites_token_hash_unique UNIQUE (token_hash),
  CONSTRAINT shopping_list_invites_inviter_id_users_id_fk
    FOREIGN KEY (inviter_id) REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS shopping_list_invites_inviter_idx ON shopping_list_invites (inviter_id);

COMMIT;
