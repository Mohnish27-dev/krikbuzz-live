-- One row per browser: the push service gives each browser one endpoint, and it follows
-- one match and one fan at a time.
CREATE TABLE push_subscriptions (
  id BIGSERIAL PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE
    CHECK (char_length(endpoint) <= 2048 AND endpoint LIKE 'https://%'),
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  -- The browser's public key (65 bytes) and secret (16 bytes), in base64url.
  p256dh TEXT NOT NULL CHECK (char_length(p256dh) = 87),
  auth TEXT NOT NULL CHECK (char_length(auth) = 22),
  -- NULL means every wicket; a name means only the wickets that team loses.
  team TEXT CHECK (char_length(team) BETWEEN 1 AND 100),
  every_minutes SMALLINT NOT NULL CHECK (every_minutes IN (0, 5, 15)),
  last_sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX push_subscriptions_match_idx ON push_subscriptions (match_id);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions (user_id);
