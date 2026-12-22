import { mapBallRow, mapMatchRow, mapUserRow } from './db.js';

export function createPgStore(pool) {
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
      const result = await pool.query('SELECT * FROM matches ORDER BY id ASC');
      return result.rows.map(mapMatchRow);
    },

    async getMatch(matchId) {
      const result = await pool.query('SELECT * FROM matches WHERE id = $1', [matchId]);
      return mapMatchRow(result.rows[0]);
    },

    async getBallsSince(matchId, since = 0) {
      const matchResult = await pool.query('SELECT last_seq FROM matches WHERE id = $1', [matchId]);
      if (matchResult.rowCount === 0) return null;

      const ballsResult = await pool.query(
        `SELECT * FROM balls
         WHERE match_id = $1 AND seq > $2
         ORDER BY seq ASC`,
        [matchId, since],
      );
      return {
        highestSeq: matchResult.rows[0].last_seq,
        balls: ballsResult.rows.map(mapBallRow),
      };
    },

    // Reads the committed snapshot and all deliveries in (since, H] consistently
    // so WebSocket replay never drops or duplicates boundary events.
    async getSnapshotAndBallsSince(matchId, since = 0) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const matchResult = await client.query('SELECT * FROM matches WHERE id = $1', [matchId]);
        if (matchResult.rowCount === 0) {
          await client.query('COMMIT');
          return null;
        }
        const match = mapMatchRow(matchResult.rows[0]);
        const ballsResult = await client.query(
          `SELECT * FROM balls
           WHERE match_id = $1 AND seq > $2 AND seq <= $3
           ORDER BY seq ASC`,
          [matchId, since, match.lastSeq],
        );
        await client.query('COMMIT');
        return {
          match,
          highestSeq: match.lastSeq,
          balls: ballsResult.rows.map(mapBallRow),
        };
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },

    // Locks the match row, increments last_seq, inserts the delivery,
    // updates the match snapshot, and enqueues a commentary job in ONE transaction.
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
