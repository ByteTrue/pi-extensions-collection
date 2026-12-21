# ADR 0002: Budgets belong to each Async Run; limits land as resumable failures

- Status: Accepted
- Date: 2026-12-08
- Amends: ADR 0001 (budget reset rule and steering after settlement)

## Context

The subagent runner applied two defaults to every child: a 40-minute wall-clock timeout and a 100-turn cap. In practice they were the only limits ever hit, and they hit productive children mid-task (for example an implementer that had edited four files but not yet committed). At the limit the run was published with `state: "stopped"` and the parent was told to continue through a separate `resume` parameter keyed by the child session id.

Three hosts read that output, and the old behavior conflicted with each of them. pi-subagents defines `stopped` as non-resumable and `failed`, `paused` and `complete` as resumable. PASEO treats every state other than `complete | failed | stopped` as still running and keeps polling, so a `paused` state never settles. byspace folds `paused` and `stopped` into the same bucket. Claude Code, whose model we are aligning with, applies no default turn or wall-clock limit, guards only against stalled streams, and marks a run that hits an explicit limit as partial and resumable through the same channel used to message a running agent.

## Decision

1. **No default limits.** `maxTurns` and `timeoutMs` apply only when a caller passes them or a role's frontmatter declares them. The roles shipped in this repository declare neither.
2. **A progress-stall watchdog is the only default guard.** A run that emits no child event for 10 minutes ends as stalled. Streaming deltas and tool-execution events count as progress; the timer pauses while a tool executes, because a tool that has its own timeout bounds the hold. Not every tool does: the subagent has no default wall-clock budget, and bash-timeout is opt-in, so a tool without a timeout can hold a run while the watchdog is paused. `stallTimeoutMs` overrides the threshold and `0` disables the watchdog.
3. **Hitting a limit is a resumable failure, not a stop.** Reaching `maxTurns`, `timeoutMs`, or the stall threshold ends the Async Run with `status.json` `state: "failed"`, additive fields `partial: true`, `limitReason: "max_turns" | "timeout" | "stall"`, and `timedOut` / `turnBudgetExceeded` / `stalled` respectively, and a completion notice headed `Background task failed`. Partial output is returned to the parent. No wrap-up turn is injected and nothing is retried automatically. `stopped` is reserved for user-cancelled runs.
4. **The budget belongs to the Async Run.** Every Async Run starts with a fresh budget (role defaults plus per-call overrides). A Steer Message never extends the budget of the run it is delivered to.
5. **Continuation replaces resume.** `subagent_steer({ id, message })` sent to a settled Subagent Task is a Continuation Message: it starts a new Async Run (new run id, new run directory, `revivedFrom` pointing at the previous run) that continues the task's child session, and its tool result carries the same `details` shape as a launch. The `resume` tool parameter is removed: a model-supplied `resume` is rejected with a pointer to `subagent_steer`.
6. **Orphaned runs are finalized at the next start.** At extension load, a run directory whose `state` is `running` and whose owner process is gone is rewritten to `state: "failed"` with `partial: true` and `limitReason: "interrupted"`, keeping its session file so the task can be continued. `pid` is recorded in `status.json`. Each run directory also keeps a private `continuation.json` (task id, parent session ID and file, role, child session, budgets). A Continuation Message can recover the run only from the recorded parent session file when Pi exposes one; hosts without a session file use the parent session ID. This prevents a different file with a reused session ID from viewing, stopping, steering, or continuing the task. Interrupted runs written before the parent session file was recorded cannot be recovered by a host that exposes one.
7. **The host contract is pinned by tests.** Contract tests fix the `status.json` state set, the launch-shaped `details`, the notice header and pointer lines, the limit flags, and the new-directory-plus-`revivedFrom` shape; the subagent extension is added to the byspace cross-repo test run.

## Alternatives considered

- **Raise the defaults instead of removing them:** moves the wall; the failure mode (productive child cut off) is unchanged.
- **OpenCode-style wrap-up turn with tools disabled:** Pi's RPC mode has no command to disable tools at runtime, so it would require an extension inside every child; Claude Code's stop-and-mark-partial model was chosen instead.
- **Publish `paused` (pi-subagents' own vocabulary):** PASEO would poll the run forever; `failed` is resumable in pi-subagents' semantics and terminal for PASEO.
- **Keep `resume` next to steering:** two channels keyed on different ids (child session id vs run id); both pi-subagents and byspace key on the run id.
- **Child-side finalizer so a run settles the moment its parent dies:** needs an extension inside every child; the next-start finalizer covers the live-host case and this is deferred.

## Consequences

Without opt-in limits a runaway child is bounded only by the stall watchdog; cost control moves to the caller and to role frontmatter. Hosts see limit hits as failures that need attention (PASEO) or as failed runs (byspace), and may continue them. A parent killed mid-run leaves PASEO polling until the next Pi start finalizes the run; persisted `running` rows that survive a PASEO daemon restart are not repaired by this repository and need a PASEO-side change. As of `v0.21.5`, PASEO's `pi-subagents` adapter still routes only `subagent` (matching `action: "resume"`) and `bg_wait`, and maps a grouped `Background tasks completed (N):` notice header to `completed` for every entry in the batch; `subagent_steer` continuations and per-entry batch failure states require PASEO-side adapter updates.

ADR 0001 keeps its RPC and steering-receipt decisions; its budget-reset and post-settlement steering sentences now defer to this ADR.

*Amended by [ADR 0007](./0007-role-only-subagent-budgets-and-tools.md) (2026-12-20):* per-call tool parameters (`maxTurns`, `timeoutMs`, `stallTimeoutMs`) and continuation persistence of per-call budgets are removed. Budgets are now opt-in strictly via **Subagent Role** Markdown frontmatter, and a **Continuation Message** resolves budgets and tools from the role's current frontmatter.
