# Lessons

Mistakes found while building, written as rules. Every agent reads this first. The memory-keeper agent updates it after each phase.

## Edge cases

Never put client-supplied values such as a match id into a WebSocket close reason, and keep them under 123 bytes. The `ws` library throws on a longer reason, and inside an async event handler that throw crashed the whole process from one long URL. Found by the verifier as a blocking defect in Phase 3.1; it existed before that phase and the orchestrator's brief had missed it.

Attach an `error` listener to a socket before closing or rejecting it. A rejected socket was closed first, and a malformed frame then crashed the process. Found during Phase 3.1 planning.

A send queue limit for slow clients must not apply to a client that is still receiving its replay. A big `since=0` replay exceeds any such limit, so the client would be dropped and reconnect in an endless loop. Pace the replay, and apply the limit only to live clients. Found during Phase 3.1 planning.

## Wrong assumptions

Do not treat `bufferedAmount` shrinking as proof that a WebSocket client is alive, because it only drops when a whole batched write completes. Use the send callback, which shows the data has left the process. It does not prove the client received it. The orchestrator's Phase 3.1 brief made this assumption, and the worker replaced it with the send callback.

## Style drift

## Process

Every test must fail when the feature it covers is removed, so check each one by removing the fix and running it. Isolate one mechanism per test, and make sure the other features cannot also make it pass. In Phase 3.1 a malformed-frame test passed without the fix because the bad frame was never sent, no test caught `while` changed to `if` in the buffered flush, and a slow-client eval with a short heartbeat passed either way. A fake store that took its snapshot before its delay also meant replay dedupe was never exercised.

Phase 3.1 left these test gaps open for Phase 3.2 (judge) to carry forward: backoff's 30 s cap and its reset after a successful reconnect, a `since` ahead of the server's last sequence, and the hub wiring in `apps/api/src/index.js`. Phase 3.2 should not assume these are covered.

New files in `.claude/agents` are not available until the harness reloads them, so check that a new agent has loaded before relying on it. Playwright failed in Phase 3.1 because its browser was missing for the installed version, and setting `BROWSER_EXE` to the installed Chrome fixed it. Slow checks that do not depend on each other should run in parallel, but timing-sensitive evals should not run as parallel copies.
