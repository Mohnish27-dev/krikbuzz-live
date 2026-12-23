-- The leaderboard reads one game's scored rows. The primary key starts with user_id, so
-- without this index every board would scan every prediction ever made.
CREATE INDEX predictions_scored_game_idx
  ON predictions (match_id, game_number)
  WHERE status = 'scored';
