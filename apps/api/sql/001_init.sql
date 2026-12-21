CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_batting TEXT NOT NULL,
  team_bowling TEXT NOT NULL,
  overs_per_innings INTEGER NOT NULL DEFAULT 2 CHECK (overs_per_innings > 0),
  max_wickets INTEGER NOT NULL DEFAULT 10 CHECK (max_wickets > 0),
  current_game INTEGER NOT NULL DEFAULT 1 CHECK (current_game > 0),
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  current_innings SMALLINT NOT NULL DEFAULT 1 CHECK (current_innings IN (1, 2)),
  runs INTEGER NOT NULL DEFAULT 0 CHECK (runs >= 0),
  wickets INTEGER NOT NULL DEFAULT 0 CHECK (wickets >= 0),
  legal_balls INTEGER NOT NULL DEFAULT 0 CHECK (legal_balls >= 0),
  target INTEGER CHECK (target IS NULL OR target > 0),
  batter_index INTEGER NOT NULL DEFAULT 0 CHECK (batter_index >= 0),
  bowler_index INTEGER NOT NULL DEFAULT 0 CHECK (bowler_index >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq > 0),
  game_number INTEGER NOT NULL CHECK (game_number > 0),
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_number INTEGER NOT NULL CHECK (over_number > 0),
  batter_id TEXT NOT NULL,
  batter_name TEXT NOT NULL,
  bowler_id TEXT NOT NULL,
  bowler_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('legal', 'wide', 'no-ball')),
  total_runs INTEGER NOT NULL CHECK (total_runs >= 0),
  batter_runs INTEGER NOT NULL CHECK (batter_runs >= 0 AND batter_runs <= total_runs),
  wicket BOOLEAN NOT NULL DEFAULT FALSE,
  dismissal_kind TEXT,
  dismissed_batter_id TEXT,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (match_id, seq),
  CHECK (kind = 'legal' OR total_runs > 0)
);

CREATE INDEX IF NOT EXISTS balls_match_game_innings_over_idx
  ON balls (match_id, game_number, innings, over_number);

CREATE TABLE IF NOT EXISTS commentary_jobs (
  id BIGSERIAL PRIMARY KEY,
  match_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  commentary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq),
  FOREIGN KEY (match_id, seq) REFERENCES balls(match_id, seq) ON DELETE CASCADE
);
