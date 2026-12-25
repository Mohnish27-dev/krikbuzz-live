# Krikbuzz Live

Live HTTPS/WSS deployment on Azure for Students: **`https://krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com`**

## Mobile match centre (local)

Run `npm ci` and `npm run dev:web` from the repository root. Open http://localhost:5173 for the seeded match, or use `?match=ID`. With no API the page shows a labelled local simulation and automatically retries. Start `npm run dev:api` in a separate terminal with the root `.env` configured for live data. It runs migrations, seeds the demo match and starts the simulator. Vite forwards `/api` and `/ws` to the configured port (default 3000).

The client loads the match summary and current game deliveries, then subscribes from the summary sequence. The browser shares the simulator’s pure scoring and innings logic with the API. Score, full scorecard and ball feed update from the same events. Reconnects replay missing deliveries. The API also serves the built client from `apps/web/dist`.

Signup and login use the API. The profile and token are kept for the tab session only. Predictions and the leaderboard come from the server and need the API. Fan chat needs the API and an AI provider, see Phase 4.1 below. Ask the match needs the API and answers supported questions from the stored deliveries, see Phase 4.4 below.

Run `npx playwright install chromium` once or set `BROWSER_EXE` to an installed Chromium executable. `npm run test:web` builds the web client and runs a browser test with the Express app, WebSocket hub and an in-memory match store. No database is needed for this test.

## Server setup

Use Node 22 LTS (`>=22.13.0`) or Node 24 LTS (see `.nvmrc` and the `engines` field in `package.json`). In the repository root run `npm ci`, `npm test`, then `npm run build`. Copy `.env.example` to `.env`, set `DATABASE_URL` and `JWT_SECRET` (plus optional `CORS_ORIGIN`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`), run `node --env-file=.env apps/api/src/migrate.js`, and start the single server with `node --env-file=.env apps/api/src/index.js` (visit http://localhost:3000/api/health or connect to `ws://localhost:3000/ws?matchId=demo&since=0`). Run all tests including live PostgreSQL tests with `node --env-file=.env --test apps/api/test/*.test.js`. Code quality checks: `npm run lint` and `npm run format:check`.

## Day 2 engine and schema (local)

Migration `003_cricket_engine.sql` adds the batting pair and next batter to each match snapshot. REST and WebSocket snapshots retain `batterIndex` as an alias for `strikerIndex`. For an innings already in progress, Day 1 recorded only the striker. The migration approximates the pair from the first two surviving players and the last delivery. It preserves the score, sequence and ball history.

PostgreSQL records games completed after migration in `game_results`, keyed by match and game number. The final delivery, both team totals, winner, margin and outcome (runs, wickets or tie) remain linked by `final_seq`. Earlier completed games remain available through ball history.

Run `node --test apps/api/test/engine.test.js` for the pure engine tests. The full PostgreSQL tests above apply migrations to the configured database. Use `TEST_DATABASE_URL` to target a separate test database.

## Phase 2.3 simulator controls (local)

Send an admin bearer token and a JSON body such as `{"action":"pause"}` to `POST /api/matches/demo/simulate`. Successful requests return HTTP 200 with the action, match ID, requesting user ID, interval in milliseconds and local simulator state.

| Action    | Effect                                                                                                                               |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `status`  | Reports `running`, `paused` or `standby`. An empty request body also checks status.                                                  |
| `pause`   | Waits for pending deliveries, stops automatic ticks and keeps the match lock.                                                        |
| `step`    | Commits one delivery and returns `tick` with the ball, updated match and any completed game result. A paused simulator stays paused. |
| `resume`  | Enables automatic ticks. Repeated requests leave an active timer alone.                                                              |
| `restart` | Starts a fresh timer from the saved score and sequence. Only a completed game advances the game number.                              |

Invalid actions return 400. Missing or invalid credentials return 401, fans get 403, unknown matches get 404, and existing matches without a configured simulator get 503. The server starts a simulator for `demo` only.

Each process allows one simulator per match ID. The owner holds one PostgreSQL session for the match and commits deliveries through that session. Use a direct or session-pooled database connection. Other instances retry the advisory lock every simulator interval and return 409 for changes while another instance owns the match. Pause state is local and lasts only for the owning process and connection. Route controls and live WebSockets to the owner because WebSocket broadcasts are local to that process.

## Live deployment (Azure for Students)

- **URL:** `https://krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com`
- **Health check:** `GET /api/health` → `200 {"status":"ok"}`
- **Matches API:** `GET /api/matches`
- **WebSocket replay:** `wss://krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com/ws?matchId=demo&since=0`
- **VM:** `krikbuzz-live-vm` (`krikbuzz-live-rg`), region `indiasouthcentral`, `Standard_B2ts_v2` (2 vCPUs, 1 GiB RAM x64 + 2 GB swap), Ubuntu 24.04.5 LTS, static IPv4 (`172.198.136.49`), auto-shutdown disabled.
- **Stack on VM:** Node.js `v22.24.0`, npm `10.9.9`, PostgreSQL `16.16` (bound to `127.0.0.1:5432`), `systemd` (`krikbuzz.service` with `Restart=always`), Caddy `v2.11.9` (automatic Let's Encrypt HTTPS + WSS reverse proxy to `127.0.0.1:3000`).
- **Firewall:** Only TCP ports `22`, `80`, and `443` are open publicly; `3000` and `5432` remain internal.
- **Secrets:** Production `DATABASE_URL` and `JWT_SECRET` generated directly on the VM in `~/krikbuzz-live/.env` (`chmod 600`), never committed.
- **Cost & limits:** `0.0112 USD/hr` (~`$8.18/mo`; eligible for Azure for Students 750 hrs/mo allowance) backed by `$100` student credit (no credit card required).

### Redeploy on VM

Stop the Day 1 simulator before migration 003 renames its batter column. If migration fails, resolve the error before starting the service.

```bash
cd ~/krikbuzz-live && git pull && npm ci && npm run build && sudo systemctl stop krikbuzz && node --env-file=.env apps/api/src/migrate.js && sudo systemctl start krikbuzz
```

View live logs: `sudo journalctl -u krikbuzz -f`

## Read the code in this order

1. Root package.json groups both apps in npm workspaces. The -w argument targets a named package. The lockfile records resolved dependencies. Keep it in Git. The API package selects ES modules so JS files use import and export.
2. apps/api/src/app.js imports the Express factory. Calling it creates the application. Export lets both the test and the server reuse the routes. app.get registers a handler for one HTTP method and path. Express passes the incoming request and outgoing response. This route needs no input. response.json sends the required object as JSON.
3. apps/api/src/index.js imports that app. The environment supplies strings, so Number converts the port. The double question mark supplies a default only for null or undefined. listen opens the HTTP port. Its callback logs after startup. Separating startup lets tests choose their own port.
4. apps/api/src/score.js takes one ordered innings. Three local counters start at zero on each call. A for-of loop visits each delivery. The guard rejects unknown kinds, negative or noninteger runs, missing extra runs on wides or no-balls, and nonboolean wicket flags. Throwing stops invalid input from silently corrupting the score. The simulator will be responsible for valid dismissals and innings boundaries. This helper does not validate every cricket rule or deduplicate events.
5. Add totalRuns once because it includes extras. Increment wickets for a recorded dismissal. Increment legalBalls only for a legal delivery. Math.floor counts full overs. Remainder (%) counts legal deliveries in the current over. Backticks produce a display string. Divide runs by legalBalls/6 to get runs per over. Return null when no legal delivery exists. Show a dash in the UI and round only for display. The return object uses shorthand keys.
6. apps/api/test/core.test.js imports the test runner, strict assertions, an event helper and the code under test. Port zero asks the OS for a free port. t.after closes it even when an assertion fails. await once waits for startup. fetch sends real HTTP. equal compares status, deepEqual checks the parsed body. The ball factory supplies default values. slice ends before the specified index. Array.from builds eight independent examples. throws verifies validation.
7. apps/web/index.html provides the root element and loads main.jsx. createRoot attaches React to that element. render inserts the heading. The stylesheet imports Tailwind and the Vite config activates React and Tailwind processing. Nothing on this page calls the API yet.

## Exercise before committing

Trace wide 1, four, dot, no-ball worth 3 total, single, wicket for 0, two, single. The total is 1+4+0+3+1+0+2+1 = 12. Eight events minus two illegal deliveries gives six legal balls. Score 12/1 after 1.0 overs. Add a test with a ninth event worth six legal runs. Predict the output before running it. Expect 18/1 at 1.1 overs and a rate of 108/7.

## AI usage log

ChatGPT assisted with starter configuration, the health route, scoring helper, tests and design notes. The assistant ran six local tests and the web build.

### Checkpoint 1 review (2026-12-21)

- **Reviewed:** Root workspace config, `package-lock.json` engine constraints, `apps/api/src/{app,index,score}.js`, `apps/api/test/core.test.js`, and `apps/web/*`.
- **Changes:**
  - Aligned the Node.js requirement with this machine (`v22.16.0` / npm `11.19.1`) by updating the setup line in `README.md`, adding `"engines": { "node": "^22.13.0 || >=24.0.0" }` to `package.json`, and adding `.nvmrc` (`22`). Checked `package-lock.json`: the strictest locked engine constraints are `^20.19.0 || ^22.13.0 || >=23.5.0` (`@tailwindcss/oxide-wasm32-wasi` and `@napi-rs/wasm-runtime`) and `^20.19.0 || >=22.12.0` (`vite`, `@vitejs/plugin-react`), while `express`, `pg`, `ws`, and `react` support older releases.
  - Replaced `"In the extracted root"` with `"In the repository root"` in `README.md`.
  - Added the pre-commit exercise test in `apps/api/test/core.test.js` appending a 9th event (`ball(6)`) to the 8-ball over and asserting `{ runs: 18, wickets: 1, legalBalls: 7, overs: '1.1', runRate: 108 / 7 }`.
- **Checks run (Node `v22.16.0`, npm `11.19.1`):**
  - `npm test` — 7/7 tests passed.
  - `npm run build` — Vite `v7.3.8` production build succeeded (`dist/` generated in `apps/web`).
- **AI usage:** Antigravity assisted with the codebase review, Node.js version alignment, pre-commit test addition, README updates, and local verification runs.

### Checkpoint 2 (2026-12-21)

- **Added:**
  - PostgreSQL schema & migration runner: `apps/api/sql/001_init.sql`, `apps/api/src/db.js`, `apps/api/src/migrate.js`, and `db:migrate` script in `apps/api/package.json`. Seeds `demo` (`Mumbai Indians` vs `Royal Challengers Bengaluru`).
  - Transactional store (`apps/api/src/store.js`): `FOR UPDATE` row lock, monotonic `last_seq`, ball insert, snapshot update, and `commentary_jobs` enqueue in one transaction; `REPEATABLE READ` snapshot+replay query.
  - Deterministic simulator (`apps/api/src/simulator.js`): 2.5s chained timer measuring actual gaps, `batter_runs` vs `total_runs` separation, dismissal metadata, game looping with increasing `seq`, restart from storage, and post-commit-only publishing.
  - Race-free WebSocket hub (`apps/api/src/ws.js`): buffering → snapshot → replay → flush → live transition on `/ws`.
  - Updated `apps/api/src/app.js` and `apps/api/src/index.js` to serve REST (`/api/health`, `/api/matches`, `/api/matches/:id`, `/api/matches/:id/balls?since=N`), static `apps/web/dist`, and `/ws` from one HTTP server.
  - Added `apps/api/test/milestone2.test.js` covering roster/extras/wickets, two game loops, restart persistence, publish-after-commit, REST contracts, WebSocket replay race (`43, 44, 45, 46`), and optional live PostgreSQL integration test.
- **Fixes during live PostgreSQL 18 testing:**
  - Fixed default `pickOutcome` invocation in `apps/api/src/simulator.js` (`() => pickWeightedOutcome()`) and added a regression test.
  - Moved `startSimulator(...)` inside the `server.listen` callback in `apps/api/src/index.js` so port conflicts cannot spawn a second simulator.
  - Updated `DEMO_MATCH.teamBowling` in `apps/api/src/db.js` to `'Royal Challengers Bengaluru'` to match `TEAM_ROSTERS`.
- **Checks run (Node `v22.16.0`, npm `11.19.1`):**
  - `npm test` — 13 passed, 0 failed, 1 skipped (live DB test skipped without `DATABASE_URL`).
  - `npm run build` — Vite `v7.3.8` production build succeeded.
  - Live PostgreSQL 18 verified locally (migrations, `demo` seed, REST endpoints, WebSocket replay, real rosters, and `seq` resuming after server restart).
- **AI usage:** Antigravity assisted with Milestone 2 implementation, live debugging fixes, tests, and documentation updates.

### Day 1 auth & Phase 1.2 completion (2026-12-21)

- **Added:**
  - `users` table migration: `apps/api/sql/002_users.sql` with `role IN ('fan', 'admin')` and case-insensitive unique email index (`lower(email)`).
  - Environment validation: `apps/api/src/env.js` validating `PORT`, `DATABASE_URL`, `SIMULATOR_INTERVAL_MS`, `CORS_ORIGIN`, `JWT_SECRET`, `JWT_EXPIRES_IN_SECONDS`, and optional `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` seed pair. Expanded `.env.example`.
  - Phase 1.2 HTTP helpers: `apps/api/src/http.js` (`HttpError`, request logger, CORS middleware, centralized error handler for JSON/unique/HTTP errors, query & signup/login payload validation).
  - Authentication module (zero extra runtime dependencies using Node `crypto`): `apps/api/src/auth.js` (`scrypt` salted password hashing with `timingSafeEqual`, HS256 JWT sign/verify, Bearer token extraction, auth middleware, `requireRole`).
  - Store/DB updates: `createUser`, `findUserByEmail`, `findUserById` in `apps/api/src/store.js`, plus `mapUserRow` and env-driven `seedAdminUser` in `apps/api/src/db.js` / `apps/api/src/migrate.js`.
  - API routes in `apps/api/src/app.js`: `POST /api/auth/signup` (always creates `fan`, ignoring client `role`), `POST /api/auth/login`, and admin-guarded `POST /api/matches/:id/simulate` (returns `401` anonymous, `403` fan, `404` unknown match, `200` completed admin action).
  - ESLint 10 flat config (`eslint.config.js`), Prettier config (`.prettierrc.json`, `.prettierignore`), and `lint` / `format` / `format:check` scripts in root `package.json`.
  - Tests: `apps/api/test/day1.test.js` covering env validation, password hashing, JWT checks, signup/login flows, role guards, middleware, and optional live PostgreSQL `users` test.
- **Note:** Kept raw `pg` + SQL migrations (Drizzle ORM skipped per decision). Add `JWT_SECRET` (at least 16 chars; 32+ recommended) to your local `.env` before calling auth endpoints.
- **Checks run:** `npm run lint`, `npm run format:check`, `npm run build`, and `node --env-file=.env --test apps/api/test/*.test.js` — **21/21 passed** (`0` failed, `0` skipped) against live local PostgreSQL.
- **AI usage:** Antigravity assisted with Day 1 gap analysis, auth & Phase 1.2 implementation, ESLint/Prettier setup, tests, and documentation updates.

### Phase 1.5 initial deployment (2026-12-21)

- **Hosting decision:** Switched from Oracle Cloud Always Free (card verification required) to **Azure for Students** (`$100` credit, no credit card required). Deployed `Standard_B2ts_v2` in `indiasouthcentral` (allowed by the student subscription's region policy).
- **Configured:** 2 GB swap file, Node.js `v22.24.0`, PostgreSQL `16.16` (localhost only), production `.env` (`chmod 600`), database migrations + `demo` seed, `systemd` unit (`krikbuzz.service`), and Caddy `v2.11.9` automatic HTTPS/WSS proxy on `krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com`.
- **Verified:** Repo made public on GitHub; public `GET /api/health` returned `{"status":"ok"}` over HTTPS; simulator running continuously (`commit=5ms`, `gap=2508ms` observed).
- **Current status:** Day 1 complete and live (Phases 1.1, 1.2, 1.4, 1.5, plus core real-time simulator and `/ws` replay). Remaining ahead: React live UI, predictions, leaderboard, chat, AI commentary worker, `/ask`, and remaining feature tables.
- **AI usage:** Antigravity assisted with hosting comparison, Azure VM & region policy troubleshooting, deployment commands, and documentation updates.

## Phase 2.2 scorecard

`computeScorecard(match, gameBalls)` in `apps/api/src/scorecard.js` takes a match snapshot and the full delivery history for its current game. Pass each delivery once, with its stored sequence number. The function sorts a copy by sequence and computes scores from the deliveries. A partial replay will produce partial statistics.

The top level describes the current innings. During a chase, `previousInnings` holds the first innings with its own player figures and wicket history. The engine advances to a new game immediately after a completed chase, so retain the chase snapshot and final delivery to calculate its closing figures.

- `runRate` and `requiredRunRate` are unrounded runs per over. RRR is null outside a chase, without a target, or when out of balls and short. Reaching the target returns zero even on the last ball.
- `batters` count no-balls faced and exclude wides. `bowlers` count legal balls for overs and economy. Rates with a zero denominator are null.
- `partnership` includes extras and counts legal balls since the last wicket. `boundaries` count fours and sixes off the bat. `extras.other` records legal-ball extras separately from bowler runs.
- `remainingBalls` is clamped to zero. `fallOfWickets` and `recentSix` are in chronological order. The latter includes illegal deliveries.

## Phase 2.4 match APIs

All four GET routes are public. A missing match returns 404. An unconfigured database returns 503.

| Route                            | Response                                                                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/matches`                   | `{ matches }` lists summaries by ID, including the seeded `demo` match.                                                                                                               |
| `/api/matches/:id`               | `{ match }` contains the same summary for one match.                                                                                                                                  |
| `/api/matches/:id/balls?since=N` | `{ balls }` contains every delivery with `seq > N` in ascending order across games. Omitted or empty `since` defaults to zero. Invalid, repeated or unsafe integer values return 400. |
| `/api/matches/:id/scorecard`     | `{ scorecard }` contains the Phase 2.2 statistics above, plus `matchId`, `currentGame`, `lastSeq`, active players and results.                                                        |

Summaries include `remainingBalls`, `requiredRunRate`, `striker`, `nonStriker`, `bowler` and `lastResult`. Each player has an ID and name. `recentBalls` holds up to six current-innings deliveries in chronological order with `seq`, `kind`, `totalRuns` and `wicket`. `recentSix` displays the same deliveries as tokens such as `4`, `W` or `Wd`.

The scorecard reads the match, current game deliveries and results in one read-only `REPEATABLE READ` transaction. Each innings lists `battingTeam` and `bowlingTeam`. Batter rows include `isStriker` and `isNonStriker`, both false for the previous innings. During the first innings, `previousInnings` is null.

When a game ends, the simulator immediately starts the next one. The scorecard keeps up to five completed games in `recentResults`, newest first. `lastResult` is the newest entry or null before the first recorded finish. Each result includes the game number, final sequence, both teams and totals, winner, outcome and margin. A tie has a null winner and zero margin.

## Phase 3.1 WebSocket server

`apps/api/src/ws.js` serves `/ws?matchId=demo&since=42`. A client gets one `snapshot` message, every delivery after `since` in order, then live deliveries.

| Behaviour       | Detail                                                                                                                                                   |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Heartbeat       | The server pings every 30 seconds. A client that shows no sign of life for a full interval is disconnected.                                              |
| Slow clients    | A live client with more than 1 MiB waiting to be sent is disconnected. It can reconnect with `since` and replay what it missed.                          |
| Large replays   | After about 64 KiB is queued, the server waits for each send to finish. Pings are not stuck behind the replay and memory stays low.                      |
| Bounded waiting | Up to 1,000 live deliveries wait while a client catches up. Beyond that the server closes with code 1013.                                                |
| Close codes     | 1008 for bad parameters or an unknown match, 1009 for a client message over 16 KiB, 1011 for a failed replay, 1013 as above and 1001 at server shutdown. |
| Browser retry   | The client waits 2, 4, 8 and up to 30 seconds between attempts, plus up to 0.8 seconds of random delay.                                                  |

This phase also fixes two remote crashes: a long unknown `matchId`, and a malformed frame from a rejected connection.

Run `npm run eval` for the acceptance evals of every phase. They need Chromium, as described for `npm run test:web`.

- **AI usage:** Claude Code planned, wrote, reviewed and tested this phase using the agents in `.claude/agents`. `docs/agents/LESSONS.md` records the mistakes found.

## Phase 3.2 missed-ball recovery

A fan always gets every ball, in order, without having to do anything. The page keeps the last ball it applied (`match.lastSeq` in `apps/web/src/useMatch.js`) and sends it as `since` when it reconnects.

**Server.** `catchUp` in `apps/api/src/ws.js` handles both a new connection and a gap. It holds live balls in a buffer, reads the missing ones from PostgreSQL, sends them in order, sends the buffer and goes live. If a ball was saved but never broadcast, the next broadcast reveals the gap and the server fills it.

**Browser.** Browsers cannot see WebSocket pings, so silence is the only sign of a dead connection.

| Situation                             | What the viewer sees                                                                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| No message for 15 seconds             | Nothing. The page opens a new connection and the badge stays `Live`. This also covers a paused match. |
| The new connection is silent for 5 s  | `Reconnecting`, then retries after 2, 4, 8 and up to 30 seconds.                                      |
| The connection closes or goes offline | `Reconnecting` at once.                                                                               |
| Back online, or the page is reopened  | An immediate retry, and the waits start again from 2 seconds.                                         |
| Several balls were missed             | One update to the current score. Old balls and FOUR, SIX or OUT flashes are not replayed.             |
| Retry is pressed during an outage     | The real score stays on screen.                                                                       |

A connection that dies without any signal can show `Live` with an old score for up to about 20 seconds.

## Phase 3.3 prediction engine

A signed-in fan predicts the total runs of the next over, extras included:

```http
POST /api/matches/demo/predictions
Authorization: Bearer <token>

{ "innings": 1, "over": 2, "bucket": "6-10" }
```

A new prediction returns 201 with `{ "prediction": { "matchId", "game", "innings", "over", "bucket", "status", "points", "createdAt" } }`. Bad values return 400, a missing or invalid token 401, an unknown match 404. A second prediction, an over that has started, an over that is not next and the closed period all return 409 with a reason.

| Rule       | Detail                                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Points     | 10 for the right bucket, 3 for either neighbour, 0 otherwise.                                                                                |
| Open over  | Only the next over. The last over of innings 1 opens innings 2. During the last over of a game, predictions close until the new game starts. |
| Lock       | The first delivery starts the over, even a wide. Predictions and balls lock the same match row, so one always happens before the other.      |
| One a fan  | The primary key of `predictions` allows one row per fan, match, game, innings and over.                                                      |
| Scoring    | Done in the same transaction as the sixth legal ball, and only for pending rows. A crash can neither skip nor repeat it.                     |
| Void overs | If the innings ends before the sixth legal ball, predictions for that over and any later one in the innings are void.                        |

The rules are in `apps/api/src/predictions.js` and the table is in migration `004_predictions.sql`, which the server applies when it starts. Servers that start together now take turns to migrate.

The Phase 3.3 evals check database locking, so they need a PostgreSQL for tests. Create an empty database and set `TEST_DATABASE_URL` to its address before `npm run eval`. Without it they are skipped.

## Phase 3.4 live leaderboard

`GET /api/matches/:id/leaderboard` is public and returns `{ game, asOf, players, entries, lastGame, me }`. With a bearer token, `me` is the fan's own row, even outside the top 10. `GET /api/matches/:id/predictions` needs a token and returns the fan's own predictions, newest first, at most 50.

| Topic       | Rule                                                                                                                        |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| Total       | The sum of a fan's points in the current game. A fan is listed after their first scored prediction, even with 0 points.     |
| Ties        | Equal points share a rank, 1-1-3. Name, then id, only fix the order in which tied fans are listed.                          |
| Last game   | Its ranks 1 to 3 stay visible, because the next game starts at once.                                                        |
| Live update | After a scored over or a new game, `/ws` sends `{ "type": "leaderboard", ... }` without `me` or `seq`. Balls are unchanged. |
| Order       | `asOf` is the last ball the board includes. A client gets that ball first, and never an older board after a newer one.      |
| Failure     | The board is read after the ball is sent and is not awaited, so a slow or failed read never holds up a ball.                |

A lost PostgreSQL connection used to stop the whole server. The pool now handles it, and the next query opens a new connection.

## Phase 3.5 Redis fan-out

Redis is optional. Set `REDIS_URL` when more than one API instance runs on the same database. Without it the server works alone, as before.

| Topic          | Rule                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Who bowls      | One instance owns the simulator through the PostgreSQL lock. The others stand by, serve fans and take over if it stops.           |
| Path of a ball | Saved in PostgreSQL, sent to the owner's own fans, then published on `krikbuzz:match:<id>`. The other instances pass it on.       |
| Leaderboard    | Only a "board changed" event is published. Each instance reads the board itself, once.                                            |
| Redis is down  | The owner's fans notice nothing. Fans elsewhere get the missed balls from PostgreSQL on the next ball or on their next reconnect. |

The relay is in `apps/api/src/relay.js`. A Redis user with restricted channels must be allowed `krikbuzz:match:*` and `krikbuzz:probe`, which only checks that publishing works. The Phase 3.5 evals start two real servers and need `TEST_DATABASE_URL` and `TEST_REDIS_URL`. Without both they are skipped.

## Phase 3.6 page integration

| Part        | Behaviour                                                                                                                          |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Prediction  | Always for the next open over, with the rule shared from `apps/api/src/predictions.js`. The card says when it locks and why.       |
| Leaderboard | Pushed after each scored over. The page also reads it when the connection goes live, so a push missed while offline is no loss.    |
| Own row     | Highlighted, and shown below the list outside the top 10. Requests are spread over up to a second, so fans do not all ask at once. |
| Session     | An expired token signs the fan out quietly and keeps the score and the public leaderboard on screen.                               |

Loading and locking are in `apps/web/src/useFan.js`, the card in `Predict.jsx` and the board in `Board.jsx`. The Phase 3.6 evals need `TEST_DATABASE_URL` and a Chrome or Chromium, set with `BROWSER_EXE` if Playwright has none.

## Phase 4.2 AI service

One service, `apps/api/src/ai.js`, answers every AI request. Gemini is asked first. A second provider behind any gateway that accepts OpenAI-style requests takes over when Gemini fails or is over its limit. The requests to both are in `apps/api/src/providers.js` and the prompts in `apps/api/src/prompts.js`.

| Setting                                                       | Use                                                                              |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `GEMINI_API_KEY`                                              | Turns Gemini on.                                                                 |
| `GEMINI_MODEL`                                                | Default `gemini-3.1-flash-lite`.                                                 |
| `AI_FALLBACK_URL`, `AI_FALLBACK_API_KEY`, `AI_FALLBACK_MODEL` | The gateway. Set all three or none. The URL ends before `/chat/completions`.     |
| `GEMINI_DAILY_LIMIT`, `AI_FALLBACK_DAILY_LIMIT`               | Optional requests a day, counted from midnight Pacific time like Google's quota. |

Run `npm run ai:check` after changing a key. It sends each provider one harmless request for each AI feature and says which ones fail. A wrong Gemini key may show only here and in the usage page, not in the server log.

| Topic     | Rule                                                                                                                                                             |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Answers   | Always JSON in a fixed shape, checked by the server. An answer in another shape is thrown away.                                                                  |
| Retry     | One retry after a timeout, a network or server error, or a bad answer. Then the next provider.                                                                   |
| Cooldown  | A provider that is down, over quota or refuses the key is skipped for a while, so it does not slow every request.                                                |
| Fairness  | Nothing a fan types can put a provider into cooldown for the others.                                                                                             |
| Both down | The caller gets one clear error within its deadline. Each feature decides what to show.                                                                          |
| Usage     | `GET /api/ai/usage`, admin only: requests, failures, tokens and estimated cost for each day. The daily limit is soft: calls made at the same moment can pass it. |
| Secrets   | Keys, prompts and fans' text are never logged.                                                                                                                   |

The tests use fake providers only.

## Phase 4.1 fan chat

`POST /api/matches/:id/chat` with a bearer token and `{ "text": "..." }`. `GET /api/matches/:id/chat` is public and returns the last 50 messages, oldest first. Every viewer of the match also gets `{ "type": "chat", "message": { ... } }` over `/ws`, without a `seq`.

The checks run in this order:

| Check                                      | Answer                                                              |
| ------------------------------------------ | ------------------------------------------------------------------- |
| No or bad token                            | 401                                                                 |
| Unknown match                              | 404                                                                 |
| Empty, over 240 characters or not a string | 400                                                                 |
| More than five messages in ten seconds     | 429 with `Retry-After`                                              |
| Abusive                                    | 422                                                                 |
| No AI provider can check it                | 503. Nothing is stored, because no unchecked message is ever shown. |
| Otherwise                                  | 201. The message is stored first and then sent to everyone.         |

| Topic      | Rule                                                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Limit      | Per fan, over any ten seconds. Refused abuse counts too, so it cannot use up the AI quota. Redis counts; PostgreSQL takes over when Redis is off or down. |
| Moderation | A short word list refuses clear abuse at once. The AI checks everything else, in any language.                                                            |
| Clean text | Control characters, direction overrides and other invisible characters are removed. HTML is stored as typed and shown as plain text by React.             |
| Names      | A new account's name is cleaned and checked against the same word list, because it is shown beside every message.                                         |
| Recovery   | A message pushed while a fan was offline is in the history, which the page reads again after every reconnect.                                             |

The code is in `chat.js` (text rules and moderation), `limiter.js` and `redis.js` in `apps/api/src`, and in `Chat.jsx` and `useChat.js` in `apps/web/src`. A Redis user with restricted keys must also be allowed `krikbuzz:chat:*` and the `EVAL` command. The evals need `TEST_DATABASE_URL`, `TEST_REDIS_URL` and a browser. They empty database 15 of that Redis.

## Phase 4.3 AI commentary

Every ball gets one line of AI commentary under its facts in the feed. The ball itself is saved and sent first, exactly as before. The line follows on its own path, so a slow or dead AI never holds up the score:

ball saved → ball sent to fans → job in Redis → worker asks the AI → line checked → line saved → line sent to fans

| Topic         | Rule                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Grounding     | The AI is told what happened, but no name and no score. It writes a sentence with `{batter}`, `{bowler}` and `{result}` in it, and the server fills those in from the stored ball.                                 |
| Checking      | A line with a digit, a number word, a player's name, a shot, a fielding position or a claim that is not true of that ball is thrown away. Word lists cannot catch every invented phrase.                           |
| One line only | The save works only while the ball has no line, and only the run that saved it sends it. Two servers or a repeated job cannot produce two.                                                                         |
| Retries       | Three tries with growing pauses. Every 30 seconds a sweep adds balls from the last hour that still have no line. After five unusable answers a ball goes without one.                                              |
| Redis         | [BullMQ](https://docs.bullmq.io) carries the jobs. `commentary_jobs` in PostgreSQL says what is left to do, so losing Redis loses nothing. Without `REDIS_URL` or an AI provider the site runs without commentary. |

`GET /api/matches/:id/commentary?since=<seq>` returns up to 1000 lines after that ball. Over `/ws` a line arrives as `{ "type": "commentary", "seq": 12, "text": "..." }`, where `seq` is the ball it belongs to.

The code is in `commentary.js` (the text rules) and `commentary-queue.js` (queue, worker and sweep) in `apps/api/src`, and in `useCommentary.js` in `apps/web/src`.

Redis must be 6.2 or newer with `maxmemory-policy noeviction`, which is its default. On the VM: `sudo apt install redis-server`, then `REDIS_URL=redis://127.0.0.1:6379` in `.env`. A Redis user with restricted keys must also be allowed `krikbuzz:commentary:*`. Give each environment its own Redis, or they will share one queue.

## Phase 4.4 Ask the match

`POST /api/matches/:id/ask` with `{ "question": "..." }` returns `{ "answer": "..." }`. No login is needed.

| Step          | What happens                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Understand | A question in a known wording is recognised without AI. Otherwise the AI picks one entry from a fixed list of questions, or "unsupported". It never sees a statistic. |
| 2. Work out   | The server computes the answer from the stored balls with the scorecard code.                                                                                         |
| 3. Answer     | The server fills a fixed sentence and checks the numbers and names in it against the facts before sending it.                                                         |

So the AI can at worst choose the wrong question. It cannot invent a number, and instructions hidden in a question have nothing to change. Anything outside the list gets a refusal that names what can be asked.

Top scorer, most wickets, sixes, boundaries and strike rate cover both innings of the current game. Partnership, required rate and previous over use the current innings. The sentence names the match or the innings it is about, because the game may move on before the fan reads it. Players who are level are all named.

| Problem                                                            | Answer                                                            |
| ------------------------------------------------------------------ | ----------------------------------------------------------------- |
| Empty, over 300 characters, not a string                           | 400                                                               |
| Unknown match                                                      | 404                                                               |
| More than 20 questions a minute that need the AI, from one address | 429                                                               |
| The AI is needed but unavailable                                   | 503. The suggested questions still work, because they need no AI. |

The code is in `apps/api/src/ask.js` and `apps/web/src/Ask.jsx`.

## Phase 4.5 AI innings summary

When an innings ends, fans get a card with three highlights. It appears on the Live tab, and the last four are on the Scorecard tab. Each card names its match and innings, because the next innings starts at once.

| Step       | What happens                                                                                                                                                                                                                                                                            |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Detect  | The ball that ends an innings also adds a row to `innings_summaries`, in the same transaction. An innings can be neither missed nor counted twice.                                                                                                                                      |
| 2. Collect | The server works out up to eleven facts from the stored balls: total, top scorer, quickest scoring, most wickets, fours, sixes, best over, extras, best partnership, dot balls and result.                                                                                              |
| 3. Write   | The AI picks three of them and writes one sentence for each, with `{fact}` where the fact goes. The server fills it in.                                                                                                                                                                 |
| 4. Check   | Exactly three different facts. A sentence with a number, a name or a word about winning, losing or the chase is refused, and so are claims the chosen fact does not support. Word lists cannot catch every invented phrase. If one sentence fails, the whole answer is asked for again. |
| 5. Send    | Saved once, then sent as `{ "type": "summary", "summary": { ... } }`. `GET /api/matches/:id/summaries` returns the newest four.                                                                                                                                                         |

It shares the commentary queue, so it needs Redis and an AI provider, retries the same way and gives up after five unusable answers. The AI chooses the facts, so the card of a second innings does not always say who won.

The code is in `apps/api/src/summary.js`, and in `Summary.jsx` and `useSummaries.js` in `apps/web/src`.

## Phase 5.1 design system

Every design decision is a CSS variable in `apps/web/src/tokens.css`: colours by role, type sizes, a 4 px spacing scale, corners, shadows, icon sizes and animation times. `styles.css` only reads them, so a colour is changed in one place.

| Part        | How it works                                                                                                                                                                              |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dark theme  | The same variables with other values under `data-theme="dark"`. It follows the system until the fan presses the sun or moon button. The choice is kept in `localStorage` as `krik-theme`. |
| No flash    | A short script in `index.html` sets the theme before the first paint, because the app itself loads later.                                                                                 |
| Components  | `ui.jsx` has the pieces several screens share: `Panel`, `TryAgain` and `AiMark`.                                                                                                          |
| Readability | Text has a contrast of at least 4.5:1 in both themes. Tests measure it in a browser. Text on the stadium picture is checked by eye.                                                       |
| Animation   | All keyframes are together at the end of `styles.css`, and the system's "reduce motion" setting turns them off.                                                                           |

The Phase 5.1 evals need only a browser (see `BROWSER_EXE`).

## Phase 5.2 application screens

`/` is the landing page with a live preview of the match. `/?match=demo` is the match centre, and `&screen=` opens one of its screens, so every screen can be reloaded, shared and left with Back.

| Screen        | Address               | What it shows                                                                                       |
| ------------- | --------------------- | --------------------------------------------------------------------------------------------------- |
| Landing       | `/`                   | Live preview, "Watch live", sign up, and ways into the features                                     |
| Live          | `/?match=demo`        | Score, batters and bowler, latest innings summary, ball by ball, prediction, questions              |
| Scorecard     | `&screen=scorecard`   | Both innings: batting, extras, total, bowling, fall of wickets, AI summaries                        |
| Commentary    | `&screen=commentary`  | Every ball of the match so far, with AI lines and a filter                                          |
| Predict       | `&screen=predict`     | The open over, when it locks, and the fan's own predictions                                         |
| Leaderboard   | `&screen=leaderboard` | Rankings and "Your performance"                                                                     |
| Fan chat      | `&screen=chat`        | Moderated live chat                                                                                 |
| Ask the match | `&screen=ask`         | The questions and answers of this game as a conversation                                            |
| Admin         | `&screen=admin`       | Pause, resume, bowl one ball, restart the timer, and AI usage. Shown to admins; the server decides. |

- `useRoute.js` reads and writes the address with the browser's History API. There is no router package.
- The landing page and the match centre share one `useMatch` connection, so entering the match opens no second WebSocket.
- `Account.jsx` checks each field with the server's rules before sending, and puts the server's own answer at the right field. It is a dialog, so signing in never takes a fan away from the score.
- On a phone every screen except Live has a smaller score bar, so its own content is in view at once.
- An address with an unknown match says "Match not found" instead of showing the simulated preview.

Sign in with the account from `ADMIN_EMAIL` to see the Admin screen. The Phase 5.2 evals need `TEST_DATABASE_URL` and a browser.

## Phase 5.3 product experience

The page reacts to the match and always says what state it is in.

| Moment                        | What the fan sees                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| A run                         | The score moves and "+1" shows beside it                                                              |
| Four, six, wicket             | A banner over the score for 1.8 s, in its own colour and drawing. The score itself never waits for it |
| First load                    | Grey shapes of the content that is coming                                                             |
| Nothing to show yet           | A sentence that says what will appear, and when                                                       |
| A request that failed         | What went wrong, and "Try again"                                                                      |
| No network                    | "You are offline" with the time of the last update                                                    |
| Server gone, network fine     | "Reconnecting" and a Retry button; the last score stays                                               |
| Connection back               | "Back online", with the number of balls caught up                                                     |
| A screen that cannot be drawn | An error card under the header with "Reload the page", instead of a blank page                        |
| Session expired               | One notice at the top of every screen, in view however far the fan has scrolled                       |

- `useMatch.js` sends a `delivery` event only for a ball that arrives live. A caught-up ball paints the score but never celebrates, because it is old news.
- `Moments.jsx` turns a `delivery` into the banner, the "+4" and one sentence for screen readers. They hear fours, sixes, wickets, ends of overs and innings, and the connection, not every ball.
- `Connection.jsx` is the offline and "Back online" bar.
- `ui.jsx` holds the shared `Skeleton`, `TryAgain` and `ErrorBoundary`.
- Keyboard: a "Skip to content" link comes first, every stop has a visible ring, and focus moves to a heading when the button that had it goes away.
- On a phone the bottom bar steps aside while the on-screen keyboard is open.
- With "reduce motion" on in the system, everything is still said but nothing moves.

Try it: open the match, then switch the browser's developer tools to "Offline" and back. The Phase 5.3 evals need a browser and no database.

## Phase 5.4 bonus features

Three extras: the scorecard without a connection, questions by voice and wicket notifications. No package was added for any of them.

### Offline scorecard

The site can be installed as an app. Without a connection it opens with the last score this browser saw, the full scorecard and the ball feed, and says when it was last updated.

| File                          | What it does                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------- |
| `public/manifest.webmanifest` | Name, colours and icons, so that a phone can add the site to its Home Screen                             |
| `src/sw.js`                   | The service worker. It keeps the built files and answers a page load with them when the network fails    |
| `vite.config.js`              | Writes `dist/sw.js` with the list of built files and a version made from their content                   |
| `src/savedMatch.js`           | Keeps the last score of up to three matches in `localStorage` and ignores anything damaged when it reads |

- `/api` and `/ws` are never cached. An old score is only ever shown as "Saved score", never as live.
- The saved score is not used to resume the feed. When the server answers, the match is loaded afresh.
- A new deployment has a new version, so fans get it on their next load. The worker keeps a page only together with the files it names; if a deployment lands halfway, it keeps the old version and tries again on the next load.
- If a screen cannot be drawn, the saved scores are forgotten, so that a reload starts clean.
- `npm run dev:web` has no service worker. Try it with `npm run build` and `npm run dev:api` on http://localhost:3000: open the match, stop the API and reload.

### Ask by voice

The microphone button in "Ask the match" turns speech into text and asks it like a typed question. Asking by voice switches "Read answers aloud" on; the button shows that and switches it off.

- `useVoice.js` uses the browser's own speech recognition and voice. Chrome, Edge and Safari have recognition; in other browsers the button is absent and the page says so. Typing always works.
- Words the browser is unsure of are never asked. They stay in the box to be checked, and speaking again replaces them.
- The browser may send the audio to its maker's speech service. This site never receives, records or stores it.

### Wicket notifications

A signed-in fan opens the bell on the Live screen, turns alerts on and chooses whose wickets and how often. A wicket then arrives as a notification, also when the page is closed.

1. The simulator stores a wicket. After the commit it calls `push.wicketFell`, which returns at once, so the live feed never waits.
2. One SQL statement chooses who is told and marks the time, so two quick wickets cannot both pass a "one per 5 minutes" limit.
3. `webpush.js` encrypts the message for each browser (RFC 8291) and signs the request with the site's key (RFC 8292), using only `node:crypto`.
4. The browser maker's push service delivers it, and `public/sw-push.js` shows it.

Set it up once for each site:

1. Run `npm run push:keys` and put the two keys in `.env`. On the VM run `git pull` first, because the command is new, or make the keys on a laptop and copy them.
2. Set `VAPID_SUBJECT` in `.env`, so that the push services can reach you: `mailto:you@example.com` without a space, or the site's `https://` address.
3. Run the migrations (`010_push.sql`) and restart. On the VM that is the redeploy command above. The log says "Wicket push is on".

Set all three or none. With a wrong value the redeploy command stops with a message that names it, and the site stays down until you correct it and run the command again.

Without the keys the site works as before and the panel says that alerts are not available. Keep the keys: a new pair ends every subscription. Notifications need HTTPS or `localhost`, and an iPhone needs the site on its Home Screen first.

- The server only calls the push services of Google, Mozilla, Microsoft and Apple, whatever address a client sends.
- A fan has at most ten browsers subscribed. Signing out removes this one, whoever turned it on: a browser has a single subscription, shared by its tabs.
- A push that fails is not retried, because an old wicket is no news. An address the service reports as gone is deleted.

`apps/api/evals/day-5.eval.js` walks the whole site from signup through every feature, on a phone and on a desktop.
