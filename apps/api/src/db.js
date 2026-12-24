import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { hashPassword } from './auth.js';
import { formatOvers, runsPerOver } from './score.js';

export { formatOvers };

const { Pool } = pg;

const SQL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../sql');

export function createPool(connectionString) {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to create a PostgreSQL pool');
  }
  const pool = new Pool({ connectionString });
  // pg emits 'error' when a connection is lost, for example in a database restart, and an
  // 'error' nobody listens to ends the process. The pool reports idle connections itself.
  pool.on('error', (error) => console.error('Idle PostgreSQL connection lost:', error.message));
  // A connection in use reports to its client. Nothing to do there: its running or next
  // query rejects, the caller handles that, and the pool discards the client on release.
  pool.on('connect', (client) => client.on('error', () => {}));
  return pool;
}

export async function runMigrations(pool) {
  const files = (await fs.readdir(SQL_DIR)).filter((name) => name.endsWith('.sql')).sort();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Two servers starting together take turns; the lock ends with the transaction.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('krikbuzz:migrations', 0))");
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const filename of files) {
      const existing = await client.query('SELECT 1 FROM schema_migrations WHERE filename = $1', [
        filename,
      ]);
      if (existing.rowCount > 0) continue;
      const sql = await fs.readFile(path.join(SQL_DIR, filename), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export const DEMO_MATCH = {
  id: 'demo',
  title: 'Mumbai Indians vs Royal Challengers Bengaluru (Demo)',
  teamBatting: 'Mumbai Indians',
  teamBowling: 'Royal Challengers Bengaluru',
  oversPerInnings: 2,
  maxWickets: 10,
};

export async function seedDemoMatch(pool, match = DEMO_MATCH) {
  await pool.query(
    `INSERT INTO matches (
      id, title, team_batting, team_bowling, overs_per_innings, max_wickets
    ) VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (id) DO NOTHING`,
    [
      match.id,
      match.title,
      match.teamBatting,
      match.teamBowling,
      match.oversPerInnings,
      match.maxWickets,
    ],
  );
}

export function mapMatchRow(row) {
  if (!row) return null;
  const runRate = runsPerOver(row.runs, row.legal_balls);
  return {
    id: row.id,
    title: row.title,
    teamBatting: row.team_batting,
    teamBowling: row.team_bowling,
    oversPerInnings: row.overs_per_innings,
    maxWickets: row.max_wickets,
    currentGame: row.current_game,
    lastSeq: row.last_seq,
    currentInnings: row.current_innings,
    runs: row.runs,
    wickets: row.wickets,
    legalBalls: row.legal_balls,
    overs: formatOvers(row.legal_balls),
    runRate,
    target: row.target,
    batterIndex: row.striker_index, // Day 1 snapshot alias
    strikerIndex: row.striker_index,
    nonStrikerIndex: row.non_striker_index,
    nextBatterIndex: row.next_batter_index,
    legacyDismissals: row.legacy_dismissals,
    bowlerIndex: row.bowler_index,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

export function mapBallRow(row) {
  if (!row) return null;
  return {
    matchId: row.match_id,
    seq: row.seq,
    gameNumber: row.game_number,
    innings: row.innings,
    overNumber: row.over_number,
    batterId: row.batter_id,
    batterName: row.batter_name,
    bowlerId: row.bowler_id,
    bowlerName: row.bowler_name,
    kind: row.kind,
    totalRuns: row.total_runs,
    batterRuns: row.batter_runs,
    wicket: row.wicket,
    dismissalKind: row.dismissal_kind,
    dismissedBatterId: row.dismissed_batter_id,
    recordedAt: row.recorded_at instanceof Date ? row.recorded_at.toISOString() : row.recorded_at,
  };
}

export function mapUserRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

export function mapPredictionRow(row) {
  if (!row) return null;
  return {
    matchId: row.match_id,
    game: row.game_number,
    innings: row.innings,
    over: row.over_number,
    bucket: row.bucket,
    status: row.status,
    points: row.points,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

// Only these fields: a board is public, so no other user column may reach it.
export function mapLeaderboardRow(row) {
  return {
    rank: row.rank,
    userId: String(row.user_id),
    name: row.name,
    points: row.points,
    predictions: row.predictions,
  };
}

export function mapChatRow(row) {
  return {
    // A number, so that clients can sort by it. It stays exact up to 2^53.
    id: Number(row.id),
    matchId: row.match_id,
    userId: String(row.user_id),
    name: row.name,
    text: row.text,
    createdAt: row.created_at.toISOString(),
  };
}

export async function seedAdminUser(pool, adminSeed) {
  if (!adminSeed?.email || !adminSeed?.password) return null;
  const email = adminSeed.email.trim().toLowerCase();
  const passwordHash = await hashPassword(adminSeed.password);
  const result = await pool.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     ON CONFLICT (lower(email)) DO NOTHING
     RETURNING id, email, name, role, created_at`,
    [email, passwordHash, adminSeed.name?.trim() || 'Admin'],
  );
  return mapUserRow(result.rows[0]);
}
