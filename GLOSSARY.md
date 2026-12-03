# Pi Extensions Collection

Extensions that add interaction and workflow features to Pi.

## Language

**Tool group**:
A contiguous sequence of tool calls presented as one unit. User messages, assistant text, and thinking entries separate tool groups.
_Avoid_: Activity group

**Group summary**:
Counts of calls in a **Tool group**, broken down by tool name and outcome.
_Avoid_: Total call count

**Async Run**:
A background **Subagent Task** execution whose lifecycle state and transcript pointer are published to a retention-managed run directory for external hosts to observe.
_Avoid_: Paseo run, Paseo task, custom host bridge

**Subagent Task**:
An isolated child agent session delegated by a parent session to complete one self-contained unit of work and report back via a completion notification.
_Avoid_: Background process, worker thread

**Steer Message**:
An instruction sent by a parent session to a running **Subagent Task** that redirects its subsequent behavior without ending or restarting the task.
_Avoid_: Follow-up message, restart instruction

**Background Task**:
A detached shell command managed by the `background-terminal` extension within a parent session, observable through RPC status snapshots and controllable via `/background`.
_Avoid_: Daemon job, BySpace terminal

**Background Work**:
Any in-flight **Background Task** or **Subagent Task** registered in the shared process-global registry so `goal` can hold continuations and completion notices can report still-running work.
_Avoid_: Background job
