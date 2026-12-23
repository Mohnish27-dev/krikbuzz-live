CREATE TABLE predictions (
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game_number INTEGER NOT NULL CHECK (game_number > 0),
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_number INTEGER NOT NULL CHECK (over_number > 0),
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scored', 'void')),
  points INTEGER CHECK (points IN (0, 3, 10)),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  scored_at TIMESTAMPTZ,
  -- One prediction per fan per over, even when two requests arrive together.
  PRIMARY KEY (user_id, match_id, game_number, innings, over_number),
  -- Only a scored prediction has points and a scoring time.
  CHECK ((status = 'scored') = (points IS NOT NULL)),
  CHECK ((status = 'scored') = (scored_at IS NOT NULL))
);

-- Scoring one over only looks for the rows still waiting for it.
CREATE INDEX predictions_pending_over_idx
  ON predictions (match_id, game_number, innings, over_number)
  WHERE status = 'pending';
