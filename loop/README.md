# loop

Claude Code-aligned session-scoped **Scheduled Loop** and **Self-Paced Wakeup** extension for Pi. Runs recurring or one-shot prompts on a 5-field local-time cron schedule, or lets the model pick dynamic next-turn wakeups (`60`–`3600` seconds), firing only while the session is idle with no catch-up.

See [ADR 0009](../docs/adr/0009-claude-aligned-loop-extension.md) for why `/loop` is separate from `goal`, uses Pi session-branch persistence instead of disk cron files, and keeps bare `/loop` as the session management UI.

## Install

Part of this repo's git package:

```bash
pi install git:github.com/ByteTrue/pi-extensions-collection
```

Restart or reload Pi. Nothing to configure.

## Commands

| Command | Behavior |
| --- | --- |
| `/loop <interval> <prompt>` | Create a recurring **Scheduled Loop** (units: `s`, `m`, `h`, `d`; seconds round up to `1m`, non-clean steps like `7m`/`90m` round to the nearest clean cron interval with a notice). Confirms job ID, schedule, and next fire without running immediately. |
| `/loop <prompt> every <interval>` | Trailing-clause equivalent (e.g., `/loop check PR comments every 2 hours`). |
| `/loop <prompt>` | Start a **Self-Paced Wakeup** loop immediately on the current turn; at the end of each iteration the model calls `schedule_wakeup` (`60`–`3600`s) or stops when nothing remains. |
| `/loop` | Open an interactive list to inspect and stop any scheduled job, pending wakeup, or all of them (shows usage when none are active). |
| `/loop list` | Print all active **Scheduled Loops** and any pending **Self-Paced Wakeup** with IDs, schedules, and countdowns. |
| `/loop stop <id\|all>` | Cancel a single job or wakeup by its 8-character ID, or stop everything with `all`. |

## Tools

All four tools declare `additionalProperties: false` and reject unknown parameters at runtime. None are registered inside child sessions (`PI_SUBAGENT_CHILD=1`). Creating loops or wakeups is rejected in short-lived `print` / `json` (`-p`) modes.

- **`cron_create({ cron, prompt, recurring? })`** — Schedules a standard 5-field local-time vixie-cron expression (`minute hour dom month dow`; supports `*`, single values, steps, ranges, comma lists, `dow` 0/7=Sunday, DOM+DOW OR semantics; rejects `L`/`W`/`?` and name aliases). Returns `{ id, humanSchedule, recurring, nextFireAt, maxAgeMs? | otherOneShots? }`. Max **50** jobs per session.
- **`cron_list({})`** — Returns `{ jobs }` covering all cron jobs and any pending self-paced wakeup, with `nextFireAt` clamped `>= now`.
- **`cron_delete({ id })`** — Cancels a cron job or pending wakeup by ID (returns `{ id, endedLoopWakeup: true }` when deleting a wakeup).
- **`schedule_wakeup({ delaySeconds?, reason?, prompt?, noop?, stop? })`** — Schedules the next self-paced wakeup (clamped to `60`–`3600`s), returning `{ id, scheduledFor, clampedDelaySeconds, wasClamped, noop?, outsideLoop? }`, or cancels it with `stop: true` returning `{ stopped: true, cancelledWakeups }` (without cancelling recurring cron jobs). Sets `outsideLoop: true` when invoked outside a self-paced `/loop`, and ends the self-paced loop automatically if a turn settles without scheduling another wakeup.

## Scheduling, TTL, and lifecycle

- **Idle-only, no catch-up:** A 1-second unreffed timer checks due tasks and fires at most one due item per idle tick only when `ctx.isIdle() && !ctx.hasPendingMessages()` and no blocking UI prompt (`ui_prompt_start`/`ui_prompt_end`) is open. Missed fires while busy collapse into a single fire once idle; overdue tasks also fire on non-aborted `agent_settled`. Status bar updates are deduplicated so idle RPC sessions do not emit redundant `setStatus` events.
- **Prompt-cache alignment & deterministic jitter:**
  - `*/5 * * * *` (`/loop 5m`) schedules every **4m45s** (`285s`) to stay inside a 5-minute prompt cache TTL.
  - Other recurring schedules add deterministic per-job late jitter up to half the interval gap (capped at 30 minutes).
  - One-shot jobs landing on `:00` or `:30` fire deterministically up to 90 seconds early; other minutes fire on the exact minute.
- **30-day TTL:** Recurring jobs (and self-paced loops) expire 30 days after creation, running one final iteration when due before auto-deleting.
- **Persistence & session lifecycle:** `cron_create` jobs are persisted via `pi.appendEntry("loop", { sessionId, jobs })` and restored from `ctx.sessionManager.getBranch()` on `session_start` (`startup`, `resume`, `reload`) and `session_tree` — ignoring entries from other sessions (so both in-process `/fork` and CLI `pi --fork` never inherit or resurrect parent loops), dropping expired recurring jobs and past one-shots, and recomputing future `nextFireAt` with no catch-up. **Self-Paced Wakeups** are not restored across restarts, and `session_shutdown` clears all timers and guards pending dialogs.
- **Coexistence with `goal`:** Scheduled loops are intentionally not registered in `shared/background-work.ts`, so a resident loop never blocks **Goal Continuation**.

## Layout

```text
loop.ts          createLoopExtension(deps?) entry, tools, commands, 1s idle scheduler, and hooks
cron.ts          5-field local-time vixie-cron parser, interval converter, and jitter/cache math
state.ts         Types, limits, TTL constants, status badge formatting, and branch replay
commands.ts      /loop argument parsing, self-paced prompt, and list formatting
test-helpers.ts  Fake Pi ExtensionAPI/ExtensionContext harness with controllable clock & timers
loop.test.ts     End-to-end extension seam tests
```
