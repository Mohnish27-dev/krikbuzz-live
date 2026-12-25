# Krikbuzz Live · architecture

Day 1 + Checkpoint 2 are implemented and deployed live on **Azure for Students** over HTTPS/WSS at `https://krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com`. Implemented components: PostgreSQL schema (`matches`, `balls`, `commentary_jobs`, `users`), `demo` seed, optional env-driven admin seed, transactional simulator, REST match/ball/auth endpoints, admin-guarded `/api/matches/:id/simulate`, Phase 1.2 middleware (CORS, request logger, JSON parser, env/body validation, centralized error handler), ESLint/Prettier setup, static asset serving, Caddy TLS proxy, and race-free `/ws` replay.

The local React client loads the match summary and deliveries since the last game ended. It discards any rows newer than the summary before subscribing from that same sequence. It then applies ordered events with the shared engine and builds both views from the shared scorecard code. A gap or reset triggers a fresh read. Predictions and the leaderboard use the API. Fan chat and AI commentary use the API and are described in the README. Match questions are answered by the server from stored deliveries.

```mermaid
flowchart TD
  UI[React browser] -->|HTTPS / WSS| Proxy[Caddy TLS proxy]
  Proxy -->|HTTP / WS :3000| API[Express API + WS hub]
  API --> DB[(PostgreSQL 16)]
  SIM[Single demo simulator] -->|Commit delivery and job| DB
  SIM -->|After commit| API
  DB -->|Replay| API
  DB -->|Pending commentary| Worker[AI worker]
  Worker -->|Validated result| DB
  Worker -->|Commentary by seq| API
```

## Actual deployment (Phase 1.5 — 2026-12-21)

- **Platform:** Microsoft Azure for Students (`$100` credit, no credit card required; switched from Oracle Cloud Always Free due to card verification).
- **Compute:** `krikbuzz-live-vm` in `krikbuzz-live-rg`, region `indiasouthcentral` (from the subscription's allowed region policy: `eastasia`, `indonesiacentral`, `indiasouthcentral`, `koreacentral`, `japaneast`), shape `Standard_B2ts_v2` (2 vCPUs, 1 GiB RAM x64, 2 GB swap file), Ubuntu 24.04.5 LTS, static IPv4 `172.198.136.49`, auto-shutdown disabled so the simulator runs 24/7.
- **Database:** Self-hosted PostgreSQL `16.16` bound strictly to `127.0.0.1:5432` (not exposed publicly). Kept raw `pg` + sequential SQL migrations (Drizzle ORM skipped by decision).
- **Process & TLS:** Single Node.js `v22.24.0` service managed by `systemd` (`krikbuzz.service`, `Restart=always`) behind Caddy `v2.11.9` terminating automatic Let's Encrypt HTTPS and WSS on the same domain (`krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com`). Only ports `22`, `80`, and `443` are open inbound.
- **Cost & limits check (through January 31):** `Standard_B2ts_v2` is priced at `0.0112 USD/hr` (~`$8.18/mo`, eligible for the 750 hrs/mo Azure for Students allowance). Even without the free-hours offset, running 24/7 through January 31 stays far under the `$100` student credit. Avoided Neon free Postgres because a continuous 2.5s simulator prevents scale-to-zero and would exceed the 100 CU-hours/mo free limit.
- **Verified:** Public `GET https://krikbuzz-live-27.indiasouthcentral.cloudapp.azure.com/api/health` returned `200 {"status":"ok"}`; simulator observed committing at `commit=5ms`, `gap=2508ms`.

## Day 2 cricket engine

The timer in `simulator.js` picks an outcome. The pure function `applyDelivery(match, outcome)` in `engine.js` returns the delivery, next state and an optional game result. It accepts its own next state for deterministic replay. `scoreInnings` independently totals an ordered innings.

Roster indices start at zero. The openers occupy positions 0 and 1. Caught and bowled dismissals replace the striker with the next unused batter. The value 11 means the XI is exhausted. Odd completed runs change ends, excluding the automatic extra on a wide or no-ball. The sixth legal delivery swaps ends again. Each innings resets the pair and bowler.

The store locks the match row and inserts the ball. On the final delivery it inserts the result before updating `current_game`. Both writes, the snapshot update and the commentary job commit together. A failed insert rolls back the delivery and leaves the sequence available for retry. WebSocket publication follows commit.

## Database & simulator milestone

Create matches with id, current_game, last_seq and current innings state. Seed demo. Store balls with primary key (match_id, seq), game number, innings, over number, batter, bowler, kind, total runs, batter runs, wicket and timestamp. Distinguish batter runs from team runs for top scorer. Add player IDs and dismissal metadata as needed. Run one simulator every 2.5 seconds and measure actual gaps. Lock the match row, increment last_seq, insert the delivery, update the snapshot and enqueue commentary in one transaction. Only publish after commit. Restart from storage. Loop by advancing current_game while keeping seq increasing. Test two loops and a process restart.

Use a single Node service for REST, static assets and WebSockets initially. Keep PostgreSQL persistent. Serve through HTTPS and WSS on the same domain. Avoid hosts that suspend the simulator. Check costs and quotas through January 31. Never put model keys in the browser.

## Contract and acceptance tests from screenshots 2–4

| Interface                           | Check                                                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| GET /api/health                     | 200 and exactly {"status":"ok"}                                                                                                         |
| POST /api/auth/signup               | email, password, name. Return token and user. Ignore client role and create fan.                                                        |
| POST /api/auth/login                | email, password. Return token and user. Use Bearer auth.                                                                                |
| GET /api/matches                    | Must include demo.                                                                                                                      |
| GET /api/matches/:id/balls?since=42 | Return {"balls":[...]} with every seq greater than 42 in ascending order.                                                               |
| /ws?matchId=demo&since=42           | JSON ball events with type "ball" and increasing integer seq. Test replay while new events arrive.                                      |
| POST /api/matches/:id/predictions   | innings, over, bucket. Allow only 0-5, 6-10, 11+. Test boundaries 5, 6, 10 and 11.                                                      |
| GET /api/matches/:id/leaderboard    | Update live after scoring once per completed over.                                                                                      |
| POST /api/matches/:id/chat          | text. Match-only broadcast. Five messages per user per rolling ten seconds. Test sixth rejection and abusive input HTTP 422 separately. |
| POST /api/matches/:id/ask           | question. Return an answer string in {"answer":"..."}. Test unsupported facts and ties.                                                 |
| POST /api/matches/:id/simulate      | Require admin on server. Test anonymous, fan and admin separately.                                                                      |

## Decisions to explain

- Replay race. Attach the socket in buffering mode first. Read committed highest seq H. Query since < seq <= H, ordered. Flush buffered events above H in order, discard duplicates and switch to live in the same synchronous turn. Recover gaps from storage. Store only the last contiguous applied seq in the browser alongside matching state. A fresh browser needs a score snapshot and its seq. Test disconnect after 42, replay 43–45 with 46 arriving mid-query, then verify exactly 43,44,45,46.
- Predictions. Use a unique key (user_id, match_id, game, innings, over_number). Both simulator and prediction writes lock the same match row. Reject late entries after the first delivery, including a wide. Award 10 for exact, 3 for adjacent and 0 otherwise. Adjacent is an interpretation of “next one”. Store one result per prediction so retries cannot double points. Scope the board to the current game and disclose that decision. Fans with equal points share a rank (1-1-3), and a fan is listed after their first scored prediction. The last game's top 3 stays visible, because the next game starts at once. After a scored over or a new game the server reads the board once and pushes one `leaderboard` message, which has no `seq` and never arrives before the ball that caused it. Only the next over is open; predictions close during the last over of a game until the new one starts. Only an over with six legal balls is scored. One cut short by the end of an innings is void.
- AI. Persist a job per ball, validate output against event facts and retry failures. Send commentary separately with the original seq. For questions, let the model select an allowed intent, then compute facts with parameterized queries and fill a controlled response. Never execute generated SQL. Reject unsupported questions. Moderate before storing or broadcasting chat. Explicitly surface outages. At 2.5 seconds per delivery, 86,400 / 2.5 = 34,560 deliveries per day. Check actual model quotas and consider batching several labeled balls with independent outputs.
- Load. Connect 50 deployed clients. Compare each receipt with server publish time using synchronized clocks and report clock uncertainty. Record maximum delay, missing, duplicate and reordered events. Test replay separately. At 100,000 fans, measure outgoing bandwidth, open sockets, memory, slow clients and reconnect bursts. Serialize once per ball. Bound queues and reconnect slow clients with replay. Redis fan-out across instances is built and optional (`REDIS_URL`): one instance owns the simulator, sends each ball to its own fans first and then publishes it for the others. PostgreSQL stays the only source of truth, so an event lost in Redis is replayed from there.
- UX. Keep score and connection status visible. Show a last-updated time when offline. Include loading, empty, error and retry paths, keyboard focus and concise screen-reader announcements. The offline scorecard shows the last stored score with its time and is never a replay cursor.
- Offline and push. The service worker keeps built files only, never `/api` or `/ws`, so an old score can never pass as live. Wicket notifications are sent after the commit, by the one instance that owns the simulator, so nobody gets two. Choosing the recipients and marking their time limit is one statement. The server calls an address that a client gave it, so only the known push services are allowed. A round is given up 30 seconds after the wicket and nothing is retried, because the next wicket is soon.
