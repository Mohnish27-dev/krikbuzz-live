import { mapBallRow, mapMatchRow, mapPredictionRow, mapUserRow } from './db.js';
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

// Runs inside the ball's transaction, so a crash can neither skip nor repeat it.
async function settlePredictions(client, before, ball, nextMatch) {
  const overComplete = ball.kind === 'legal' && (before.legalBalls + 1) % 6 === 0;
  const inningsEnded = nextMatch.currentInnings !== before.currentInnings;
  // Most balls settle nothing and add no query.
  if (!overComplete && !inningsEnded) return;
  const over = [before.id, ball.gameNumber, ball.innings, ball.overNumber];

  if (overComplete) {
    const { rows } = await client.query(
      `SELECT SUM(total_runs)::int AS runs FROM balls
       WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND over_number = $4`,
      over,
    );
    // What each bucket earns, in BUCKETS order, so the rule lives only in JavaScript.
    const points = BUCKETS.map((bucket) => pointsFor(bucket, rows[0].runs));
    await client.query(
      `UPDATE predictions SET status = 'scored', scored_at = NOW(),
         points = CASE bucket WHEN '0-5' THEN $5::int WHEN '6-10' THEN $6::int ELSE $7::int END
       WHERE match_id = $1 AND game_number = $2 AND innings = $3 AND over_number = $4
         AND status = 'pending'`,
      [...over, ...points],
    );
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

    // Locks the match row, increments last_seq, inserts the delivery, settles
    // predictions, updates the match snapshot, and enqueues a commentary job in ONE transaction.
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

        await settlePredictions(client, currentMatch, ball, nextMatch);

        if (nextMatch.currentGame !== currentMatch.currentGame) {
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
