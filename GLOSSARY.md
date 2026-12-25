# Pi Extensions Collection

Extensions that add interaction and workflow features to Pi.

## Language

**Async Run**:
One execution of a **Subagent Task**: a single child process from launch until it settles (completes, fails — including at a limit — or is stopped). Identified by a run id and published to one retention-managed run directory whose lifecycle state and transcript pointer external hosts observe.
_Avoid_: Paseo run, Paseo task, custom host bridge

**Subagent Task**:
One self-contained unit of work delegated by a parent session to an isolated child agent session. The task is durable: it owns its child session and may span several **Async Runs** (the initial launch plus later continuations), each of which reports back via a completion notification.
_Avoid_: Background process, worker thread

**Steer Message**:
An instruction sent by a parent session to a running **Subagent Task** that redirects the subsequent behavior of its current **Async Run** without ending or restarting it.
_Avoid_: Follow-up message, restart instruction

**Continuation Message**:
A message sent by a parent session to a settled **Subagent Task** that starts a new **Async Run** continuing the task's child session. Delivered through the same channel as a **Steer Message**; which one applies is decided by whether the task currently has a running **Async Run**.
_Avoid_: Follow-up message, resume, revive. (The run directory's wire field that links the new run to the continued one is `revivedFrom`, the host ecosystem's name for it.)

**Background Task**:
A detached shell command managed by the `background-terminal` extension within a parent session, observable through RPC status snapshots and controllable via `/background`.
_Avoid_: Daemon job, BySpace terminal

**Background Work**:
Any in-flight **Background Task** or **Subagent Task** registered in the shared process-global registry so `goal` can hold continuations and completion notices can report still-running work.
_Avoid_: Background job

**Isolated Worktree**:
A git worktree created for one **Subagent Task** so that concurrent writers do not share a HEAD, index or working tree. It is temporary: when the task settles, its work is preserved on a branch and the worktree is removed, unless the work could not be preserved or removed, in which case it stays on disk and the result says where.
_Avoid_: Sandbox, clone, worktree isolation

**Completion Notice**:
A durable, session-scoped exit message persisted on disk with atomic claim and receipt files, batched and delivered into a parent session when a **Background Task** or **Subagent Task** settles.
_Avoid_: Exit card, callback notice

**Process Journal**:
An on-disk record of owner PID, child PID, and approximate start times that lets a later Pi startup reap orphaned child process trees safely despite PID reuse.
_Avoid_: PID lockfile, crash ledger

**Subagent Role**:
A Markdown document with YAML frontmatter defining a named **Subagent Task** preset (model, thinking level, tools, budgets, and system prompt) resolved across built-in, global, and trusted-project scopes.
_Avoid_: Agent profile, worker preset

**Session Goal**:
A durable, session-scoped objective tracked by the `goal` extension across turns through a six-state lifecycle (`active`, `paused`, `blocked`, `usage_limited`, `budget_limited`, `complete`) until verified complete, stopped, or cleared.
_Avoid_: Ralph loop, autopilot, goal task

**Goal Continuation**:
An automatic steering turn injected when an active **Session Goal** reaches idle with no in-flight **Background Work**, carrying current budget accounting and completion or blocked audit rules.
_Avoid_: Nudge, reminder turn, auto-prompt

**Scheduled Loop**:
A session-scoped recurring or one-shot prompt scheduled via a 5-field local-time cron expression in the `loop` extension, firing only while the session is idle with no catch-up.
_Avoid_: Cron daemon, background loop

**Self-Paced Wakeup**:
A single dynamic next-turn timer (`60`–`3600` seconds) scheduled by the model via `schedule_wakeup` inside a prompt-only `/loop`, cleared on cancellation, completion, or session restart.
_Avoid_: Sleep timer, polling callback
