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

## Wrong assumptions

Do not treat `bufferedAmount` shrinking as proof that a WebSocket client is alive, because it only drops when a whole batched write completes. Use the send callback, which shows the data has left the process. It does not prove the client received it. The orchestrator's Phase 3.1 brief made this assumption, and the worker replaced it with the send callback.

Start an eval recording from a known state, and compare the full sequence rather than part of it. In Phase 3.2 the orchestrator's eval failed on correct behaviour, because the recorder also logged the score already on screen.

## Style drift

## Process

Every test must fail when the feature it covers is removed, so check each one by removing the fix and running it. Isolate one mechanism per test, and make sure the other features cannot also make it pass. In Phase 3.1 a malformed-frame test passed without the fix because the bad frame was never sent, no test caught `while` changed to `if` in the buffered flush, and a slow-client eval with a short heartbeat passed either way. A fake store that took its snapshot before its delay also meant replay dedupe was never exercised. In Phase 3.2 a "becoming visible" retry also fired `online`, so it passed without the visibility code, and the buffering eval passed without buffering because gap recovery hid it. A duplicate-connection check read the server's count before late sockets had arrived, and a "painted once" eval caught a repaint only sometimes because React batches quick updates, while tests with spaced messages caught it every time.

Phase 3.1 left these test gaps open: backoff's 30 s cap and its reset after a successful reconnect, a `since` ahead of the server's last sequence, and the hub wiring in `apps/api/src/index.js`. Phase 3.2 closed the 30 s cap, the backoff reset and `since` ahead of the server. Still open are the hub wiring in `apps/api/src/index.js`, gap recovery that has only run against in-memory stores and not real PostgreSQL, and unmount cleanup of `useMatch`, which no project test covers. One lost ball also causes one database read per connected fan, and this was not load-tested above 50.

New files in `.claude/agents` are not available until the harness reloads them, so check that a new agent has loaded before relying on it. Playwright failed in Phase 3.1 because its browser was missing for the installed version, and setting `BROWSER_EXE` to the installed Chrome fixed it. Slow checks that do not depend on each other should run in parallel, but timing-sensitive evals should not run as parallel copies.

Before reporting, check for and stop any background test processes you started, because a subagent's background test run can be left behind. Found in Phase 3.2.
