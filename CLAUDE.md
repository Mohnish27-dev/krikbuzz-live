# Krikbuzz Live: working rules

Hackathon project. The owner must be able to explain every line that ships.

- **Never run `git commit`, `git push`, or anything that changes history or the index.** The owner does this.
- Work on one roadmap phase at a time. Stop after each phase so the owner can review and commit it.
- When the spec, `ARCHITECTURE.md` and the code disagree, or two designs have different user-visible behaviour, ask the owner. Do not pick silently.
- `docs/GUIDELINES.md` holds the organiser's contract and marking scheme. It wins over every other document.
- `ARCHITECTURE.md` holds the decisions already made. Read it before designing.
- Read `docs/agents/LESSONS.md` before starting work. It lists mistakes not to repeat.

## Code style

- Plain JavaScript ES modules, no TypeScript, raw `pg` with numbered SQL migrations. No new dependency without the owner's approval.
- Small functions, plain names. Comments explain why, not what.
- Never edit an applied migration. Add the next number.
- Publish to clients only after the database commit.

## Checks

- `npm test`: API tests. PostgreSQL tests skip without `DATABASE_URL`.
- `npm run eval`: phase evals in `apps/api/evals`.
- `npm run test:web`: builds the client and runs the browser test.
- `npm run lint` and `npm run format:check`.
- Do not print the contents of `.env`.
