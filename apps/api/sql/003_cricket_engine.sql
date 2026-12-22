ALTER TABLE matches RENAME COLUMN batter_index TO striker_index;
ALTER TABLE matches
  ADD COLUMN non_striker_index INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN next_batter_index INTEGER NOT NULL DEFAULT 2,
  ADD COLUMN legacy_dismissals INTEGER[] NOT NULL DEFAULT '{}',
  ADD CHECK (max_wickets <= 10);

-- Day 1 cycled through the XI, so its counter cannot identify the pair.
-- Reserve the first two surviving players, preserving the last batter's
-- end when possible. All Day 1 IDs have a one-based roster suffix.
WITH active AS (
  SELECT m.id,
    ARRAY(
      SELECT DISTINCT split_part(b.dismissed_batter_id, '-', 2)::integer - 1
      FROM balls b WHERE b.match_id = m.id AND b.game_number = m.current_game
        AND b.innings = m.current_innings AND b.wicket AND b.dismissed_batter_id IS NOT NULL
    ) AS dismissed,
    CASE WHEN NOT last_ball.wicket THEN split_part(last_ball.batter_id, '-', 2)::integer - 1 END AS facing,
    ((last_ball.total_runs - (last_ball.kind <> 'legal')::int) % 2 = 1)
      <> (last_ball.kind = 'legal' AND m.legal_balls % 6 = 0) AS swap
  FROM matches m LEFT JOIN balls last_ball ON last_ball.match_id = m.id
    AND last_ball.seq = m.last_seq AND last_ball.game_number = m.current_game
    AND last_ball.innings = m.current_innings
), pairs AS (
  SELECT *, ARRAY(
    SELECT i FROM generate_series(0, 10) i WHERE i <> ALL(dismissed)
    ORDER BY i
  ) AS available FROM active
)
UPDATE matches m SET
  striker_index = CASE WHEN COALESCE(swap,false) <> COALESCE(facing = available[2],false) THEN available[2] ELSE available[1] END,
  non_striker_index = CASE WHEN COALESCE(swap,false) <> COALESCE(facing = available[2],false) THEN available[1] ELSE available[2] END,
  next_batter_index = COALESCE(available[3], 11),
  legacy_dismissals = dismissed
FROM pairs WHERE pairs.id = m.id;

ALTER TABLE matches ADD CHECK (
  non_striker_index >= 0 AND striker_index <> non_striker_index
  AND next_batter_index BETWEEN 2 AND 11
  AND striker_index < next_batter_index AND non_striker_index < next_batter_index
);

CREATE TABLE game_results (
  match_id TEXT NOT NULL,
  game_number INTEGER NOT NULL CHECK (game_number > 0),
  final_seq INTEGER NOT NULL,
  first_team TEXT NOT NULL,
  first_runs INTEGER NOT NULL CHECK (first_runs >= 0),
  second_team TEXT NOT NULL,
  second_runs INTEGER NOT NULL CHECK (second_runs >= 0),
  winner TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('runs', 'wickets', 'tie')),
  margin INTEGER NOT NULL CHECK (margin >= 0),
  PRIMARY KEY (match_id, game_number),
  FOREIGN KEY (match_id, final_seq) REFERENCES balls(match_id, seq) ON DELETE CASCADE,
  CHECK (
    (outcome = 'tie' AND winner IS NULL AND margin = 0 AND first_runs = second_runs)
    OR (outcome = 'runs' AND winner IS NOT NULL AND winner = first_team
        AND margin = first_runs - second_runs AND margin > 0)
    OR (outcome = 'wickets' AND winner IS NOT NULL AND winner = second_team
        AND second_runs > first_runs AND margin > 0)
  )
);
