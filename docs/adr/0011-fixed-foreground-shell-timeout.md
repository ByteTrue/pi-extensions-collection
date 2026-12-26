# ADR 0011: Fixed, non-negotiable 120-second foreground shell timeout

- Status: Accepted
- Date: 2026-12-24
- Amends: ADR 0007 (decision 4's bash-timeout disclosure and the assumption that explicit timeouts above the default are honored)

## Context

`bash-timeout` used to inject 120s only when the model omitted Pi's optional `timeout` parameter. Models routinely fill every optional parameter they are offered, and the sessions in `~/.pi/agent/sessions` show three ways that bypassed the limit:

- Guessed large values: 3,554 calls with `timeout: 600`, 2,224 with `900`, 587 with `1200`, 386 with `1800`, 99 with `2400` — a hung command then blocks the turn for 10–40 minutes.
- Millisecond values read as seconds: `glm-5.3-flash` passed `10000` on every call (228 calls) and `120000`/`300000`/`600000` on others; `gpt-5.6-sol` and earlier models did the same (ADR 0007 counted 496 such calls). `10000` seconds is nearly 3 hours; `120000` seconds is 33 hours.
- Explicit `timeout: 0`: removing Pi's timeout parameter left a foreground command with no bound at all.

Prompt-only guidance (ADR 0007) and a 300s clamp still left the model able to choose shorter or longer bounds. The requirement is a single unconditional rule: every foreground `bash`/`powershell` call is killed after 120 seconds, regardless of whether the model passes `timeout` and regardless of its value — no branch, no clamp, no opt-out.

Separately, Pi's built-in shell timeout itself can fail to settle when a detached descendant (setsid/new session) keeps writing to the inherited stdout/stderr pipes: `killProcessTree(child.pid)` kills the original process group, while `waitForChildProcess` re-arms its idle timer on every chunk and only then lets the timeout error throw. That is an upstream Pi issue in `bash.js`/`child-process.js`/`shell.js`, not fixable by this hook; this ADR addresses the timeout value the hook writes into Pi.

## Decision

1. **Write `timeout: 120` unconditionally.** On every `bash` and `powershell` `tool_call`, `bash-timeout` overwrites `event.input.timeout` with `120`. There is no branch on the incoming value: omitted, `0`, negative, non-finite, non-number, `1`, `60`, `120`, `300`, `1800`, `120000`, `600000`, `99_999_999` all become `120`.
2. **No per-call opt-out and no configuration knob.** The timeout is fixed at 120 seconds. Commands expected to outlive 120 seconds belong in `background_run` (no lifetime cap); disabling `bash-timeout` in `pi config` is the only way to remove the bound.
3. **Disclose the fixed rule.** The `before_agent_start` section tells the model every bash/powershell call is killed after 120 seconds and the `timeout` parameter is ignored and cannot raise or remove that limit. When Pi reports `background_run` among the active tools, the section also says to use `background_run` for commands that need longer; when background-terminal is absent, the section names no other extension's tool and stays self-contained.

## Considered Options

- **Default only (omit timeout → 120):** What existed before; models filled the optional parameter and bypassed the default.
- **Prompt-only guidance:** Tried in ADR 0007; local transcripts after it still contain explicit 600–2400 guesses and millisecond values.
- **300s hard cap with 1..300 respected:** Still allowed model-selected shorter or longer bounds; the requested rule is one fixed 120s kill with no negotiation.
- **Keep `timeout: 0` as the opencode opt-out:** Leaves a model-controlled bypass; the requirement is that no argument value escapes the 120s kill.
- **Remove the `timeout` parameter from Pi's schema:** Extensions cannot rewrite a built-in tool's schema without overriding the tool, which this standalone entry deliberately avoids; overwriting `event.input.timeout` in `tool_call` achieves the same effect.

## Consequences

- Every foreground `bash`/`powershell` call now blocks at most 120 seconds; model-supplied `timeout` values have no effect.
- Commands that legitimately need more than 120 foreground seconds must use `background_run` (or disable the `bash-timeout` entry).
- `bash-timeout`'s prompt section names `background_run` only when that tool is active; it remains valid with `background-terminal` disabled.
- ADR 0007's prompt wording for bash-timeout is superseded by this ADR; its other decisions stand.
