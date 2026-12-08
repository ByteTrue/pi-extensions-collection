# ADR 0001: Run subagents over persistent Pi RPC

- Status: Accepted (budget reset and steering after settlement amended by ADR 0002)
- Date: 2026-12-03

## Context

The subagent runner originally spawned `pi --mode json -p`, wrote the initial prompt, and closed stdin. That one-shot interface can stream results and enforce process-level limits, but it cannot accept a **Steer Message** while a child is running. Adding a second communication mechanism only for steering would also leave two runners with different lifecycle behavior.

Pi 1.5.0 exposes a native JSON-lines RPC mode with correlated command responses, `prompt`, `steer`, and `agent_settled`. Native `steer` queues guidance at a safe point without aborting the active tool. Its acknowledgement does not prove that the model consumed the message.

## Decision

Run every subagent through one long-lived `pi --mode rpc` child process. Keep the extension's existing executable resolution, Bun/self-contained installation support, isolated sessions, ownership leases, progress parsing, timeout/turn limits, and process-tree termination.

Expose single-task steering through `subagent_steer({ id, message })` and `/subagent steer <id> <message>`. The id is the parent-scoped task id, not the child session id. Wrap the caller's text as mid-run orchestrator guidance, then use native RPC `steer`. Serialize messages per child and do not broadcast.

Report three receipts:

- `delivered`: the RPC command was accepted and the corresponding child user `message_end` was observed within 3 seconds. Each wire message carries a per-process steering reference so a late event cannot acknowledge a later steer with identical text.
- `handled`: Pi reported that an input handler consumed the command.
- `queued`: Pi accepted the command, but delivery was not observed within 3 seconds. This is not a model-consumption guarantee.

Do not automatically retry, pause, revive, or restart after a steering failure. A Steer Message does not extend the running run's budgets; each run has its own budget (ADR 0002). Reject new steering after `agent_settled`, during shutdown, and after completion; a message to a settled task is a Continuation Message that starts a new run (ADR 0002). On `agent_settled`, close stdin and keep process close as the final cleanup boundary.

## Alternatives considered

- **Keep one-shot JSON and resume for new guidance:** cannot steer the active run and would change session state instead of guiding it.
- **Maintain one-shot and RPC runners:** preserves the old path but doubles lifecycle, regression, and platform-test coverage; steering and completion semantics could diverge.
- **Use Pi's in-process SDK or private session methods:** avoids a persistent protocol loop but would couple the extension to internals and complicate the existing process isolation and self-contained CLI support.
- **Add a separate control-file or host-specific bridge:** works for a particular consumer but is unnecessary when Pi already provides native RPC and would violate the host-neutral extension boundary.

## Consequences

Mid-run guidance is possible without interrupting tools, and all child launches share one lifecycle. The runner now has to correlate RPC responses, keep stdin open, distinguish command acceptance from user-message delivery, and handle races with settlement and process exit. Tests must cover these states on the real stdio boundary.

This is a deliberate, comparatively difficult-to-reverse protocol migration: reverting to one-shot JSON removes steering, while retaining two protocols indefinitely would recreate the maintenance burden this decision avoids. The extension gives up the simplicity of immediate stdin closure in exchange for a supported control channel and explicit `agent_settled` lifecycle. No durable steering ledger or automatic recovery is introduced in this phase.
