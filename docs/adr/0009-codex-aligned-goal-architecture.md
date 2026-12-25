# ADR 0009: Codex-aligned Session Goal architecture

- Status: Accepted
- Date: 2026-12-25

We align the `goal` extension with OpenAI Codex's `/goal` architecture — a session-scoped six-state lifecycle (`active`, `paused`, `blocked`, `usage_limited`, `budget_limited`, `complete`), three model-callable tools (`goal_get`, `goal_create`, `goal_update`), prompt-enforced completion and blocked audits, and token/time budget accounting — rather than Claude Code's separate-judge Stop hook or an outer fresh-context loop, and we keep time-driven `/loop` scheduling out of `goal` as a separate concern. See [docs/research/goal-and-loop-benchmark-design.md](../research/goal-and-loop-benchmark-design.md) for the primary-source benchmark comparison.

## Considered Options

- **Claude Code `/goal` (zero-tool Stop hook + separate small judge model):** keeps tool definitions out of the worker context and adds an external reviewer, but Pi users bring arbitrary providers and models with no guaranteed universal small judge model, and a tool-less judge reading only transcript text cannot inspect unprinted repository state.
- **Fresh-context Ralph loop (reset context each iteration + disk state files):** resists long-context degradation for unattended batch scripts, but breaks interactive Pi session continuity and coordination with in-flight **Background Work** (`shared/background-work.ts`).
- **Combining `/loop` scheduling into `goal`:** modern harnesses separate completion-driven **Session Goal** continuation from time-driven `/loop` scheduling because their trigger, cancellation, and persistence models diverge; keeping `goal` single-purpose avoids conflating both.

## Consequences

- `goal` exposes `goal_get`, `goal_create`, and `goal_update` alongside `/goal [<objective>|edit|pause|resume|clear]` and relies on structured evidence-based self-audit plus deterministic runtime guards (3-turn execution failure, 3-turn empty continuation, token budget, and `Background Work` deferral) rather than an external judge call.
- `goal` is completely disabled in child sessions (`PI_SUBAGENT_CHILD=1`) and coordinates with `background-terminal` and `subagent` by querying `shared/background-work.ts` to hold continuation until their **Completion Notices** wake the session, without rolling up child subagent tokens.
- Any future time-driven `/loop` feature belongs in its own extension modeled after Claude Code's `/loop`.
