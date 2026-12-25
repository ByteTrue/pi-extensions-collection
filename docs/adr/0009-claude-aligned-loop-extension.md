# ADR 0009: Claude Code-aligned `loop` extension

- Status: Accepted
- Date: 2026-12-25

We add a dedicated `loop` extension aligned with Claude Code's `/loop` design — 5-field local-time vixie-cron scheduling (`cron_create`, `cron_list`, `cron_delete`) plus model-chosen dynamic delays (`schedule_wakeup`), idle-only firing with no catch-up, deterministic jitter with 4m45s alignment on `*/5 * * * *`, a 50-task per-session cap, and a 30-day recurring TTL — kept completely separate from `goal` and from `shared/background-work.ts`. See [docs/research/goal-and-loop-benchmark-design.md](../research/goal-and-loop-benchmark-design.md) for the primary-source comparison.

## Considered Options

- **Adding disk-backed `durable: true` files (`.claude/scheduled_tasks.json`):** implies jobs continue running outside an open Pi process, which belongs to an out-of-session automation host rather than a session extension; Pi native session-branch persistence (`pi.appendEntry` + `getBranch()`) gives honest `--resume`/`/reload` restoration without orphan files.
- **Bare `/loop` running a built-in maintenance prompt or `loop.md`:** Pi has no built-in `/tasks` panel, so bare `/loop` serves as the list and stop UI (consistent with `/goal`, `/background`, and `/subagent`) rather than triggering an implicit maintenance prompt.
- **Global `Esc` capture via `onTerminalInput` to cancel self-paced wakeups:** TUI-only and risks colliding with editor/dialog keybindings; explicit `/loop`, `/loop stop`, `cron_delete`, and `schedule_wakeup({ stop: true })` behave identically across TUI and RPC hosts.

## Consequences

- `loop` exposes `cron_create`, `cron_list`, `cron_delete`, `schedule_wakeup`, and `/loop` in TUI and RPC sessions, rejects creation in short-lived `print`/`json` (`-p`) sessions with `.unref()` timers, and registers nothing in child sessions (`PI_SUBAGENT_CHILD=1`).
- Scheduled tasks are never registered in `shared/background-work.ts`, so a resident **Scheduled Loop** does not block **Goal Continuation**.
- Session `resume`, `reload`, and `session_tree` restore non-expired `cron_create` jobs (dropping past one-shots and never catching up), while `fork` does not inherit scheduled jobs and **Self-Paced Wakeups** are never restored across restarts.
