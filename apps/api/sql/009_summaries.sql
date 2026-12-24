-- One AI summary for each finished innings. The row is made in the same transaction as the
-- ball that ends the innings, so innings that ended before this migration have none.
CREATE TABLE innings_summaries (
  match_id TEXT NOT NULL,
  game_number INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  -- The batting side. The teams swap for the next innings, and balls do not name them.
  team TEXT NOT NULL,
  final_seq INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  highlights JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (match_id, game_number, innings),
  FOREIGN KEY (match_id, final_seq) REFERENCES balls(match_id, seq) ON DELETE CASCADE,
  CHECK ((status = 'done') = (highlights IS NOT NULL))
);

-- The sweep looks for recent pending rows, and fans read the newest finished ones of a match.
CREATE INDEX innings_summaries_pending_idx ON innings_summaries (created_at)
  WHERE status = 'pending';
CREATE INDEX innings_summaries_done_idx ON innings_summaries (match_id, final_seq)
  WHERE status = 'done';
