-- The sweep looks for recent pending jobs. A live site keeps a large backlog of old ones,
-- which this index skips.
CREATE INDEX commentary_jobs_pending_idx ON commentary_jobs (created_at)
  WHERE status = 'pending';
-- The newest finished lines of one match, without walking over its unfinished jobs.
CREATE INDEX commentary_jobs_done_idx ON commentary_jobs (match_id, seq)
  WHERE status = 'done';
