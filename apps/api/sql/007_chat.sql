CREATE TABLE chat_messages (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 240),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- History reads the last 50 messages of one match.
CREATE INDEX chat_messages_match_idx ON chat_messages (match_id, id DESC);

-- The chat rate limit when Redis cannot count it: when each fan's recent messages came.
CREATE TABLE chat_limits (
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  recent TIMESTAMPTZ[] NOT NULL
);
