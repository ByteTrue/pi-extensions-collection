# goal

Codex-aligned **Session Goal** extension for Pi. Persists one durable objective per session across turns through a six-state lifecycle (`active`, `paused`, `blocked`, `usage_limited`, `budget_limited`, `complete`), injecting **Goal Continuation** turns automatically at Pi's settle boundary until the agent verifies completion, hits a guard/budget limit, or the user pauses or clears it.

See [ADR 0008](../docs/adr/0008-codex-aligned-goal-architecture.md) for why this extension aligns with OpenAI Codex's `/goal` architecture and keeps time-driven scheduling separate.

## Install

Part of this repo's git package:

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Restart or reload Pi. Nothing to configure.

## Commands

| Command | Behavior |
| --- | --- |
| `/goal <objective>` | Start a new `active` **Session Goal** (max 4,000 Unicode characters). Prompts to confirm before replacing an unfinished goal when UI is available; replaces directly in non-interactive (`-p`) mode. Starts a turn immediately when idle, or steers an in-flight turn. |
| `/goal --budget <n> <objective>` | Same as `/goal <objective>`, with a positive token budget (supports `--budget 500k`, `--budget=2m`, or a plain integer). |
| `/goal` | Show current status, objective, elapsed time, non-cached tokens used, optional token budget, and next-step command hints (or usage when no goal is set). |
| `/goal edit [new objective]` | Update the objective in place while preserving `goalId`, budget, and accounting. Opens the multiline editor when omitted in UI mode, or accepts inline text for RPC / `-p`. Reopens a `complete` goal to `active`; steers immediately if active and streaming. |
| `/goal pause` | Pause a non-terminal goal (`active` / `blocked` / `usage_limited` -> `paused`). |
| `/goal resume` | Resume a `paused`, `blocked`, or `usage_limited` goal to `active`, resetting consecutive failure/empty counters and starting a continuation immediately when idle. Stays `budget_limited` if the token budget is already exhausted. |
| `/goal clear` | Clear the current **Session Goal** and remove its status badge. |

## Tools

All three tools declare `additionalProperties: false` and reject unknown parameters at runtime. None are registered inside child sessions (`PI_SUBAGENT_CHILD=1`), where `/goal` and all goal hooks are completely disabled.

- **`goal_get({})`** — Returns `{ goal, remainingTokens, completionBudgetReport: null }`.
- **`goal_create({ objective, token_budget? })`** — Creates an `active` goal only when explicitly requested by the user and no unfinished goal exists (succeeds when no goal exists or the existing goal is `complete`).
- **`goal_update({ status })`** — Transitions the goal to `"complete"`, `"blocked"`, or `"paused"`:
  - Rejects system-owned statuses (`"active"`, `"usage_limited"`, `"budget_limited"`).
  - Preserves `budget_limited` over `"paused"` and `"blocked"`; only `"complete"` may override `budget_limited`.
  - Flushes current-turn elapsed time and returns a `completionBudgetReport` when marking `"complete"` with a token budget or recorded elapsed time.

## Lifecycle, accounting, and guards

- **Anti-compaction context:** While a goal is `active`, `before_agent_start` injects a `<goal_objective>` system prompt section wrapping the objective in `<untrusted_objective>` alongside current budget counters, and every automatic **Goal Continuation** turn also carries the current `<untrusted_objective>` and counters so mid-run `goal_create` / `/goal edit` changes and `auto-compact` always preserve the authoritative objective.
- **Token & time accounting:** Every `turn_end` belonging to the active goal adds non-cached tokens (`input + cacheWrite + output` under Pi's normalized `Usage`, excluding `cacheRead`) and elapsed wall-clock seconds to the current session's goal (child subagent tokens are not rolled up). Reaching `tokenBudget` transitions `active` -> `budget_limited` and injects a hidden wrap-up steering message if the turn has pending tool calls.
- **Background Work deferral:** At `agent_before_settle`, if `shared/background-work.ts` reports running **Background Tasks** or **Subagent Tasks**, continuation is held (status shows `waiting N bg`) until a **Completion Notice** wakes the session.
- **Interrupts and errors:** Aborting a turn or run (`Ctrl+C` / Escape) transitions `active` -> `paused`. Provider errors are deferred until `agent_before_settle` so Pi's built-in auto-retry and overflow auto-compaction can recover transient failures; unrecovered rate-limit / quota / 429 errors transition `active` -> `usage_limited` and other unrecovered errors transition `active` -> `blocked` (never overwriting terminal `budget_limited`).
- **3-turn guards:** 3 consecutive turns with tool failure(s) and no tool success transition `active` -> `blocked` (any tool success or `/goal resume` resets the streak). 3 consecutive empty automatic **Goal Continuation** turns (no text, thinking, or tool call) transition `active` -> `blocked`.
- **Regular user turns:** Sending a normal message while a goal is `paused`, `blocked`, or `usage_limited` runs normally without auto-resuming the goal.
- **Session persistence:** State is persisted via `pi.appendEntry("goal", { goal })` and reconstructed from `ctx.sessionManager.getBranch()` on `session_start` (`startup`, `new`, `resume`, `reload`, `fork`) and `session_tree`. Restoring or forking an `active` goal updates status without auto-starting a turn. `session_shutdown` clears all runtime references cleanly and suppresses in-flight dialog completions.
- **Non-interactive `-p` / `--mode json`:** When `/goal <objective>` or `/goal resume` triggers a turn while idle in `print` or `json` mode, the command awaits `ctx.waitForIdle()` so the full goal run completes before the process exits.

## Layout

```text
goal.ts          createGoalExtension(deps?) entry, tools, commands, and lifecycle hooks
state.ts         SessionGoal types, validation, transitions, accounting, and branch replay
prompts.ts       XML escaping and Codex-aligned steering/section prompt templates
commands.ts      /goal argument parsing and status summary formatting
test-helpers.ts  Fake Pi ExtensionAPI/ExtensionContext harness with shutdown invalidation
goal.test.ts     End-to-end extension seam tests
```
