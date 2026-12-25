import {
  mapBallRow,
  mapChatRow,
  mapLeaderboardRow,
  mapMatchRow,
  mapPredictionRow,
  mapUserRow,
  formatOvers,
} from './db.js';
import { CHAT_LIMIT, CHAT_WINDOW_MS } from './limiter.js';
import { BUCKETS, openOver, pointsFor, rejectionFor } from './predictions.js';

function mapResultRow(row) {
  if (!row) return null;
  return {
    matchId: row.match_id,
    gameNumber: row.game_number,
    finalSeq: row.final_seq,
    firstTeam: row.first_team,
    firstRuns: row.first_runs,
    secondTeam: row.second_team,
    secondRuns: row.second_runs,
    winner: row.winner,
    outcome: row.outcome,
    margin: row.margin,
  };
}

// One statement keeps the summary consistent without fetching full histories.
const summarySql = `SELECT m.*,
  ARRAY(SELECT json_build_object('seq', b.seq, 'kind', b.kind, 'totalRuns', b.total_runs, 'wicket', b.wicket)
        FROM balls b WHERE b.match_id = m.id AND b.game_number = m.current_game
          AND b.innings = m.current_innings ORDER BY b.seq DESC LIMIT 6) AS recent,
  (SELECT row_to_json(r) FROM game_results r WHERE r.match_id = m.id
   ORDER BY r.game_number DESC LIMIT 1) AS latest
  FROM matches m`;

function mapSummaryRow(row) {
  if (!row) return null;
  return {
    ...mapMatchRow(row),
    recentBalls: row.recent.reverse(),
    lastResult: mapResultRow(row.latest),
  };
}

// The public shape of the innings summaries in `from`, newest first. The score is added up
// from the innings' own balls.
const inningsSummarySql = (from) => `
  SELECT s.game_number, s.innings, s.team, s.final_seq, s.highlights,
    SUM(b.total_runs)::int AS runs,
    COUNT(*) FILTER (WHERE b.wicket)::int AS wickets,
    COUNT(*) FILTER (WHERE b.kind = 'legal')::int AS legal_balls
  FROM ${from} s JOIN balls b USING (match_id, game_number, innings)
  GROUP BY s.game_number, s.innings, s.team, s.final_seq, s.highlights
  ORDER BY s.final_seq DESC`;

function mapInningsSummary(row) {
  return {
    game: row.game_number,
    innings: row.innings,
    team: row.team,
    runs: row.runs,
    wickets: row.wickets,
    overs: formatOvers(row.legal_balls),
    highlights: row.highlights,
    seq: row.final_seq,
  };
}

// Google's daily quotas reset at midnight Pacific time. Takes an SQL expression for the
// instant, so that a test can ask about fixed ones.
export const pacificDay = (instant) => `(${instant} AT TIME ZONE 'America/Los_Angeles')::date`;
// The database clock is used.
const PACIFIC_DAY = pacificDay('NOW()');

const BOARD_SIZE = 10;
const PUSH_PER_USER = 10;
const CHAT_HISTORY = 50;
const COMMENTARY_HISTORY = 1000;
const SUMMARY_HISTORY = 4;

// $2 is the window in milliseconds. clock_timestamp is read after the row lock is held.
const chatWindowStart = "clock_timestamp() - $2 * INTERVAL '1 millisecond'";
// Adds now to the fan's recent messages, unless the window is already full. The conflicting
// row is locked, so messages sent at once are counted one after another.
const takeChatTurnSql = `
  INSERT INTO chat_limits AS l (user_id, recent) VALUES ($1, ARRAY[clock_timestamp()])
  ON CONFLICT (user_id) DO UPDATE SET
    recent = ARRAY(SELECT t FROM unnest(l.recent) t WHERE t > ${chatWindowStart})
      || clock_timestamp()
  WHERE (SELECT COUNT(*) FROM unnest(l.recent) t WHERE t > ${chatWindowStart}) < $3`;
// How long until the oldest message leaves the window.
const chatWaitSql = `
  SELECT EXTRACT(EPOCH FROM MIN(t) - (${chatWindowStart})) * 1000 AS ms
  FROM chat_limits, unnest(recent) t WHERE user_id = $1 AND t > ${chatWindowStart}`;

const pushColumns = 'team, every_minutes AS "everyMinutes"';
// The same browser again updates its row. A new fan or match starts its time limit afresh,
// and for a new fan the row also counts as new.
const savePushSql = `
  INSERT INTO push_subscriptions AS s
    (endpoint, user_id, match_id, p256dh, auth, team, every_minutes)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (endpoint) DO UPDATE SET
    user_id = EXCLUDED.user_id, match_id = EXCLUDED.match_id, p256dh = EXCLUDED.p256dh,
    auth = EXCLUDED.auth, team = EXCLUDED.team, every_minutes = EXCLUDED.every_minutes,
    last_sent_at = CASE WHEN s.user_id = EXCLUDED.user_id AND s.match_id = EXCLUDED.match_id
      THEN s.last_sent_at END,
    created_at = CASE WHEN s.user_id = EXCLUDED.user_id THEN s.created_at ELSE NOW() END
  RETURNING id, ${pushColumns}`;
// Keeps the row just saved and the newest others. The outer user_id is checked again after a
// wait for a row lock, so a row that has just moved to another fan stays.
const trimPushSql = `
  DELETE FROM push_subscriptions WHERE user_id = $1 AND id IN (
    SELECT id FROM push_subscriptions WHERE user_id = $1 AND id <> $2
    ORDER BY created_at DESC, id DESC OFFSET $3)`;
// Choosing and marking are one statement, so two wickets cannot both pass the same time
// limit. It never waits for a row lock, so it cannot deadlock with a save: a row that is
// being written is left out of this wicket.
const claimPushSql = `
  WITH due AS MATERIALIZED (
    SELECT id FROM push_subscriptions
    WHERE match_id = $1 AND (team IS NULL OR team = $2)
      AND (every_minutes = 0 OR last_sent_at IS NULL
        OR last_sent_at <= NOW() - every_minutes * INTERVAL '1 minute')
    FOR UPDATE SKIP LOCKED
  )
  UPDATE push_subscriptions s SET last_sent_at = NOW()
  FROM due WHERE s.id = due.id
  RETURNING s.endpoint, s.p256dh, s.auth`;

// Ties share a rank (1-1-3); name and id only fix the order in which tied fans are listed.
// Returns the top rows, plus the row of $3 wherever it stands.
const boardSql = `
  WITH ranked AS (
    SELECT p.user_id, u.name, SUM(p.points)::int AS points, COUNT(*)::int AS predictions,
      RANK() OVER (ORDER BY SUM(p.points) DESC)::int AS rank
    FROM predictions p JOIN users u ON u.id = p.user_id
    WHERE p.match_id = $1 AND p.game_number = $2 AND p.status = 'scored'
    GROUP BY p.user_id, u.name
  ), listed AS (
    SELECT *, ROW_NUMBER() OVER (ORDER BY rank, name, user_id)::int AS position,
      COUNT(*) OVER ()::int AS players
    FROM ranked
  )
  SELECT *, user_id = $3 AS is_me FROM listed
  WHERE position <= $4 OR user_id = $3
  ORDER BY position`;

async function readBoard(client, matchId, game, userId = null) {
  const { rows } = await client.query(boardSql, [matchId, game, userId, BOARD_SIZE]);
  const me = rows.find((row) => row.is_me);
  return {
    game,
    players: rows[0]?.players ?? 0,
    entries: rows.filter((row) => row.position <= BOARD_SIZE).map(mapLeaderboardRow),
    me: me ? mapLeaderboardRow(me) : null,
  };
}

async function readLastGame(client, matchId, game) {
  if (game < 1) return null;
  const { players, entries } = await readBoard(client, matchId, game);
  return { game, players, entries: entries.filter((entry) => entry.rank <= 3) };
}

// Runs inside the ball's transaction, so a crash can neither skip nor repeat it.
// Returns true when it scored at least one prediction.
async function settlePredictions(client, before, ball, nextMatch) {
  const overComplete = ball.kind === 'legal' && (before.legalBalls + 1) % 6 === 0;
  const inningsEnded = nextMatch.currentInnings !== before.currentInnings;
  // Most balls settle nothing and add no query.
  if (!overComplete && !inningsEnded) return false;
  let scored = 0;
  const over = [before.id, ball.gameNumber, ball.innings, ball.overNumber];

  if (overComplete) {
    const { rows } = await client.query(
      `SELECT SUM(total_runs)::int AS runs FROM balls
       WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND over_number = $4`,
      over,
    );
    // What each bucket earns, in BUCKETS order, so the rule lives only in JavaScript.
    const points = BUCKETS.map((bucket) => pointsFor(bucket, rows[0].runs));
    const update = await client.query(
      `UPDATE predictions SET status = 'scored', scored_at = NOW(),
         points = CASE bucket WHEN '0-5' THEN $5::int WHEN '6-10' THEN $6::int ELSE $7::int END
       WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND over_number = $4
         AND status = 'pending'`,
      [...over, ...points],
    );
    scored = update.rowCount;
  }

  // What is still pending from this over onwards will never be completed.
  if (inningsEnded) {
    await client.query(
      `UPDATE predictions SET status = 'void'
       WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND over_number >= $4
         AND status = 'pending'`,
      over,
    );
  }
  return scored > 0;
}

async function insertPrediction(client, { userId, matchId, innings, over, bucket }) {
  // Holds off deletion of the user, and is taken before the match lock to keep that lock short.
  const user = await client.query('SELECT 1 FROM users WHERE id = $1 FOR KEY SHARE', [userId]);
  if (user.rowCount === 0) return { rejected: 'no-user' };

  // The same lock as commitNextBall: this prediction and a ball happen one after the other.
  const locked = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [matchId]);
  if (locked.rowCount === 0) throw new Error(`Match not found: ${matchId}`);
  const match = mapMatchRow(locked.rows[0]);

  // A separate statement, so it sees a ball committed while we waited for the lock.
  // A wide or no-ball starts the over without changing legal_balls.
  const started = await client.query(
    `SELECT 1 FROM balls
     WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND over_number = $4 LIMIT 1`,
    [matchId, match.currentGame, match.currentInnings, Math.floor(match.legalBalls / 6) + 1],
  );
  const rejected = rejectionFor({ innings, over }, openOver(match, started.rowCount > 0));
  if (rejected) return { rejected };

  const inserted = await client.query(
    `INSERT INTO predictions (user_id, match_id, game_number, innings, over_number, bucket)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [userId, matchId, match.currentGame, innings, over, bucket],
  );
  if (inserted.rowCount === 0) return { rejected: 'duplicate' };
  return { prediction: mapPredictionRow(inserted.rows[0]) };
}

export function createPgStore(pool) {
  async function readSnapshot(matchId, read) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows } = await client.query('SELECT * FROM matches WHERE id = $1', [matchId]);
      const match = mapMatchRow(rows[0]);
      const snapshot = match ? await read(client, match) : null;
      await client.query('COMMIT');
      return snapshot;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // For bookkeeping, which must not keep a pool connection when the database hangs.
  async function quickQuery(sql, values) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout = '2s'");
      const result = await client.query(sql, values);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  // REST and WebSocket replay share the same committed high-water mark.
  function getSnapshotAndBallsSince(matchId, since = 0) {
    return readSnapshot(matchId, async (client, match) => {
      // A safe JS integer can exceed the range of PostgreSQL's integer seq.
      if (since >= match.lastSeq) return { match, highestSeq: match.lastSeq, balls: [] };
      const { rows } = await client.query(
        `SELECT * FROM balls WHERE match_id = $1 AND seq > $2 AND seq <= $3 ORDER BY seq ASC`,
        [matchId, since, match.lastSeq],
      );
      return { match, highestSeq: match.lastSeq, balls: rows.map(mapBallRow) };
    });
  }

  return {
    // Session locks survive COMMIT. Use the owning connection for every delivery
    // so a disconnected owner can never write through a different pool client.
    async tryAcquireSimulator(matchId, onLost) {
      const client = await pool.connect();
      let closed = false;
      function close(destroy) {
        if (closed) return;
        closed = true;
        client.off('error', lost);
        client.off('end', lost);
        client.release(destroy);
      }
      function lost(error) {
        if (closed) return;
        close(true);
        onLost(error ?? new Error('Simulator connection ended'));
      }
      client.on('error', lost);
      client.on('end', lost);
      try {
        const lock = await client.query(
          "SELECT pg_try_advisory_lock(hashtextextended('krikbuzz:simulator:' || $1::text, 0)) AS acquired",
          [matchId],
        );
        if (!lock.rows[0].acquired) {
          close(false);
          return null;
        }
      } catch (error) {
        close(true);
        throw error;
      }
      return {
        commitNextBall: (id, buildNext) => {
          if (closed || id !== matchId) throw new Error('No simulator lock for this match');
          return this.commitNextBall(id, buildNext, client);
        },
        async release() {
          if (closed) return;
          try {
            await client.query(
              "SELECT pg_advisory_unlock(hashtextextended('krikbuzz:simulator:' || $1::text, 0))",
              [matchId],
            );
          } finally {
            // Discard the session even if unlock failed.
            close(true);
          }
        },
      };
    },

    async createUser({ email, passwordHash, name, role = 'fan' }) {
      const result = await pool.query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, email, name, role, created_at`,
        [email.trim().toLowerCase(), passwordHash, name.trim(), role],
      );
      return mapUserRow(result.rows[0]);
    },

    async findUserByEmail(email) {
      const result = await pool.query(
        `SELECT id, email, password_hash, name, role, created_at
         FROM users
         WHERE lower(email) = lower($1)`,
        [email.trim()],
      );
      const row = result.rows[0];
      if (!row) return null;
      return {
        ...mapUserRow(row),
        passwordHash: row.password_hash,
      };
    },

    async findUserById(userId) {
      const result = await pool.query(
        `SELECT id, email, name, role, created_at
         FROM users
         WHERE id = $1`,
        [userId],
      );
      return mapUserRow(result.rows[0]);
    },

    async listMatches() {
      const result = await pool.query(summarySql + ' ORDER BY m.id ASC');
      return result.rows.map(mapSummaryRow);
    },

    async getMatch(matchId) {
      const result = await pool.query(summarySql + ' WHERE m.id = $1', [matchId]);
      return mapSummaryRow(result.rows[0]);
    },

    async getBallsSince(matchId, since = 0) {
      const snapshot = await getSnapshotAndBallsSince(matchId, since);
      if (!snapshot) return null;
      return { highestSeq: snapshot.highestSeq, balls: snapshot.balls };
    },

    getSnapshotAndBallsSince,

    getScorecardSnapshot(matchId) {
      return readSnapshot(matchId, async (client, match) => {
        const balls = await client.query(
          `SELECT * FROM balls WHERE match_id = $1 AND game_number = $2 ORDER BY seq ASC`,
          [matchId, match.currentGame],
        );
        const results = await client.query(
          `SELECT * FROM game_results WHERE match_id = $1 ORDER BY game_number DESC LIMIT 5`,
          [matchId],
        );
        return {
          match,
          gameBalls: balls.rows.map(mapBallRow),
          recentResults: results.rows.map(mapResultRow),
        };
      });
    },

    // The current game's board, the last game's top 3 and, with a userId, that fan's row.
    getLeaderboard(matchId, userId = null) {
      return readSnapshot(matchId, async (client, match) => {
        // A hung board read would hold its connection for ever, and a few would use up the
        // pool. Only here: a full replay may rightly take longer.
        await client.query("SET LOCAL statement_timeout = '5s'");
        const { game, players, entries, me } = await readBoard(
          client,
          matchId,
          match.currentGame,
          userId,
        );
        const lastGame = await readLastGame(client, matchId, game - 1);
        return { game, asOf: match.lastSeq, players, entries, lastGame, me };
      });
    },

    async listPredictions(matchId, userId) {
      const result = await pool.query(
        `SELECT * FROM predictions WHERE user_id = $1 AND match_id = $2
         ORDER BY game_number DESC, innings DESC, over_number DESC
         LIMIT 50`,
        [userId, matchId],
      );
      return result.rows.map(mapPredictionRow);
    },

    // Returns { prediction } or { rejected: reason }.
    async createPrediction(input) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const outcome = await insertPrediction(client, input);
        await client.query('COMMIT');
        return outcome;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    // The chat rate limit without Redis. `gone` means there is no account to count for.
    async allowChatMessage(userId) {
      let taken;
      try {
        taken = await quickQuery(takeChatTurnSql, [userId, CHAT_WINDOW_MS, CHAT_LIMIT]);
      } catch (error) {
        // The foreign key: the account was deleted.
        if (error.code === '23503') return { allowed: false, gone: true };
        throw error;
      }
      if (taken.rowCount > 0) return { allowed: true, retryAfterMs: 0 };
      const { rows } = await quickQuery(chatWaitSql, [userId, CHAT_WINDOW_MS]);
      return { allowed: false, retryAfterMs: Number(rows[0].ms) };
    },

    // Returns the stored message, or null when the account no longer exists.
    async addChatMessage({ matchId, userId, text }) {
      const { rows } = await pool.query(
        `WITH added AS (
           INSERT INTO chat_messages (match_id, user_id, text)
           SELECT $1, id, $3 FROM users WHERE id = $2 FOR KEY SHARE
           RETURNING *
         )
         SELECT added.*, u.name FROM added JOIN users u ON u.id = added.user_id`,
        [matchId, userId, text],
      );
      return rows[0] ? mapChatRow(rows[0]) : null;
    },

    // The last messages of a match, oldest first.
    async listChatMessages(matchId) {
      const { rows } = await pool.query(
        `SELECT c.*, u.name FROM chat_messages c JOIN users u ON u.id = c.user_id
         WHERE c.match_id = $1 ORDER BY c.id DESC LIMIT $2`,
        [matchId, CHAT_HISTORY],
      );
      return rows.reverse().map(mapChatRow);
    },

    // The stored ball and how far its commentary job is, or null.
    async getCommentaryJob(matchId, seq) {
      const { rows } = await quickQuery(
        `SELECT b.*, j.status FROM commentary_jobs j JOIN balls b USING (match_id, seq)
         WHERE j.match_id = $1 AND j.seq = $2`,
        [matchId, seq],
      );
      return rows[0] ? { ball: mapBallRow(rows[0]), status: rows[0].status } : null;
    },

    // Returns false when the ball already has its line, so that it is published only once.
    async saveCommentary(matchId, seq, text) {
      const { rowCount } = await quickQuery(
        `UPDATE commentary_jobs SET status = 'done', commentary = $3, updated_at = NOW()
         WHERE match_id = $1 AND seq = $2 AND status <> 'done'`,
        [matchId, seq, text],
      );
      return rowCount > 0;
    },

    // Counts an unusable answer. At `limit` the ball is given up for good.
    async rejectCommentary(matchId, seq, limit) {
      await quickQuery(
        `UPDATE commentary_jobs SET attempts = attempts + 1, updated_at = NOW(),
           status = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE status END
         WHERE match_id = $1 AND seq = $2 AND status = 'pending'`,
        [matchId, seq, limit],
      );
    },

    // Newest first. Nothing older than an hour: it is no longer on anyone's screen, and a
    // live site has a large backlog from before commentary existed.
    async listPendingCommentary(minAgeMs, limit) {
      const { rows } = await quickQuery(
        `SELECT match_id, seq FROM commentary_jobs
         WHERE status = 'pending' AND created_at > NOW() - INTERVAL '1 hour'
           AND created_at <= NOW() - $1 * INTERVAL '1 millisecond'
         ORDER BY created_at DESC, seq DESC LIMIT $2`,
        [minAgeMs, limit],
      );
      return rows.map((row) => ({ matchId: row.match_id, seq: row.seq }));
    },

    // The newest finished lines after `since`, oldest first.
    async listCommentary(matchId, since) {
      const { rows } = await pool.query(
        // bigint: a safe JS integer can exceed the range of the seq column.
        `SELECT seq, commentary AS text FROM commentary_jobs
         WHERE match_id = $1 AND seq > $2::bigint AND status = 'done'
         ORDER BY seq DESC LIMIT $3`,
        [matchId, since, COMMENTARY_HISTORY],
      );
      return rows.reverse();
    },

    // The stored innings, how far its summary is, and for a second innings the result; or null.
    async getSummaryJob(matchId, game, innings) {
      const key = [matchId, game, innings];
      const { rows } = await quickQuery(
        `SELECT status FROM innings_summaries
         WHERE match_id = $1 AND game_number = $2 AND innings = $3`,
        key,
      );
      if (!rows[0]) return null;
      const balls = await quickQuery(
        `SELECT * FROM balls WHERE match_id = $1 AND game_number = $2 AND innings = $3
         ORDER BY seq`,
        key,
      );
      const result =
        innings === 2
          ? await quickQuery(
              'SELECT * FROM game_results WHERE match_id = $1 AND game_number = $2',
              [matchId, game],
            )
          : null;
      return {
        status: rows[0].status,
        balls: balls.rows.map(mapBallRow),
        result: mapResultRow(result?.rows[0]),
      };
    },

    // Returns the summary to publish, or null when the innings already has one.
    async saveSummary(matchId, game, innings, highlights) {
      const { rows } = await quickQuery(
        `WITH saved AS (
           UPDATE innings_summaries SET status = 'done', highlights = $4, updated_at = NOW()
           WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND status <> 'done'
           RETURNING *
         ) ${inningsSummarySql('saved')}`,
        // As text: pg would send a JavaScript array as a PostgreSQL array, not as JSON.
        [matchId, game, innings, JSON.stringify(highlights)],
      );
      return rows[0] ? mapInningsSummary(rows[0]) : null;
    },

    // Counts an unusable answer. At `limit` the innings is given up for good.
    async rejectSummary(matchId, game, innings, limit) {
      await quickQuery(
        `UPDATE innings_summaries SET attempts = attempts + 1, updated_at = NOW(),
           status = CASE WHEN attempts + 1 >= $4 THEN 'failed' ELSE status END
         WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND status = 'pending'`,
        [matchId, game, innings, limit],
      );
    },

    // Newest first, and like commentary nothing older than an hour.
    async listPendingSummaries(minAgeMs, limit) {
      const { rows } = await quickQuery(
        `SELECT match_id, game_number, innings FROM innings_summaries
         WHERE status = 'pending' AND created_at > NOW() - INTERVAL '1 hour'
           AND created_at <= NOW() - $1 * INTERVAL '1 millisecond'
         ORDER BY created_at DESC, final_seq DESC LIMIT $2`,
        [minAgeMs, limit],
      );
      return rows.map((row) => ({
        matchId: row.match_id,
        game: row.game_number,
        innings: row.innings,
      }));
    },

    // The newest finished summaries, newest first.
    async listSummaries(matchId) {
      const { rows } = await pool.query(
        inningsSummarySql(`(SELECT * FROM innings_summaries
          WHERE match_id = $1 AND status = 'done' ORDER BY final_seq DESC LIMIT $2)`),
        [matchId, SUMMARY_HISTORY],
      );
      return rows.map(mapInningsSummary);
    },

    // Returns the preferences, or null when the account no longer exists.
    async savePushSubscription({ endpoint, userId, matchId, p256dh, auth, team, everyMinutes }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        // Saves by one fan take turns, so that two cannot both slip past the limit.
        const user = await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [
          userId,
        ]);
        let preferences = null;
        if (user.rowCount > 0) {
          const { rows } = await client.query(savePushSql, [
            endpoint,
            userId,
            matchId,
            p256dh,
            auth,
            team,
            everyMinutes,
          ]);
          const { id, ...saved } = rows[0];
          await client.query(trimPushSql, [userId, id, PUSH_PER_USER - 1]);
          preferences = saved;
        }
        await client.query('COMMIT');
        return preferences;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    // Only the caller's own row is read or removed, whoever knows the endpoint.
    async getPushPreferences(userId, matchId, endpoint) {
      const { rows } = await pool.query(
        `SELECT ${pushColumns} FROM push_subscriptions
         WHERE user_id = $1 AND match_id = $2 AND endpoint = $3`,
        [userId, matchId, endpoint],
      );
      return rows[0] ?? null;
    },

    async deletePushSubscription(userId, matchId, endpoint) {
      const { rowCount } = await pool.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND match_id = $2 AND endpoint = $3',
        [userId, matchId, endpoint],
      );
      return rowCount > 0;
    },

    // For an address the push service says no longer exists.
    async removeGonePushSubscription(endpoint) {
      await quickQuery('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
    },

    async claimPushRecipients(matchId, team) {
      const { rows } = await quickQuery(claimPushSql, [matchId, team]);
      return rows;
    },

    // The innings as it stood after this ball, even if more have been bowled since.
    async getInningsScore({ matchId, gameNumber, innings, seq }) {
      const { rows } = await quickQuery(
        `SELECT SUM(total_runs)::int AS runs, COUNT(*) FILTER (WHERE wicket)::int AS wickets,
           COUNT(*) FILTER (WHERE kind = 'legal')::int AS "legalBalls"
         FROM balls WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND seq <= $4`,
        [matchId, gameNumber, innings, seq],
      );
      return rows[0];
    },

    // Adds one attempt. The sums happen in SQL, so attempts at the same time are all counted.
    async recordAiUsage({ provider, model, feature, failed, inputTokens, outputTokens }) {
      await quickQuery(
        `INSERT INTO ai_usage AS u
           (day, provider, model, feature, requests, failures, input_tokens, output_tokens)
         VALUES (${PACIFIC_DAY}, $1, $2, $3, 1, $4, $5, $6)
         ON CONFLICT (day, provider, model, feature) DO UPDATE SET
           requests = u.requests + 1,
           failures = u.failures + EXCLUDED.failures,
           input_tokens = u.input_tokens + EXCLUDED.input_tokens,
           output_tokens = u.output_tokens + EXCLUDED.output_tokens,
           updated_at = NOW()`,
        [provider, model, feature, failed ? 1 : 0, inputTokens, outputTokens],
      );
    },

    // Today's requests of one provider, failures included.
    async countAiRequests(provider) {
      const { rows } = await quickQuery(
        `SELECT COALESCE(SUM(requests), 0)::int AS requests FROM ai_usage
         WHERE day = ${PACIFIC_DAY} AND provider = $1`,
        [provider],
      );
      return rows[0].requests;
    },

    // The last 7 days, newest first. The day is read as text: pg would turn a DATE into a
    // local midnight, which can print as the day before.
    async listAiUsage() {
      const { rows } = await pool.query(
        `SELECT to_char(day, 'YYYY-MM-DD') AS day, provider, model, feature,
           requests, failures, input_tokens, output_tokens
         FROM ai_usage WHERE ai_usage.day > ${PACIFIC_DAY} - 7
         ORDER BY ai_usage.day DESC, provider, model, feature`,
      );
      return rows.map((row) => ({
        day: row.day,
        provider: row.provider,
        model: row.model,
        feature: row.feature,
        requests: Number(row.requests),
        failures: Number(row.failures),
        inputTokens: Number(row.input_tokens),
        outputTokens: Number(row.output_tokens),
      }));
    },

    // Locks the match row, increments last_seq, inserts the delivery, settles
    // predictions, updates the match snapshot, and enqueues a commentary job (and, when the
    // ball ends an innings, a summary) in ONE transaction.
    async commitNextBall(matchId, buildNext, owner = null) {
      const client = owner ?? (await pool.connect());
      try {
        await client.query('BEGIN');
        const locked = await client.query('SELECT * FROM matches WHERE id = $1 FOR UPDATE', [
          matchId,
        ]);
        if (locked.rowCount === 0) {
          throw new Error(`Match not found: ${matchId}`);
        }

        const currentMatch = mapMatchRow(locked.rows[0]);
        const { ball, nextMatch, result } = buildNext(currentMatch);
        const nextSeq = currentMatch.lastSeq + 1;

        const ballInsert = await client.query(
          `INSERT INTO balls (
            match_id, seq, game_number, innings, over_number,
            batter_id, batter_name, bowler_id, bowler_name,
            kind, total_runs, batter_runs, wicket,
            dismissal_kind, dismissed_batter_id
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9,
            $10, $11, $12, $13,
            $14, $15
          ) RETURNING *`,
          [
            matchId,
            nextSeq,
            ball.gameNumber,
            ball.innings,
            ball.overNumber,
            ball.batterId,
            ball.batterName,
            ball.bowlerId,
            ball.bowlerName,
            ball.kind,
            ball.totalRuns,
            ball.batterRuns,
            ball.wicket,
            ball.dismissalKind ?? null,
            ball.dismissedBatterId ?? null,
          ],
        );

        const scored = await settlePredictions(client, currentMatch, ball, nextMatch);
        const gameChanged = nextMatch.currentGame !== currentMatch.currentGame;

        if (gameChanged) {
          if (
            result?.gameNumber !== currentMatch.currentGame ||
            nextMatch.currentGame !== currentMatch.currentGame + 1
          ) {
            throw new Error('Game advance requires a matching result');
          }
          await client.query(
            `INSERT INTO game_results (
              match_id, game_number, final_seq, first_team, first_runs,
              second_team, second_runs, winner, outcome, margin
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [
              matchId,
              result.gameNumber,
              nextSeq,
              result.firstTeam,
              result.firstRuns,
              result.secondTeam,
              result.secondRuns,
              result.winner,
              result.outcome,
              result.margin,
            ],
          );
        }

        const matchUpdate = await client.query(
          `UPDATE matches SET
            team_batting = $2,
            team_bowling = $3,
            current_game = $4,
            last_seq = $5,
            current_innings = $6,
            runs = $7,
            wickets = $8,
            legal_balls = $9,
            target = $10,
            striker_index = $11,
            bowler_index = $12,
            non_striker_index = $13,
            next_batter_index = $14,
            legacy_dismissals = $15,
            updated_at = NOW()
          WHERE id = $1
          RETURNING *`,
          [
            matchId,
            nextMatch.teamBatting,
            nextMatch.teamBowling,
            nextMatch.currentGame,
            nextSeq,
            nextMatch.currentInnings,
            nextMatch.runs,
            nextMatch.wickets,
            nextMatch.legalBalls,
            nextMatch.target ?? null,
            nextMatch.strikerIndex,
            nextMatch.bowlerIndex,
            nextMatch.nonStrikerIndex,
            nextMatch.nextBatterIndex,
            nextMatch.legacyDismissals,
          ],
        );

        if (nextMatch.currentInnings !== currentMatch.currentInnings) {
          // A conflict must never stop the ball.
          await client.query(
            `INSERT INTO innings_summaries (match_id, game_number, innings, team, final_seq)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
            [matchId, ball.gameNumber, ball.innings, currentMatch.teamBatting, nextSeq],
          );
        }

        const jobInsert = await client.query(
          `INSERT INTO commentary_jobs (match_id, seq, status)
           VALUES ($1, $2, 'pending')
           RETURNING id, match_id, seq, status, attempts, created_at`,
          [matchId, nextSeq],
        );

        await client.query('COMMIT');
        return {
          ball: mapBallRow(ballInsert.rows[0]),
          match: mapMatchRow(matchUpdate.rows[0]),
          result,
          commentaryJob: jobInsert.rows[0],
          leaderboardChanged: scored || gameChanged,
        };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        if (!owner) client.release();
      }
    },
  };
}
