-- 0009: phones that receive price alerts, and the alert send queue (additive).

BEGIN;

CREATE TABLE IF NOT EXISTS push_devices (
  id text PRIMARY KEY,
  user_id text NOT NULL,
  token text NOT NULL,
  platform text NOT NULL,
  family_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT push_devices_user_id_users_id_fk
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT push_devices_token_unique UNIQUE (token)
);
CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices (user_id);
CREATE INDEX IF NOT EXISTS push_devices_family_idx ON push_devices (family_id);

CREATE TABLE IF NOT EXISTS price_alerts (
  id text PRIMARY KEY,
  watch_id text NOT NULL,
  device_id text NOT NULL,
  price_cents integer NOT NULL,
  product_id text NOT NULL,
  flyer_id text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0,
  ticket_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT price_alerts_watch_id_price_watches_id_fk
    FOREIGN KEY (watch_id) REFERENCES price_watches(id) ON DELETE CASCADE,
  CONSTRAINT price_alerts_device_id_push_devices_id_fk
    FOREIGN KEY (device_id) REFERENCES push_devices(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS price_alerts_status_idx ON price_alerts (status, updated_at);
CREATE INDEX IF NOT EXISTS price_alerts_watch_idx ON price_alerts (watch_id);
CREATE INDEX IF NOT EXISTS price_alerts_device_idx ON price_alerts (device_id);

COMMIT;
