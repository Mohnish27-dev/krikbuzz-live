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

Attach an `error` listener to every pg Pool, and to each client it checks out, by adding one on the pool's `connect` event. An idle connection that drops emits `error` on the pool, and with no listener one lost database connection crashed the whole process. try/catch around the query cannot catch it. The missing listener predated Phase 3.4, but the new background leaderboard read made the crash far more likely. The verifier found it as a blocking defect, and the worker's 103 tests and the orchestrator's evals had all missed it. The same applies to every copy a library makes of a client: in Phase 4.3 BullMQ reopened its own copy after `close()`, by then without its error listeners, and the process crashed. Listen on and destroy every copy yourself.

Give background reads that nobody awaits a time limit, using `SET LOCAL statement_timeout` inside that transaction only, because a full replay or a migration may rightly take longer. Ten hung board reads used up the connection pool and blocked REST requests and shutdown in Phase 3.4. The limit does not cover waiting for a pool connection or a dead network link, so those need their own limit.

A read made after publishing ball N can already include ball N+1, which is committed but not yet published. Give derived data an `asOf` sequence number, send it only once the client has reached that ball, and never let an older `asOf` replace a newer one. The orchestrator's Phase 3.4 brief missed this, and the orchestrator found it while writing evals.

Report Redis recovery only after an operation has worked in each direction. A Redis error reply to PUBLISH rejects the promise without emitting `error`, so an empty catch hid it, and the log said "restored" while nothing was published. A standby that never publishes needs a probe to prove it can. Found by the verifier as a blocking defect in Phase 3.5.

Re-subscribe yourself after a subscribe fails on a connected client, because the library does not repeat it. Found in Phase 3.5, and the worker confirmed it after the orchestrator's follow-up question.

Validate `REDIS_URL` the way the library will read it, and never print the value. Some bad values passed our check and crashed startup with a message that did not name the setting. Found in Phase 3.5.

Browsers told the same thing at the same moment must not all ask the server at once. Spread the reads after a silent reconnect as well as after a push. The first version spread only the push reads, and with 1500 fans it came close to showing "Reconnecting". Found by the verifier in Phase 3.6.

Guard every parse of stored browser data, such as sessionStorage, and fall back to a default when it is broken. A broken stored value blanked the whole page. Found by the verifier in Phase 3.6. Storage can also break a screen in ways a shape check does not foresee, and a reload repeats it, so when a screen cannot be drawn, forget the saved data. Found by the verifier in Phase 5.4.

A rule that refuses older data needs a way out for when the data really goes backwards, for example after a database restore. Found by the verifier in Phase 3.6. Found again in Phase 4.1, where the client kept only the 50 highest message ids, so new messages never appeared after a database reset.

Keep keyboard focus when a button disappears or is disabled. `aria-disabled` keeps focus, and after "Try again" focus must move on to the next control. Found in Phase 3.6. A sticky notice also covered controls that Shift+Tab reached, until `scroll-padding-top` cleared it. Found by the worker in Phase 5.2. The h1 that took focus was leaving in the same update, because the match component is keyed and the preview was replaced by the real match. Move focus after the update, in a microtask, to an element that exists then. Found by the verifier in Phase 5.3. Two sticky bars with one offset hid a "session expired" notice behind the offline bar, and the orchestrator had called that acceptable without looking. Test sticky elements together, scrolled. Found by the worker in Phase 5.3.

Nothing one user's input can cause may start a shared cooldown, because one fan's text could then switch a provider off for everyone. Bad output, an HTTP 400 and a gateway 403 for flagged input must fail only that call. The orchestrator's Phase 4.2 brief let any failure cool a provider down. The worker found the bad-output and 400 cases, and the verifier found the 403 case as a blocking defect.

A timeout counts as an outage only when the attempt had its full time. A fallback given only the time left after a slow primary was cooled while healthy, so with Gemini hanging every call failed. Found by the verifier as a blocking defect in Phase 4.2.

A call's overall deadline must be well above twice the per-attempt timeout, or two hanging attempts at the primary leave no time for the fallback. The orchestrator's first chat brief used 4 s attempts and an 8 s deadline, which would never have reached the fallback. The worker noticed this in Phase 4.2.

Every user-written value that other fans can see gets the same cleaning and checks as the message text, including display names. A name with an abusive word or a direction-override character was shown publicly in Phase 4.1. The orchestrator's brief covered only the message text, and the verifier found the name case.

Cap combining marks per character, and reject messages made only of invisible characters. Unlimited combining accents on one letter drew over other fans' messages, and an all-invisible message showed as blank. The verifier and the worker both found this in Phase 4.1.

A word that is also a real first name or an ordinary word stays off the local banned list and is left to the AI. The list held "randi", a real name, and the verifier found it in Phase 4.1.

A word list cannot catch every bad AI line, so say so in the docs and do not present it as a guarantee. Before review, probe the list with a table of plausible false lines and ordinary good lines, because a synonym for a banned dismissal ("traps him leg before", "back to the pavilion" on a dot ball) passed a list made only from the brief's sample words. Found in Phase 4.3.

Check the ball type before accepting a run. A wide's or no-ball's first run is a penalty that nobody ran, so "run" was wrong on those balls even though runs were allowed on others. Found in Phase 4.3.

Test cleanup must touch only the database or the keys the test created itself, because a test address can turn out to be a real server. The orchestrator's eval helper first emptied the whole test Redis. It was caught before any harm was done, in Phase 4.1.

Any sentence the AI writes about live data must name the match or innings it describes, because a server answer can describe a newer innings or game than the page shows. A label the page added went stale, and "in this game" was ambiguous at a game change. Found twice in Phase 4.4.

When a number check runs on a sentence that carries a label such as "Match 1", the check must ignore the label's number without treating that number as a fact. Found in Phase 4.4.

When a server value already states a result, such as a win or a loss, forbid the AI from saying anything about that result in its own words. Allowing words only "where the fact supports them" needs a rule for every direction of the result. In Phase 4.5 the server's fact was true, but the AI wrote "a win by 9 wickets" for a failed chase. If a guarantee is ever needed, the server must write the sentences and the model may only choose among them.

Check text contrast against the real pixels behind the text, at several viewport widths, not against a flat colour at one width. A picture behind small text can fall far below the target between breakpoints, while contrast tests at one width still pass. In Phase 5.1 the hero text was as low as 1.9:1 between 560 and 799 px. The orchestrator measured the real pixels at twelve widths and found it. The gap predated this phase.

Anything the page keeps in localStorage needs a decision about tabs that are already open. Without a `storage` listener, a theme changed in one tab did not reach the other open tabs. Decide whether open tabs follow the change, and test that case. Found by the verifier in Phase 5.1.

An answer belongs to the form that asked, so block the "switch to the other form" control while a request is open, or drop the late answer. In Phase 5.2 the switch stayed usable during a request, and the refusal named a field the other form did not have. Calling `focus()` on that missing field threw, and React blanked the whole page. The verifier reproduced it only after adding 800 ms of latency, so test forms with slow answers as well as fast ones. Found by the worker and the verifier in Phase 5.2.

Do not cap a password with `maxLength`, because the browser silently cuts a pasted value. Validate the length and show a message instead. Found by the worker in Phase 5.2.

A live region that receives the same text again is not read out again, so empty it between two identical messages. Found by the worker in Phase 5.3.

Work that goes on after a sign-out must check who is signed in after every `await`, because the account may have changed during the wait. A notification turn-on waiting for the permission prompt removed the next fan's subscription, and a late 401 for the first fan signed the second one out. Found by the verifier in Phase 5.4.

A service worker must keep a page and the files it names from one build, or refuse to install. A deployment during an install kept a page naming a script that was not kept, which gave a blank page. A page that names no files, such as a maintenance notice, must be refused too, because `every` on an empty list is true. Found by the verifier in Phase 5.4.

A failed or lost answer does not show whether the change was made, so read the state again instead of showing the old value. "Saved." appeared when nothing had been saved. Found by the verifier in Phase 5.4.

Work kept aside while something else runs must be sent or dropped on purpose. A choice made while the panel was re-reading showed "Saving…" and was never sent. Found by the worker in Phase 5.4.

## Wrong assumptions

Do not treat `bufferedAmount` shrinking as proof that a WebSocket client is alive, because it only drops when a whole batched write completes. Use the send callback, which shows the data has left the process. It does not prove the client received it. The orchestrator's Phase 3.1 brief made this assumption, and the worker replaced it with the send callback.

Start an eval recording from a known state, and compare the full sequence rather than part of it. In Phase 3.2 the orchestrator's eval failed on correct behaviour, because the recorder also logged the score already on screen.

Release what holds a database connection before closing the pool, in one `t.after` hook, because `t.after` hooks run in the order they were added. In Phase 3.3 closing the pool before the simulator released its connection hung the orchestrator's eval for two minutes. The same order hung an eval in Phase 5.2, so clean up in reverse order of creation. Found in Phase 5.2.

Use an outer `timeout` around the test command rather than `--test-timeout`, because `--test-timeout` also limits each whole test file. The orchestrator's instructions to the judge used it, and in Phase 3.3 it cancelled slow browser files that were passing. After an outer `timeout`, check that the process is gone: in Git Bash on Windows it may not stop node, so a run believed dead overlapped with the next one in Phase 3.4.

When a new test fails before the fix, check that it fails for the intended reason. The orchestrator's first lost-connection eval borrowed the only idle connection to end the other connections, so there was nothing left to lose and the eval did not test the fix. Found in Phase 3.4.

Do not assume that node-redis v6 `pingInterval` and `socketTimeout` reveal a half-dead connection while publishing, because each publish restarts the timeout. An unanswered PING does reveal it. The library's own reconnect timer cannot be cancelled by `close()`. Found in Phase 3.5.

Read the brief again before deciding that the code is wrong when an orchestrator eval fails. In Phase 3.6 the evals made three wrong assumptions: the closed-period eval expected no sign-in button, although the brief allows one; it clicked an `aria-disabled` button, so Playwright waits for ever, and `isDisabled` should be checked instead; and it forgot that a wide viewport raises the target.

Request and refusal formats of the real AI provider and gateway are checked only against fakes, so they stay unverified until the owner runs `npm run ai:check`. Until then, report them as open and do not call them tested. Open since Phase 4.2.

When another machine's clock decides when something happens, poll for the change instead of waiting an exact time. An eval waited exactly 10.2 s for a ten-second limit and failed, because the Redis clock in WSL runs about 4% slow. The orchestrator made this assumption in Phase 4.1.

A connection that goes silent without closing raises no error, so every long-lived connection needs a silence limit longer than its longest normal quiet spell. In Phase 4.3 the queue worker hung for good on one. Also check a library's default reconnect strategy, because it may give up after a timeout. Found in Phase 4.3. A queue connection that is silent only because its workers are busy is not dead, so a silence limit must not read that quiet as an outage. In Phase 4.5 such a limit logged false outages.

Do not assume a nullable `anyOf` in a JSON schema is accepted by every AI provider. Use a plain enum with a "none" value, and check the result again on the server. Found in Phase 4.4.

Figures shown side by side must be worked out from one source, because two requests can answer at different moments. In Phase 5.2 "Your performance" showed 13 points beside 0 scored overs, since the numbers came from two requests. Found by the orchestrator in Phase 5.2.

Do not decide "offline" from `navigator.onLine` alone, because it reported offline on localhost without Wi-Fi while the match was live. The app's own connection decides, and the browser flag is only a hint. Found by the worker in Phase 5.3.

A browser has one push subscription, shared by all its tabs and fans, and an old subscription object's `unsubscribe()` removes the current one. Change it one task at a time and never "clean up" your own, and make test stand-ins behave the same way. Found by the verifier in Phase 5.4.

Group push sends by the allowlist entry, not by address origin, because one push service uses many host names. The orchestrator grouped by origin and so lost the limit for each push service. Found by the verifier in Phase 5.4.

Follow README setup steps literally on the machine they are for, because a command may not exist there yet. `npm run push:keys` did not exist on the VM before `git pull`, and a wrong key stopped the migration step, not the server start. Found by the verifier in Phase 5.4.

When a mutation survives, check whether the changed line does anything before writing a test for it, because the line may be dead code. `ignoreVary` had no effect with lookups by path, and it was removed after a test proved that. Found by the worker in Phase 5.4.

## Style drift

Optional arguments follow the neighbouring modules. One module crashed on `logger: null` while the others allowed it, so check the neighbours' default before writing a new signature. Found in Phase 4.3.

Write the reason for a changed threshold beside its value, as a comment, because a bare number cannot be checked later. Found by the orchestrator in Phase 5.2, where changed thresholds had no reason beside them.

Whoever removes a focus outline must show a clear ring elsewhere. Text boxes lost their outline and the frame around them changed only in a thin colour. Found by the orchestrator's keyboard eval in Phase 5.3.

## Process

Every test must fail when the feature it covers is removed, so check each one by removing the fix and running it. Isolate one mechanism per test, and make sure the other features cannot also make it pass. In Phase 3.1 a malformed-frame test passed without the fix because the bad frame was never sent, no test caught `while` changed to `if` in the buffered flush, and a slow-client eval with a short heartbeat passed either way. A fake store that took its snapshot before its delay also meant replay dedupe was never exercised. In Phase 3.2 a "becoming visible" retry also fired `online`, so it passed without the visibility code, and the buffering eval passed without buffering because gap recovery hid it. A duplicate-connection check read the server's count before late sockets had arrived, and a "painted once" eval caught a repaint only sometimes because React batches quick updates, while tests with spaced messages caught it every time. In Phase 3.3 a transaction test failed only at COMMIT, which proves nothing because code after it never runs, so to prove two writes share a transaction, make the second write fail and check that the first was undone. Over totals were first tested only in game 1 and innings 1 with zeros elsewhere, so a query missing its game or innings filter passed; give test data non-zero values in other games and innings. In Phase 4.2 a test titled "retry is cut short" had timings that never cut the retry short, so it passed with the code broken; check that each test's timings force the case its title names. In Phase 4.3 a test for a close race passed with the fix removed, because its timing differed from the reproduction; for a race, remove the fix and run the test several times to see it fail. In Phase 5.1 a test "the stored choice wins after a reload" passed with the feature removed, because the stored choice (dark) and the system setting it was tested against (dark) were the same. A preference test must end with the stored value and the system value different. In Phase 5.2 a guard that closed a dialog during a request had no test, and removing it broke nothing; the verifier's mutation found it. Mutation checks must cover guards as well as features. Found in Phase 5.2.

An eval whose fake AI is always honest proves nothing about validation. Give each lie one fault, so a failure shows which rule caught it, and assert that the AI really was asked, because a lie the AI never saw is untested. In Phase 4.3 one lie with several faults hid which rule caught it, and two evals would have passed with the feature deleted. In Phase 4.4 two refusal evals would have passed if the AI was never asked.

Phase 3.1 left these test gaps open: backoff's 30 s cap and its reset after a successful reconnect, a `since` ahead of the server's last sequence, and the hub wiring in `apps/api/src/index.js`. Phase 3.2 closed the 30 s cap, the backoff reset and `since` ahead of the server. Still open are the hub wiring in `apps/api/src/index.js`, gap recovery that has only run against in-memory stores and not real PostgreSQL, and unmount cleanup of `useMatch`, which no project test covers. One lost ball also causes one database read per connected fan, and this was not load-tested above 50. Phase 3.3 did not close the earlier gaps. New in Phase 3.3: predictions and balls share one row lock, which measured fine with 500 fans on one machine, but with a remote database (about 30 ms round trip) replays took over 20 s, so keep the database on the same machine. A NUL byte in the login email still gives 500, and the Azure VM itself was not measured. Phase 3.4 adds these gaps: the startup wiring in `apps/api/src/index.js` is still untested; no real PostgreSQL restart was tried, only ended connections; and the leaderboard was not measured on the Azure VM. Lost WebSocket events are recovered against real PostgreSQL only as far as the Phase 3.4 evals go, and the gap-recovery gap above stands as written.

Database behaviour (locks, uniqueness, transactions) must be tested on real PostgreSQL, not only on in-memory stores. A temporary cluster from `initdb` on another port works, passed as `TEST_DATABASE_URL`, and the owner's `DATABASE_URL` is never used. Tests that create databases run only with `TEST_DATABASE_URL`. Phase 3.3 found this setup works.

New files in `.claude/agents` are not available until the harness reloads them, so check that a new agent has loaded before relying on it. Playwright failed in Phase 3.1 because its browser was missing for the installed version, and setting `BROWSER_EXE` to the installed Chrome fixed it. In Phase 5.1 a Playwright update left its browser uninstalled, and 121 browser tests failed at the start until `BROWSER_EXE` pointed at an older browser that was still there. Check the browser after any Playwright update, before reading the failures as defects. Slow checks that do not depend on each other should run in parallel, but timing-sensitive evals should not run as parallel copies.

Before reporting, check for and stop any background test processes you started, because a subagent's background test run can be left behind. Found in Phase 3.2.

Test cross-match isolation with two matches on one server, and test that a consistent snapshot stays one read. In Phase 3.4 two changes passed every test until the reviewers tried them: replacing one consistent snapshot with separate queries, and sending one match's board to viewers of another match.

Give every test and every wait loop a deadline. A fake Redis matched PSUBSCRIBE in upper case while the library sends lower case, and the endless wait kept the test process running after its tests had timed out. Found in Phase 3.5. In Phase 4.2 the orchestrator's evals had no deadline, so with timeouts broken they hung instead of failing.

Match an automated edit against the file as Prettier has formatted it, and check that the edit was made. In Phase 3.6 an edit did not apply because Prettier had reformatted the text. Run `npm run format:check` again after the last write, including the memory step's write, because nothing checks the last file written. Prettier failed on a trailing blank line at the end of this file in Phase 5.1, so rerun the check after the Phase 5.2 memory step. Found in Phase 5.1.

Operations: a Redis ACL must allow `krikbuzz:probe` as well as `krikbuzz:match:*`. Found in Phase 3.5.

Phase 3.5 closes the `apps/api/src/index.js` wiring gap above, with evals that run two real processes. Still open: a graceful signal shutdown, because Windows cannot send SIGTERM. Not tested in Phase 3.5 or 3.6: a real Redis restart; TLS or a password on a real Redis; Safari, Firefox, real phones, a screen reader; and the Azure VM. If the last ball of a match is lost in a Redis outage, fans on the other instance get it only on their next reconnect.

Run mutation checks only on a copy outside the repository. In Phase 4.2 the worker ran them in the project tree while the verifier was reviewing it, and the verifier saw 3 failures that were not real.

Agents working in parallel each need their own PostgreSQL database and their own Redis server. Redis pub/sub crosses database numbers, and every real server plays the match "demo". The orchestrator noticed this in Phase 4.2 before it caused a failure. Two agents fixing at the same time in one tree also disturb each other's builds, so give one a copy, keep the base, and merge by file. Found by the orchestrator in Phase 5.4.

When a fallback gives the same answer as the primary, each test must also check which path did the work. An eval passed with Redis rate limiting unplugged, because the PostgreSQL fallback gives the same results. The judge found this in Phase 4.1. A second limit does the same: alerts "turned off" sent nothing because of the five-minute limit, and a "damaged data" eval passed on the error page. Make sure only the feature can cause the result, and refuse the error page by name. Found by the orchestrator in Phase 5.4.

Replace test stand-ins with the real server before review. Two workers built the server and the page at the same time, and the page's browser tests kept using stand-in routes after the real server existed. They passed with the server's chat code deleted. The verifier found this as a blocking defect in Phase 4.1.

Give page loading its own long limit, separate from the feature's limits. An eval failed once in three runs from a page-load timeout in Phase 4.4. Require clean repeat runs rather than explaining a failure away.

An eval must count only the requests made by the feature under test, not every request on a shared AI path. A new feature on that path broke an older phase's eval, which counted every AI request. Found in Phase 4.5.

A browser test that checks that something has not happened yet must wait a short, deadlined interval before it asserts. A check made at once can pass before the wrong behaviour has had time to happen. Found in Phase 4.5.

When several phases sit in one working tree, they can be committed separately only with one patch per phase, built and proven in a clone first. `git apply` prints nothing on success, so running it a second time looks like a failure. Give the owner one phase's commands at a time. Found in Phase 4.5.

Wait until the page has heard each emulated system change before making the next one, and check that each change differs from the value the page holds. Two theme changes made with no frame between them reached the page as no change at all, so the test proved nothing. Found by the worker in Phase 5.1. In the same test, a wait for "system turns light" hung once a step was added, because the system already was light. Each wait must follow a change that its step really makes, and it needs a deadline.

Give every checklist item its own eval; a reading of the code is not a check. In Phase 5.1 the judge found three items (spacing, reusable components, consistent icons) with no eval. Also run each new eval against the previous phase's code. An eval that passes there is only a regression guard, and it does not prove this phase's work. The orchestrator then added static evals for the three items. In Phase 5.3 no eval noticed when every animation was removed, and the skeleton, empty, error and retry states were checked on one panel only, so the judge rejected the phase. A checklist item about movement needs a check of `getAnimations()`, and an item about "states" needs every panel that loads something. Found in Phase 5.3.

On a machine with under 4 GB of free memory, run at most three or four browser test groups at once, with the headless shell. This caps the parallel runs mentioned above. In Phase 5.1 running many browser files in parallel crashed pages and gave false failures. A test that fails only under full load is load-sensitive: "a relay does not keep the process alive" failed twice under full load and passed alone four times out of four. Report it as load-sensitive, and rerun it alone before calling it a defect or a fix. Found in Phase 5.1. In Phase 5.2 evals that start real servers failed with "Timed out waiting for: start" at the 10 s limit only while several agents were building, and they were clean when run alone. An api test, "no headers times out, is retried, and the fallback answers", failed once under load and passed three times alone. Found in Phase 5.2. In Phase 5.4, with 1.6 GB free, no browser suites were started beside the reviewers, so check free memory before starting parallel runs.

Assert that a message the fan must see is in view at phone size, not only that it exists in the page. Waiting for an element passes when it is present but far down the page; in Phase 5.2 "session expired" sat up to 3447 px down on a phone while the tests and evals passed. Select only visible elements too, because a `.first()` selector that also matched a hidden element made two older evals wait on the wrong one. Found by the worker and the orchestrator in Phase 5.2.

Ask of each eval "what could I delete and still pass?", and delete that part to check. The eval for complete batting and bowling statistics in Phase 5.2 checked only total, extras and fall of wickets, and it would have passed with both tables removed. Found by the judge in Phase 5.2.

An eval whose check that something is absent has never been seen to find that thing can never fail. Before trusting such a check, run the same pattern on a page where the thing is present. Two evals searched text for "FOUR|SIX|WICKET", but the text said "Four!" and CSS capitalised it, so the "nothing is celebrated" checks could never fail. The verifier found this with mutations in Phase 5.3.

Use exact words in eval selectors, leave `.sr-only` text out of visible-text checks, and read backgrounds through `background-image` as well as `background-color`. A loose `/four/i` matched "1 four", a screen-reader-only label counted as visible, and a gradient hid the colour an eval read. Found by the orchestrator in Phase 5.3.

Run every older phase's eval before reporting a new phase, because new markup can break their selectors. In Phase 5.3 a new "+4" inside `.score` broke an eval that watches `.score` for "animates once", and a bottom-bar rule hid the bar whenever any field had focus, which the older evals also caught. Found in Phase 5.3.

An eval that calls the feature's function itself does not prove that the running server calls it. Each step of a chain (event, sending, showing) needs a check that starts from the step before it. The judge deleted the line in `index.js` that sends wicket alerts, the push listener in the service worker and the real "last updated" time, and all 18 evals still passed. Found by the judge in Phase 5.4, which rejected the phase.

Check a time or date shown on the page against a known value that differs from the present moment, not against a pattern. Found by the judge in Phase 5.4.

When a test holds several requests, check which hold catches which request. A three-choices test passed without its fix because one request was held twice, and a mutation showed it. Found by the orchestrator in Phase 5.4.

When an agent stops at a usage limit, compare its files with a saved base before going on, because a mutation may still be in place and its unfinished runs must be repeated. Found by the orchestrator in Phase 5.4.

Not proven in Phase 5.4: real push services, a real microphone and speech service, Safari, Firefox, iOS and real phones, installing to the Home Screen, and the Azure VM.
