# ADR 0005: Subagents write in an isolated worktree, following tintinweb/pi-subagents

- Status: Accepted (startup recovery amended by ADR 0012)
- Date: 2026-12-10

## Context

On 2026-12-10 three parallel implementer subagents trampled each other in one checkout: the orchestrator passed a `worktree` parameter the tool did not have, the tool accepted it silently, and every child created branches in the same working tree. Claude Code exposes `isolation: "worktree"` on its Agent tool and enforces it in the harness. Pi has neither subagents nor worktrees, and this repository's subagent extension can only set a child `cwd`.

Two Pi packages already run agents in an isolated worktree. `@tintinweb/pi-subagents` puts `isolation` on the Agent tool in about 200 lines; `pi-subagents` by nicobailon offers it only inside scripted workflows, in about 2,900 lines of managed worktrees, patch capture and handoff manifests.

Reference implementation, read on 2026-12-10 from the default branch `master`: `src/worktree.ts` (create, cleanup, prune), `src/agent-manager.ts` (spawn, and prune on dispose), and the README section "Worktree Isolation".

## Decision

1. **`isolation?: "off" | "worktree"` on `subagent`.** Omitted means no isolation. `"off"` exists because models fill every optional parameter they are offered (tintinweb issues #231 and #184).
2. **A detached worktree at the parent session's HEAD, in the OS temp directory** (`pi-agent-<task-id>-<uuid8>`). The child starts at the same relative path inside it, so a package-scoped `cwd` stays scoped. Git runs as an async child process, so parallel launches do not block on each other.
3. **Isolation is a strict guarantee, not a hint.** Not a git repository, no commits, or a failed `git worktree add` fails the tool call. A child never runs unisolated.
4. **The child's prompt names the worktree as an isolated copy** and says to work only there, even when other instructions name the main checkout.
5. **The task's work is preserved on a branch, then the worktree is removed.** No changes leaves nothing behind. Uncommitted changes get a `--no-verify` preservation commit, a branch `pi-agent-<task-id>` is created at the worktree's HEAD, and the result names the branch with the `git merge` command. A branch name that is already taken gets a suffix; an existing branch is never moved. If the work cannot be preserved, or git refuses to remove the worktree, the worktree is kept and the result names its path and the reason. Startup recovery removes an empty leftover or an unchanged non-empty leftover after Git has unregistered it, its directory identity still matches the removal journal, and it is older than `cleanupPeriodDays`; non-empty residue also requires either an unchanged recorded content fingerprint or remaining entries that are an unchanged subset of the recorded pre-removal manifest, while added or changed contents and non-empty legacy records stay for inspection (ADR 0012, ADR 0013). At session shutdown, worktree entries whose directory is gone are pruned. Retained directories are announced by a native Pi UI notification (ADR 0012).
6. **A Continuation Message never gets a worktree.** A task whose worktree held changes is refused; its work is on its branch. A task whose worktree was clean continues in the parent checkout.
7. **Out of scope:** enforcement (a child with shell access can leave its worktree), linking `node_modules`, requiring a clean source checkout, role frontmatter and project-level switches.

## Alternatives considered

- **Claude Code's lifecycle under `<repo>/.pi/worktrees/`:** keep a worktree that holds work, remove a clean one, branch `subagent/<task-id>`. An earlier round of this decision chose it; the owner replaced it with tintinweb's design, where the branch is the only artifact and nothing is left to clean up.
- **nicobailon's managed worktrees:** patch capture, handoff manifests, setup hooks and Worktrunk are far more machinery than a per-call option needs.
- **A bare `worktree: true` flag:** a hallucinated `worktree: true` started the incident. The schema now rejects unknown parameters, and `isolation` carries Claude Code's name.

## Consequences

A child cannot see uncommitted changes in the main checkout, so `isolation: "worktree"` must not be used to review a working-tree or staged diff. The preservation commit bypasses local pre-commit hooks; it is local-only and never pushed. Worktrees live in the OS temp directory and disappear on reboot; only the branch survives. A kept worktree stays in the temp directory until safe recovery or manual inspection. Unknown tool parameters are now rejected, so any caller passing a parameter this tool never had must drop it.
