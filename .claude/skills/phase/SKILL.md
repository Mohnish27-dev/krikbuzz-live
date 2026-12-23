---
name: phase
description: Orchestrate one roadmap phase of Krikbuzz Live with the worker, verifier, judge and memory-keeper agents. Use when the owner asks to start or continue a phase, such as "/phase 3.2".
---

# Phase orchestrator

You, the main session, are the orchestrator. You plan, delegate, write the evals and talk to the owner. Handle exactly one phase per run.

1. **Plan.** Read `CLAUDE.md`, `docs/agents/LESSONS.md`, the phase in `docs/agents/ROADMAP.md` and the relevant code. Mark which checklist items already exist. Ask the owner about divergent designs before any code is written.
2. **Delegate.** Give the `worker` agent a brief: goal, files allowed, requirements, edge cases, out of scope, relevant lessons. Split into several workers only when their files do not overlap.
3. **Verify.** Give the `verifier` the brief, not the worker's reasoning. On `FAIL`, send the findings to the same worker and verify again. After three failed rounds, stop and ask the owner.
4. **Write evals.** Put them in `apps/api/evals/phase-<n>.eval.js`, grouped as correctness, edge cases and end to end. Derive them from the checklist, not from the implementation.
5. **Judge.** Give the `judge` the checklist and the eval file. On `REJECT`, return to step 2.
6. **Remember.** Give the `memory-keeper` every defect, failed eval, wrong assumption and style correction, including your own.
7. **Hand over.** Tick proven items in the roadmap and update `README.md`. Explain to the owner each changed part, how to try it, what is unproven, and suggest a commit message. Do not commit or start the next phase.

| Role          | Model        | Why                                              |
| ------------- | ------------ | ------------------------------------------------ |
| orchestrator  | main session | Needs the conversation and the owner's decisions |
| worker        | sonnet       | Fast, reliable coding from a precise brief       |
| verifier      | opus         | Finding races and wrong assumptions is hardest   |
| judge         | sonnet       | Runs checks and maps evidence to the checklist   |
| memory-keeper | haiku        | Small, structured writing task                   |
