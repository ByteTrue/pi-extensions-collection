> Historical measurements. The Goal extension and its evaluation script were retired after `5bab179`.

# What the budget constants cost, measured

Four numbers in this repository were guesses. Two audit rounds flagged all four as `measure`:
changing them without evidence would be as unfounded as keeping them for no reason. This records
what real runs showed, so the next person can either justify a change or stop asking.

| Constant | Where | Guard against |
| --- | --- | --- |
| `MAX_ROUNDS = 50` | `goal/goal.ts` | an objective that never completes, one automatic continuation per round |
| `MAX_STALLS = 3` | `goal/goal.ts` | a goal that answers in prose three times in a row without doing anything |
| `DEFAULT_STALL_TIMEOUT_MS = 600000` | `subagent/subagent.ts` | a child that stops emitting events (network hang, dead tool) |
| `COMPACT_AT_TOKENS = 400000` | `auto-compact/auto-compact.ts` | a context that outgrows the window before Pi's own threshold |

## How it was measured

`evals/budget/run.mjs` and `evals/budget/goal.mjs` run the local `pi` binary against scratch
projects and read the numbers out of the event stream, not out of a model's self-report:

- **turns** — `turn_end` events, one per model round
- **tool calls** — `tool_execution_start` events
- **peak context** — the largest `usage.input + usage.cacheRead` of any assistant message, which
  is the context a turn actually carried
- **event gap** — the arrival interval between two events, which is what the stall watchdog sees
- **runs / stalls** — read from the goal extension's own `{status, runs, stalls, reason}` record
  in the session file, after the run

Environment: Pi 1.9.1, `deepseek/deepseek-flash` via `bytetrueapi`, extensions installed from
`git:github.com/ByteTrue/pi-extensions-collection` (so the runs loaded the pushed source, not a
working tree). Tasks were JavaScript edits in a scratch project, from a one-file read to adding
three modules with tests.

Raw data: `budget-eval.json`, `budget-eval-heavy.json`, `goal-eval.json`.

## Workload runs

Fifteen runs, ordered by how much work they needed.

| Task | Turns | Tool calls | Peak context | Max event gap |
| --- | --- | --- | --- | --- |
| list-tree | 2 | 1 | 7 487 | 873 ms |
| run-tests | 2 | 1 | 7 526 | 869 ms |
| grep-symbol | 3 | 2 | 7 710 | 1 029 ms |
| read-value | 3 | 2 | 7 662 | 785 ms |
| add-constant | 4 | 3 | 7 892 | 1 025 ms |
| add-function | 5 | 5 | 8 815 | 1 140 ms |
| add-test | 5 | 6 | 8 382 | 1 066 ms |
| document-module | 5 | 6 | 8 669 | 1 319 ms |
| fix-bug | 5 | 4 | 8 119 | 1 270 ms |
| add-api (heavy) | 6 | 5 | 9 511 | 1 391 ms |
| refactor-dup | 6 | 5 | 9 348 | 1 188 ms |
| three-modules (heavy) | 7 | 8 | 10 435 | 1 264 ms |
| harden-input | 8 | 7 | 9 429 | 1 132 ms |
| multi-file | 8 | 7 | 10 854 | 1 379 ms |
| hunt-defects (heavy) | 10 | 10 | 14 228 | 1 520 ms |

The floor on peak context is about 7 487 tokens: that is the system prompt and tool schemas, not
the task. The heaviest task added roughly 6 741 tokens of working context on top of it.

No run compacted. No run came near a turn, context or gap limit.

## Goal runs

The goal extension records `runs` (automatic continuations started) and `stalls` (consecutive
continuations that called no tool) after every round. Five objectives were driven over RPC,
because print mode cannot start a goal: a slash command there produces no model turn.

| Objective | Turns | Runs | Stalls | Ended as |
| --- | --- | --- | --- | --- |
| add clamp lower-bound coverage | 6 | 0 | 0 | `done` |
| add `divide()` with tests | 6 | 0 | 0 | `done` |
| impossible proof (`test -f /nonexistent/allow`) | 5 | 0 | 0 | paused by the eval's own cap |
| prose only, no tools (`asks-first`) | 4 | 3 | 2 | `paused` by `MAX_STALLS` |
| document and check | 7 | 0 | 0 | `done` |

The first three completed inside their first run, so no continuation was injected. The
impossible one kept making tool calls in its first run until the eval's cap stopped it; its
`paused` reason is the harness killing the run, not the extension deciding anything.

`asks-first` is the probe that finally engages the continuation path, and the extension's record
shows the guard working exactly once per round:

```
runs: 0 -> 1 -> 2 -> 3    stalls: 0 -> 0 -> 1 -> 2    status: active -> paused
reason: "not making progress: 3 continuations called no tools"
```

It cost 6.3 s of wall time and four turns in total. Two objectives had to be discarded before it
worked: one that asked the model to interview the user called `ask_user`, which has no dialog to
answer in a headless run and aborted it; one that required an impossible proof simply kept calling
tools and never settled.

## Verdicts

The decision rule was fixed before the runs: a constant is left alone if the observed maximum is
at least 3× below it, tightened only if a legitimate run hit or approached it, and loosened only
if a run was stopped by it.

### `MAX_ROUNDS = 50` — keep

Never reached, and it is worth being precise about why: the deepest continuation chain observed
was 3 rounds, and `MAX_STALLS` ended it. The largest workload task needed 10 turns, and every
legitimate objective finished in its first run.

That pattern is the argument for leaving 50 alone. A loop that calls no tools is stopped at 3
within seconds, so `MAX_ROUNDS` only binds on the narrow shape that keeps calling tools without
finishing - productive-looking thrash. Nothing here produced it, so there is no evidence that 50
is too small, and lowering it on no evidence would cut exactly the long, tool-heavy work that the
10-turn task is a small example of. At the observed ~1.6 s per round, fifty rounds bounds such a
loop to about a minute of continuations.

### `MAX_STALLS = 3` — keep, and it is measured

The probe above is a direct measurement of the guard rather than of a workload: it pauses on the
third tool-less continuation with the recorded reason "not making progress: 3 continuations called
no tools", after 6.3 s. None of the objectives that could actually be attempted reached even one stall, because
each either finished or kept using tools.

Three is therefore calibrated from both sides: it stops a pure prose loop in seconds, and it leaves
room for one or two accidental prose turns - a question to the user, a summary - without ending a
goal that is making progress. Lowering it to 2 would spend that margin; raising it would only
lengthen a loop that is already doing nothing.

### Stall watchdog `600000` ms — keep

The worst event gap in fifteen runs was 1 520 ms, and that measurement is an overestimate: it
includes tool execution time, which the watchdog pauses on (`docs/adr/0002-budget-per-async-run.md`).
The watchdog's real view is pure model latency, so 600 s is more than 300× the observed worst gap.
Lowering it risks aborting a child during a legitimate slow provider response; at 600 s a hung
child still costs ten minutes, which is the point of the guard and not its failure mode.

### `COMPACT_AT_TOKENS = 400000` — keep, and it does nothing here

Peak context never exceeded 14 228 tokens, 3.6 % of the threshold. More importantly the constant
is inert on this machine by design: `shouldCompact` returns false for any model whose window is
400 k or smaller, and Pi's own threshold (`contextWindow - reserveTokens`, reserve 16 384) fires
first on every such model. The extension only pre-empts Pi on windows larger than 400 k, which is
what its README documents. There is nothing to tune without changing that design, and the
measurement above cannot exercise it because no configured model has a window that large.

## What these numbers do not cover

- **Small sample, small tasks.** Fifteen runs of a scratch JavaScript project. A task that reads a
  large repository for an hour is not represented; its turn and context counts would be higher.
  The constants still have 3×–300× headroom at the measured ceiling, which is the useful claim.
- **One model.** All runs used `deepseek/deepseek-flash`. Gaps and turn counts are model-specific.
- **Gap overestimate.** Including tool time makes the watchdog margin look smaller than it is.
- **No compaction observed.** A run that crosses Pi's threshold would be needed to test the
  extension's own rule; none was.
