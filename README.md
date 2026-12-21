# Krikbuzz Live · learning checkpoint 1

Local study build. The API has one route. The scoring function runs in tests only. The web page still shows the starter heading. There is no database connection, login, simulator, live feed, prediction, chat, AI or deployment yet. No test accounts exist.

Use Node 22 LTS (`>=22.13.0`) or Node 24 LTS (see `.nvmrc` and the `engines` field in `package.json`). In the repository root run `npm ci`, `npm test`, then `npm run build`. Run `npm run dev:api` and visit http://localhost:3000/api/health. In another terminal run `npm run dev:web` and open the printed URL. The API reads PORT from the shell, defaulting to 3000. No .env file is required yet. DATABASE_URL in .env.example is reserved for the next step.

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
- **Current status:** Local checkpoint 1 only (`GET /api/health`, `scoreInnings` helper, 7 passing unit/integration tests, and starter React/Vite build). No database, authentication, test logins, live feed, simulator, AI worker, or deployment are configured yet.
