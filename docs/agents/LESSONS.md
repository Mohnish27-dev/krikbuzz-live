# Lessons

Mistakes found while building, written as rules. Every agent reads this first. The memory-keeper agent updates it after each phase.

## Edge cases

Never put client-supplied values such as a match id into a WebSocket close reason, and keep them under 123 bytes. The `ws` library throws on a longer reason, and inside an async event handler that throw crashed the whole process from one long URL. Found by the verifier as a blocking defect in Phase 3.1; it existed before that phase and the orchestrator's brief had missed it.

Attach an `error` listener to a socket before closing or rejecting it. A rejected socket was closed first, and a malformed frame then crashed the process. Found during Phase 3.1 planning.

A send queue limit for slow clients must not apply to a client that is still receiving its replay. A big `since=0` replay exceeds any such limit, so the client would be dropped and reconnect in an endless loop. Pace the replay, and apply the limit only to live clients. Found during Phase 3.1 planning.

Gap recovery must cover balls lost while a client is still catching up, not only once it is live. The orchestrator's Phase 3.2 brief covered live clients only, and the server worker found the catch-up case beyond the brief.

A loop that re-reads storage after a miss must stop when storage is behind what was already published, for example after a database failover. Each further read must need a newly published ball, and that limit must be computed before the read, not after it. In Phase 3.2 the server verifier found a loop that re-read 41 times in one second.

Reset the client's reconnect backoff on `online`, on waking up and on Retry. Keeping the old count left the viewer on "Connection lost" for up to 30 s after one failed attempt. The client verifier found this in Phase 3.2.

Never replace real data with sample data because a request failed. Retry restarted the React effect, and with the API down it replaced the real score with the preview match. The bug predated Phase 3.2, and the client verifier found it in that phase.

A status set by a button must first check that the connection is not already live. A late click left "Connecting" on screen for up to 15 s. The client verifier found this in Phase 3.2.

Take a transaction-level advisory lock before applying migrations. Parallel servers that started on an empty database applied the same migration at once, and 35 of 48 starts failed when the verifier measured it. The bug predates Phase 3.3, which added the lock to `runMigrations`.

When a library error carries its own 4xx status, return that status with a standard message and never the library's text. Only do this when the status is a whole number, because Express throws on any other value, and such errors had been answered with 500. The verifier found this in Phase 3.3 with bad percent-encoding and an unsupported charset.

Catch provider errors inside the AI code before they reach the 4xx pass-through rule above. Otherwise an AI client's own 401 or 429 reaches the fan as if it were the fan's error, with no log line. This was noted in Phase 3.3 for the AI phase (M6).

## Wrong assumptions

Do not treat `bufferedAmount` shrinking as proof that a WebSocket client is alive, because it only drops when a whole batched write completes. Use the send callback, which shows the data has left the process. It does not prove the client received it. The orchestrator's Phase 3.1 brief made this assumption, and the worker replaced it with the send callback.

Start an eval recording from a known state, and compare the full sequence rather than part of it. In Phase 3.2 the orchestrator's eval failed on correct behaviour, because the recorder also logged the score already on screen.

Release what holds a database connection before closing the pool, in one `t.after` hook, because `t.after` hooks run in the order they were added. In Phase 3.3 closing the pool before the simulator released its connection hung the orchestrator's eval for two minutes.

Use an outer `timeout` around the test command rather than `--test-timeout`, because `--test-timeout` also limits each whole test file. The orchestrator's instructions to the judge used it, and in Phase 3.3 it cancelled slow browser files that were passing.

## Style drift

## Process

Every test must fail when the feature it covers is removed, so check each one by removing the fix and running it. Isolate one mechanism per test, and make sure the other features cannot also make it pass. In Phase 3.1 a malformed-frame test passed without the fix because the bad frame was never sent, no test caught `while` changed to `if` in the buffered flush, and a slow-client eval with a short heartbeat passed either way. A fake store that took its snapshot before its delay also meant replay dedupe was never exercised. In Phase 3.2 a "becoming visible" retry also fired `online`, so it passed without the visibility code, and the buffering eval passed without buffering because gap recovery hid it. A duplicate-connection check read the server's count before late sockets had arrived, and a "painted once" eval caught a repaint only sometimes because React batches quick updates, while tests with spaced messages caught it every time. In Phase 3.3 a transaction test failed only at COMMIT, which proves nothing because code after it never runs, so to prove two writes share a transaction, make the second write fail and check that the first was undone. Over totals were first tested only in game 1 and innings 1 with zeros elsewhere, so a query missing its game or innings filter passed; give test data non-zero values in other games and innings.

Phase 3.1 left these test gaps open: backoff's 30 s cap and its reset after a successful reconnect, a `since` ahead of the server's last sequence, and the hub wiring in `apps/api/src/index.js`. Phase 3.2 closed the 30 s cap, the backoff reset and `since` ahead of the server. Still open are the hub wiring in `apps/api/src/index.js`, gap recovery that has only run against in-memory stores and not real PostgreSQL, and unmount cleanup of `useMatch`, which no project test covers. One lost ball also causes one database read per connected fan, and this was not load-tested above 50. Phase 3.3 did not close the earlier gaps. New in Phase 3.3: predictions and balls share one row lock, which measured fine with 500 fans on one machine, but with a remote database (about 30 ms round trip) replays took over 20 s, so keep the database on the same machine. A NUL byte in the login email still gives 500, and the Azure VM itself was not measured.

Database behaviour (locks, uniqueness, transactions) must be tested on real PostgreSQL, not only on in-memory stores. A temporary cluster from `initdb` on another port works, passed as `TEST_DATABASE_URL`, and the owner's `DATABASE_URL` is never used. Tests that create databases run only with `TEST_DATABASE_URL`. Phase 3.3 found this setup works.

New files in `.claude/agents` are not available until the harness reloads them, so check that a new agent has loaded before relying on it. Playwright failed in Phase 3.1 because its browser was missing for the installed version, and setting `BROWSER_EXE` to the installed Chrome fixed it. Slow checks that do not depend on each other should run in parallel, but timing-sensitive evals should not run as parallel copies.

Before reporting, check for and stop any background test processes you started, because a subagent's background test run can be left behind. Found in Phase 3.2.
