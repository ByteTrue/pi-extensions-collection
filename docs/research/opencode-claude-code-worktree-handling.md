# OpenCode and Claude Code: worktrees for subagents, residual worktrees, and cleanup failures

- Status: research note (facts only, no decision)
- Date: 2026-12-27
- Scope: how OpenCode and Claude Code create, remove, and recover git worktrees used for subagent/task isolation — including residual worktrees, partial or failed cleanup, startup/orphan recovery, and safety rules around uncommitted work and branches.
- Method: primary sources only.
  - **OpenCode**: the current official repository is **`anomalyco/opencode`** (`sst/opencode` resolves to it; default branch **`dev`**). Source read at commit **`aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a`** (2026-12-27), latest release **v2.6.7** (2026-12-22). The last V1 release, tag **`v1.19.6`** (2026-11-17), was read for contrast. Official docs were read as Markdown from `opencode.ai/docs/<page>.md` and from the docs source at the same commit (`services/site/src/docs/content/`). No temporary files were written.
  - **Claude Code** (closed source): official docs as Markdown from `code.claude.com/docs/en/<page>.md` (accessed 2026-12-27), and the `anthropics/claude-code` `CHANGELOG.md` (head **2.1.358**, 470 version blocks, fetched 2026-12-27). GitHub issues in `anthropics/claude-code` are cited only under "Reported" and are not treated as evidence of intended behaviour.

Labels: **DOCUMENTED** = official docs or source code; **REPORTED** = first-party issue tracker report, not confirmed by a maintainer in the data read; **UNKNOWN** / **NOT FOUND** = not established by the sources read.

## Answer in brief

- **DOCUMENTED — OpenCode has no subagent/task worktree isolation.** The `subagent` tool creates a child session with `parentID: context.sessionID` and no worktree option (`packages/core/src/tool/plugin/subagent.ts` at `aa53a6c`); `Session.create` gives a child its parent's `location`, so it runs in the same checkout/worktree as the parent (`packages/core/src/session.ts`). The V1 `task` tool was the same (`packages/opencode/src/tool/task.ts` at `v1.19.6`). Neither `opencode.ai/docs/agents.md` nor the Subagent section of `opencode.ai/docs/tools.md` mentions worktree isolation. There is therefore no per-subagent worktree cleanup, lock, sweep, or orphan recovery in OpenCode to fail.
- **DOCUMENTED — In OpenCode, worktrees are explicit project-level resources**, created by `worktree_create` / `POST /api/worktree` / the UI / `opencode run -w`, recorded in the `worktree` table, and never removed automatically when a session or subagent ends. Removal is an explicit `worktree_remove` / `DELETE /api/worktree` call that requires edit permission; a dirty worktree is refused unless `force: true` (`packages/core/src/worktree.ts`, `packages/core/src/tool/plugin/opencode.ts` at `aa53a6c`).
- **DOCUMENTED — OpenCode v2 stops on a failed `git worktree remove`.** `git worktree remove [--force] <dir>` is invoked once; a non-zero exit becomes a `WorktreeError`, the DB row is kept, and the tool returns a generic refusal to the model (`packages/core/src/git.ts`, `packages/core/src/worktree.ts`, `packages/core/src/tool/plugin/opencode.ts`). There is no re-list/partial-removal fallback in v2. Inventory reconciliation exists as `refresh` (prunes rows whose directory is gone, discovers git worktrees, ignores discovery failures with a log warning), triggered explicitly by `worktree_list`, `POST /api/worktree/refresh`, or opening worktree pickers — not by a startup or periodic sweep. The V1 release (`v1.19.6`) did handle partial removal and Windows cleanup harder (re-list after failed remove, `fs.rm` retries — 50 on Windows, `fsmonitor` stop), still as an explicit workspace resource, not for subagents.
- **DOCUMENTED — Claude Code does isolate subagents in worktrees** when `isolation: worktree` is set in a subagent definition or passed on an Agent-tool call (including forks). On subagent finish, Claude Code checks the worktree with git: clean status and no new commits can be removed right away; changed files, untracked files, or new commits keep it for a periodic sweep keyed to `cleanupPeriodDays` (default 30 days) that leaves work, dirty/uninspectable submodules, certain git-config errors, and user-created worktrees in place. A `WorktreeCreate`-hook-created subagent worktree is always kept.
- **DOCUMENTED — Claude Code's cleanup is conservative and has explicit failed/partial recovery.** If `git worktree remove` fails, Claude Code does not fall back to `rm -rf` (CHANGELOG 2.1.143). If worktree state can't be verified, interactive exit prompts instead of auto-removing. A non-interactive `-p` run never cleans up its worktrees and leaves its creation lock until a later session's stale-lock sweep releases it. On resume, Claude Code re-verifies the worktree's git identity, clears the binding and resumes outside a deleted or "partly removed" worktree, keeps/refuses the binding with named messages when it cannot verify or re-enter, and leaves a refused worktree directory in place. Windows removal deletes only a link (NTFS junction or directory symlink), not its target.
- **DOCUMENTED — Claude Code locks worktrees while agents/sessions run.** `git worktree lock` is taken on an agent's worktree during its first run and on a backgrounded session's worktree while it runs; the periodic sweep releases locks Claude Code set for exited processes (never user-set locks) and cleans up leaked `.git/worktrees/` registrations from killed agents (CHANGELOG 2.1.187, 2.1.210).

## 1. Claude Code

### 1.1 Creating a subagent worktree

- **DOCUMENTED** — `isolation: worktree` in a subagent definition: "Set to `worktree` to run the subagent in a temporary git worktree, giving it an isolated copy of the repository. By default, the copy branches from your default branch rather than the parent session's `HEAD`. Claude Code can remove the worktree if the subagent makes no changes" (`https://code.claude.com/docs/en/sub-agents.md#supported-frontmatter-fields`, accessed 2026-12-27).
- **DOCUMENTED** — Also a per-call parameter: the Agent tool can pass `isolation: "worktree"` for a fork ("A fork can't spawn further forks", `sub-agents.md#fork-the-current-conversation`), and passing `isolation` on a call prevents a named subagent from becoming a teammate in the main working directory (`sub-agents.md#subagent-names`). Background sessions can give a subagent its own worktree "in its frontmatter or pass `isolation: "worktree"` when spawning it" (`https://code.claude.com/docs/en/agent-view.md#how-file-edits-are-isolated`).
- **DOCUMENTED** — Default creation is git-based: under `.claude/worktrees/<name>/` at the repository root on branch `worktree-<name>` for `--worktree`; subagent worktrees "use the same base branch as `--worktree`" (`worktree.baseRef`: `"fresh"` default from the remote default branch, or `"head"` from local `HEAD`), and `.worktreeinclude` copies gitignored files into "every worktree Claude Code creates with git: `--worktree` worktrees, subagent worktrees, and parallel sessions in the desktop app" (`https://code.claude.com/docs/en/worktrees.md`).
- **DOCUMENTED** — A `WorktreeCreate` hook replaces default git creation entirely for `--worktree`, `EnterWorktree`, `isolation: "worktree"` subagents, workflows, background sessions, and `remote-control --spawn worktree`; it must print/return the created directory path, and any non-zero exit fails creation (`https://code.claude.com/docs/en/hooks.md#worktreecreate`).
- **DOCUMENTED** — Instruction files for a worktree-isolated subagent come from the main conversation, not its worktree; in the default `.claude/worktrees/` location the subagent also does not load the worktree root's `CLAUDE.md` or `.claude/rules/` on file reads (`worktrees.md#isolate-subagents-with-worktrees`).
- **DOCUMENTED** — Isolation enforcement stays on inside the subagent's worktree: `Edit`/`Write`/`NotebookEdit` targeting the main checkout, Bash/PowerShell/Monitor commands whose cwd resolves to the main checkout or can't be verified, and Bash/Monitor commands that redirect git into the main checkout are blocked, and "You can't turn this check off". The same checks apply to every subagent of an isolated session, and a worktree-isolated subagent carries the same checks; a command whose cwd resolves to the main checkout "for example because the worktree directory was removed while the subagent was running, fails with an error" (`worktrees.md#how-claude-code-enforces-isolation`, `sub-agents.md`).

### 1.2 What happens when the subagent finishes

**DOCUMENTED** (`https://code.claude.com/docs/en/worktrees.md#isolate-subagents-with-worktrees`, accessed 2026-12-27):

- "If your `WorktreeCreate` hook created the subagent's worktree, see `WorktreeRemove`. Otherwise, Claude Code checks the worktree with git when the subagent finishes:
  - **Changed files, untracked files, or new commits**: the worktree stays until it qualifies for the periodic sweep.
  - **A clean `git status` and no new commits**: Claude Code can remove the worktree right away."
- For hook-created worktrees: "When a subagent or a workflow agent finishes, Claude Code keeps the worktree your `WorktreeCreate` hook made for it and doesn't run your `WorktreeRemove` hook. Remove those worktrees yourself when the work is done." (`https://code.claude.com/docs/en/hooks.md#worktreeremove`).

**UNKNOWN** — the docs do not state whether the branch of a *git-created* subagent worktree is deleted when it is removed at subagent finish or by the sweep. Branch deletion is documented for interactive `--worktree` exit ("Removing deletes the worktree directory and its branch", `worktrees.md#clean-up-worktrees`), and Claude Code "never deletes a branch belonging to a hook-created worktree" (`hooks.md#worktreeremove`).

### 1.3 Periodic sweep, locks, and orphan/startup recovery

**DOCUMENTED** — Sweep (`worktrees.md#clean-up-subagent-and-background-session-worktrees`, `https://code.claude.com/docs/en/claude-directory.md#cleaned-up-automatically`, `https://code.claude.com/docs/en/settings-reference.md#cleanupperioddays`):

- "Claude Code runs a periodic sweep that removes worktrees that Claude created for subagents and background sessions once they are older than your `cleanupPeriodDays` setting". `cleanupPeriodDays` defaults to 30, minimum 1, and `0` fails validation; "Claude Code runs the deletion as a background sweep after a session starts, as long as it can safely determine the retention period", and "the same age cutoff applies to automatic removal of orphaned worktrees" (`settings-reference`, `claude-directory`).
- The sweep leaves a worktree in place when:
  - it "still holds work: changed or untracked files, or unpushed commits. Your gitignored files don't count, so copy out any you need";
  - a checked-out submodule has changed/untracked files or "Claude Code can't inspect the worktree's submodules" (requires v2.1.274 or later);
  - "One of the git config errors that block worktree creation applies";
  - "You created the worktree with `git worktree add` outside `.claude/worktrees/`."
- Backgrounding a `--worktree` session turns its worktree into a background-session worktree the sweep can remove.

**DOCUMENTED** — Locks (`worktrees.md#worktree-locks-and-manual-removal`):

- "Claude Code takes a `git worktree lock` on the worktree it creates for an agent, so that concurrent cleanup can't remove it during the agent's first run, before any resume. The worktree Claude Code created for a backgrounded session has the same lock while the session runs, so the sweep keeps the worktree and `git worktree remove` refuses it."
- "The sweep also releases a lock Claude Code set for a session whose process has exited, so a killed background session doesn't leave its worktree permanently locked. The sweep never releases a lock you set yourself with `git worktree lock`."
- Manual cleanup: "run `git worktree remove`, adding `--force` if the worktree has uncommitted changes or untracked files. If git refuses because the worktree is locked, run `git worktree unlock` on it first."

**DOCUMENTED** — Non-interactive runs (`worktrees.md#clean-up-worktrees`): "Non-interactive runs with `-p` have no exit prompt, so Claude doesn't clean up their worktrees, and Claude Code leaves the lock it took on each one at creation in place until a later session's stale-lock sweep releases it. To remove one, run `git worktree remove`; if git refuses because the worktree is locked, run `git worktree unlock` on it first."

**DOCUMENTED** — Resume / startup verification (`worktrees.md#resume-without---worktree`, `#the-session-resumes-outside-its-worktree`, `#claude-code-refuses-to-use-a-worktree`):

- Resuming a session that ended isolated returns it to its worktree (interactive, `-p`, and Agent SDK), after verifying it is "still a checkout separate from the main one"; a worktree without git metadata (hook-created) can pass only when no git repository contains it.
- If the worktree was removed, resuming clears the binding and continues in the launch directory; the non-interactive notice reads `Notice: the worktree <path> for this session no longer exists...` or `was partly removed...`.
- Messages `Could not verify your worktree <path> this time` / `Could not re-enter your worktree <path>` keep the binding and continue (or abort in `-p`/SDK); `Did not re-enter your worktree <path>` clears it.
- `Refusing to use <path> as an isolation worktree` means the git-identity check declined the directory; "Claude Code leaves the refused directory in place, since it may hold work." Recovery varies: launch from the main checkout, recreate, or repair the main checkout's git metadata.
- `belongs to a different repository` / `is a leftover worktree` mean git ties that worktree name's directory to another location; pass a different name or remove the directory if it has no work to keep (`worktrees.md#the-worktree-directory-belongs-to-a-different-repository`).
- In agent view, directories under `.claude/worktrees/` that git no longer recognizes "don't appear in `git worktree list`, so remove those yourself" (`agent-view.md#claude-worktrees-is-filling-up`).

**DOCUMENTED** — CHANGELOG entries that show the implemented cleanup paths (verbatim, version number in brackets):

- **[2.1.76]** "Improved stale worktree cleanup — worktrees left behind after an interrupted parallel run are now automatically cleaned up"
- **[2.1.77]** "Fixed a race condition where stale-worktree cleanup could delete an agent worktree just resumed from a previous crash"
- **[2.1.98]** "Fixed stale subagent worktree cleanup removing worktrees that contain untracked files"
- **[2.1.101]** "Fixed `claude -w <name>` failing with "already exists" after a previous session's worktree cleanup left a stale directory"
- **[2.1.105]** "Improved stale agent worktree cleanup to remove worktrees whose PR was squash-merged instead of keeping them indefinitely"
- **[2.1.119]** "Fixed Agent tool with `isolation: "worktree"` reusing stale worktrees from prior sessions"
- **[2.1.143]** "Worktree cleanup no longer falls back to `rm -rf` when `git worktree remove` fails, preventing loss of gitignored or in-progress files"
- **[2.1.157]** "Worktrees managed by Claude are now left unlocked when the agent finishes, so `git worktree remove`/`prune` can clean them up"; "Fixed background agent worktrees under `.claude/worktrees/` being orphaned after the 30-day job retention sweep"
- **[2.1.187]** "Fixed leaked agent worktree registrations: locked `.git/worktrees/` entries from killed agents are now cleaned up automatically"
- **[2.1.210]** "Fixed killed background sessions leaving a permanent `git worktree lock` behind; the periodic sweep now releases locks whose owning process is gone"
- **[2.1.248]** "Fixed a backgrounded worktree session losing its checkout: the background session now holds the worktree's lock while it runs, so cleanup and `git worktree remove` leave it alone"
- **[2.1.274]** "Improved safety checks before removing an agent worktree that contains submodule checkouts"
- **[2.1.305]** "Fixed new worktrees in a bare repository sometimes starting from local HEAD instead of the default branch, and unchanged subagent worktrees sometimes not being cleaned up"
- **[2.1.311]** "Fixed a subagent's isolated worktree being removed while a background subagent it started was still working in it"
- **[2.1.326]** "Changed `ExitWorktree` to refuse removing a worktree while a background subagent or shell command may still be running in it, unless Claude passes `discard_changes`"
- **[2.1.339]** "Fixed worktrees being removed although work had just been saved in them, a workflow was running in them, or the session was launched in them"
- **[2.1.345]** "Fixed subagents' worktrees staying locked after their background work ended, or being deleted when a message arrived as the subagent finished"
- **[2.1.354]** "Fixed worktrees and branches of finished agents sometimes being left behind when several agents end at the same time"; also fixed a background-session delete removing a worktree with another stopped session's uncommitted changes, and a worktree-isolated background subagent editing the main checkout after resume.

### 1.4 Failed or partial cleanup, and manual recovery

**DOCUMENTED** — Interactive exit (`worktrees.md#clean-up-worktrees`):

- "When you exit an interactive session in a worktree Claude created with git, Claude checks for work: changed or untracked files, uncommitted work inside checked-out submodules, and new commits. Your gitignored files, such as `.env`, don't count, so you can lose them at exit."
- "Claude Code finds another session in the worktree: the worktree and branch stay even if you choose removal."
- "The worktree is clean: for an unnamed session, Claude removes the worktree and its branch automatically. A named session prompts you first."
- "The worktree has work in it: Claude prompts you to keep or remove the worktree. Keeping preserves the directory and branch so you can return later. Removing deletes the worktree directory and its branch, along with all the work in them."
- "Another branch is checked out: if the worktree is on a branch other than its own that has commits past the worktree's starting commit, Claude prompts you to keep or remove the worktree. Either answer keeps that other branch and its commits. Removing deletes the worktree directory and the worktree's own branch, the one Claude created with it."
- "The worktree's state can't be verified: when Claude Code can't count the worktree's changes or can't inspect its submodule checkouts, it prompts you rather than removing the worktree automatically. The prompt names what it couldn't check."

**DOCUMENTED** — `WorktreeRemove` hook failures (`hooks.md#worktreeremove`, `#worktreeremove-input`):

- With a `WorktreeCreate` hook but no `WorktreeRemove` hook, exit / `ExitWorktree` falls back to "`git worktree remove --force` as git would"; `claude remote-control` cleanup keeps the worktree and prints `worktree removal failed, kept: <path>`.
- If `WorktreeRemove` exits 0 while the directory still exists, "remove it yourself, because Claude Code doesn't fall back to git."
- If it exits non-zero and the directory still exists, "the removal fails... the worktree stays on disk with no git fallback"; a hook that deleted the directory before exiting non-zero counts as removed. For a background-session delete the session stays too and the refusal reports how the hook ended, quotes stderr, and says whether deleting again removes the directory anyway.
- "Claude Code never deletes a branch belonging to a hook-created worktree... If your WorktreeCreate hook creates a branch, delete it in your WorktreeRemove hook."

**DOCUMENTED** — Background-session delete in agent view (`https://code.claude.com/docs/en/agent-view.md#what-deleting-a-session-removes`, `#resolve-a-worktree-not-removed-message`, `https://code.claude.com/docs/en/errors.md#worktree-has-commits-that-are-not-pushed-anywhere`):

- Agent view deletes the session's Claude-created worktree "including uncommitted changes"; `claude rm` keeps it and the session row when it has uncommitted changes.
- Deleting is refused for unpushed commits: `claude rm` prints branch, commit count, and a `--discard-unpushed <commit>@<worktree-id>` command (v2.1.260+); in agent view pressing `Ctrl+X` twice discards.
- Worktrees that stay on disk: user-created worktrees the session was started in; a Claude-created worktree inside the repository whose `.git` file is gone (directory stays; branch stays with commits); a worktree shared with another session (`worktree kept because session <id> also uses it`).
- A `Worktree not removed` message means Claude Code or the `WorktreeRemove` hook "didn't finish removing the session's worktree"; follow the message, push commits, copy files out. Since v2.1.268, agent view's second `Ctrl+X` or `claude rm <id> --force-remove-worktree <worktree-id>` (v2.1.268+) removes the directory anyway for a linked worktree under `.claude/worktrees/` with no uncommitted changes to tracked files, no nested repository, and no other session's record (v2.1.274 relaxes the submodule check when verified clean). For hook-managed directories, use the hook or remove the directory yourself first.
- `.claude/worktrees/` filling up: "Directories git no longer recognizes don't appear in `git worktree list`, so remove those yourself" with `git worktree remove <path>` (`agent-view.md#claude-worktrees-is-filling-up`).

**DOCUMENTED** — Windows:

- "On Windows, removing a worktree doesn't delete files outside it. If a folder inside the worktree is a link to somewhere else, such as an NTFS junction or a directory symlink, Claude Code deletes only the link." (`worktrees.md#clean-up-worktrees`).
- CHANGELOG [2.1.205]: "Fixed Windows worktree removal deleting files outside the worktree when an NTFS junction or directory symlink existed inside it"; [2.1.147]: "Fixed: on Windows, removing a background-job worktree no longer follows NTFS junctions into the main repo"; [2.1.286]: "Changed `/exit`'s Remove worktree to run after Claude Code stops the servers and shells it started there, which on Windows could keep the folder from being deleted"; [2.1.336]: "Fixed Claude Code freezing while it removes a large worktree on Windows"; [2.1.181]: ExitWorktree clean-worktree removal on Windows when bare `git` cannot be resolved.

**DOCUMENTED** — Safety around reusing names (`worktrees.md#reuse-a-worktree-name`):

- Reusing an existing worktree name opens existing work unless reset conditions hold (default `"fresh"` base, sandbox not restricting writes, no uncommitted/untracked files git reports, still on the branch Claude Code created, no own commits or work already merged); otherwise it skips the reset.
- Warning: "If you remove a worktree with `git worktree remove` and later reuse its name, Claude Code overwrites the `worktree-<name>` branch without checking for unmerged commits."

**DOCUMENTED** — Subagent-branch safety: CHANGELOG [2.1.326]: "Changed subagents isolated in a worktree to refuse, in any repository, some git commands in Bash that can rewrite branches shared with your checkout; sessions are not affected"; earlier isolation fixes [2.1.210], [2.1.216], [2.1.203].

## 2. OpenCode

### 2.1 Current repository, versions, and docs

- **DOCUMENTED** — `gh api repos/sst/opencode` returns `full_name: anomalyco/opencode`, `html_url: https://github.com/anomalyco/opencode`, default branch `dev`. Docs link to `https://github.com/anomalyco/opencode`.
- Source snapshot: commit `aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a` (2026-12-27, `fix(desktop): render plugin images in virtual list rows (#76588)`), latest release `v2.6.7` (2026-12-22). V1 contrast: tag `v1.19.6` (2026-11-17).
- Docs: there is no `/docs/worktrees` or `/v1/docs/worktrees` page (both 404 on 2026-12-27). Worktrees are documented under `https://opencode.ai/docs/config.md#worktrees`, `https://opencode.ai/docs/tools.md#worktrees`, and `https://opencode.ai/build/plugins/server#worktrees` (source `services/site/src/docs/content/build/plugins/server.mdx` @ `aa53a6c`).

### 2.2 Subagents do not get worktrees

**DOCUMENTED (source, `aa53a6c`):**

- `packages/core/src/tool/plugin/subagent.ts`: `Input` accepts `agent`, `description`, `prompt`, optional `model`, optional `sessionID`; no isolation/worktree field. A new child is created with `sessions.create({ parentID: context.sessionID, title: input.description, agent: agent.id, model })`. There is no worktree code in the file.
- `packages/core/src/session.ts` (`Session.create`): `const location = parent?.location ?? (input.location && LocationServiceMap.canonical(input.location))`. The comment on `CreateInput` says "a child inherits its parent's when omitted", and `Created` carries the parent's `location`; "Children inherit metadata and permissions the way they inherit location". So a subagent runs in the parent session's current directory (including a worktree the parent session was moved into), never in a newly created worktree.
- V1 contrast (`v1.19.6`): `packages/opencode/src/tool/task.ts` creates a child with `sessions.create({ parentID: ctx.sessionID, title, agent, permission })`; grep for `worktree` in that file returns nothing.

**DOCUMENTED (docs):**

- `https://opencode.ai/docs/agents.md`: "Subagents run with fresh context in their own child sessions. They always run in..." — no worktree or isolation mention anywhere on the page (grep: 0 hits for `worktree`).
- `https://opencode.ai/docs/tools.md#subagent`: describes `subagent` as starting a child session; no isolation/worktree option.
- `services/site/src/docs/content/tools.mdx` @ `aa53a6c` lines 210-226 (Subagent) and 262-278 (Worktrees) are separate sections; worktree operations are in the `opencode` namespace, not on `subagent`.

### 2.3 Worktrees as explicit project resources

**DOCUMENTED (docs):**

- `https://opencode.ai/docs/tools.md#worktrees` (accessed 2026-12-27):
  - "`worktree_create` creates a worktree from a `name` and returns its `directory`. The project's worktree configuration selects the destination and strategy."
  - "`worktree_list` lists the project's worktrees."
  - "`worktree_remove` removes a worktree OpenCode recorded for the project. Set `force` to discard uncommitted changes."
  - "`worktree_remove` uses the `edit` permission with the worktree directory as its resource. The other worktree utilities do not request a built-in permission action."
- `https://opencode.ai/docs/config.md#worktrees`: `worktree.directory` sets the parent directory for new local worktrees; relative paths resolve against the project's saved canonical checkout; without it, creation uses the server's data directory under `worktree/<first-six-project-ID-characters>`.
- `https://opencode.ai/build/plugins/server#worktrees`: `ctx.worktree.create/list/refresh/remove`; "Creation failures do not retry through Git. Existing worktrees retain their recorded owner even when the default changes." "Remove loads the canonical configuration and activates its plugins, then uses the worktree's recorded strategy rather than the currently selected default. An unavailable recorded owner produces an error." "Missing owners fail removal rather than falling back to Git. A strategy can throw `new Worktree.OperationError({ message: "Uncommitted changes", forceRequired: true })`... to request force confirmation." "Refresh... combines results, preserves recorded ownership, and prunes missing directories. A failed discovery source is logged while other sources continue. Existing directories remain saved even if no available strategy reports them."

**DOCUMENTED (source, `aa53a6c`):**

- `packages/core/src/tool/plugin/opencode.ts` registers `worktree_create`, `worktree_list`, `worktree_remove` in the `opencode` namespace only when `environment.local`. `worktree_remove` defaults `force` to `false`, asserts `edit` permission on the resolved directory, and calls `ctx.worktree.remove`. `worktree_list` runs `ctx.worktree.refresh` before `ctx.worktree.list`.
- `packages/core/src/worktree.ts` (`Worktree.create`):
  - Loads project canonical config and selected strategy. Destination = `input.directory ?? settings.directory`; default from `packages/core/src/worktree/strategies.ts`: `<global data>/worktree/<first 6 chars of project.id>`. Name = `input.name ?? Slug.create()`; if the directory exists, appends `-2`, `-3` … up to 10 conflicts, then `DestinationExistsError`.
  - Calls the strategy's `create({ directory, sourceDirectory, branch: input.branch })`; canonicalizes the returned directory; records `{ project_id, directory, strategy }` in the `worktree` table (`packages/core/src/worktree/sql.ts`: columns `project_id`, `directory`, `strategy`, `time_created`; PK `(project_id, directory)`); publishes `worktree.updated`.
  - If the project has a `commands.start` command, runs it in the new directory (`cmd /c` on Windows, `bash -lc` elsewhere, with `OPENCODE_WORKTREE_BASE` / `OPENCODE_WORKTREE_PATH`). On failure it rolls back: `selected.remove({ directory, force: true }).pipe(Effect.ignore)` and deletes the DB row, then propagates the process error. The cleanup error is ignored (best-effort). Test `packages/core/test/worktree.test.ts` "rolls back a worktree when the start command fails" covers the successful-rollback path.
- `packages/core/src/worktree/git.ts` (bundled Git strategy):
  - Create runs `git worktree add --detach -- <directory> <ref ?? "HEAD">` (from `packages/core/src/git.ts` `worktreeCreate`) and then discovers the new directory; if it is not a readable repository, fails with `WorktreeError` "Created worktree could not be opened". Nothing in this path creates a branch (`--detach`).
  - Remove runs `git worktree remove [--force] <directory>` with cwd = `repository.commonDirectory` (`packages/core/src/git.ts` `worktreeRemove`).
  - List runs `git worktree list --porcelain`; the first entry is kind `main`, the rest `linked`.
- `packages/core/src/git.ts` (`worktreeRun`): non-zero git exit becomes `WorktreeError` with `message` = trimmed stderr (or stdout or "Git failed"); `forceRequired` is set only for operation `remove` when the message matches `/contains modified or untracked files|is dirty/i`. A spawn error also becomes `WorktreeError`.

### 2.4 Removal, dirty-work guard, and failed/partial cleanup

**DOCUMENTED (source, `aa53a6c`):**

- `packages/core/src/worktree.ts` (`Worktree.remove`), in order:
  1. Requires a local environment; canonicalizes `input.directory` (must resolve and be a directory, else `DirectoryUnavailableError`).
  2. Finds the saved row for `(projectID, directory)`; without a stored `strategy` returns `InvalidDirectoryError` ("not a worktree of this project").
  3. If the project's canonical checkout directory is missing (`!fs.isDir(row.worktree)`), leaves the strategy path and goes to `discard()`: without `force` it returns `OperationError` "Cannot check `<dir>` for changes because its repository is missing" with `forceRequired: true`; with `force` it runs `fs.remove(worktreeDirectory, { recursive: true, force: true })` and deletes the DB row. Test: "requires force to remove a worktree whose project checkout is gone" (comment: "Git can't tell whether the worktree has changes once the project checkout is gone, so it is treated as dirty").
  4. Otherwise calls the recorded strategy's `remove({ directory, force })`. A `DirectoryUnavailableError` from the strategy falls into the same `discard()` path above. Other errors are wrapped by `operationError` (preserving `WorktreeError` / `OperationError` / `forceRequired`) and propagate **before** any row deletion.
  5. Only after the strategy succeeds does it delete the DB row and publish `worktree.updated`.
- Consequences (source): on a dirty worktree without `force`, `git worktree remove` fails, `WorktreeError` has `forceRequired: true`, the row stays, and the directory and files stay. Test "requires force to remove a dirty git worktree" asserts the row still contains the worktree and `dirty.txt` still exists, then succeeds with `force: true`. On any other git removal failure the row also stays and the error propagates. The v2 code does **not** re-run `git worktree list`, check whether git detached the worktree before failing, fall back to recursive `fs.remove`, or retry; a `git worktree remove` that exits non-zero after partially removing files or metadata is reported as a failure with the row retained. No test in `packages/core/test/worktree.test.ts` or `packages/server/test/worktree.test.ts` covers a partial git removal.
- Model-facing error mapping (`packages/core/src/tool/plugin/opencode.ts` `removeFailure`): directory unavailable / not a worktree of this project / strategy unavailable / `forceRequired` ("Unable to remove worktree `<dir>`: it has modified or untracked files."), otherwise the generic "Unable to remove worktree `<dir>`." The comment explains: "Worktree errors carry no model-facing message, and Git's own text suggests forcing removal." So git's stderr and any partial-removal details are not shown to the model.
- HTTP API (`packages/server/src/handlers/worktree.ts`): `DELETE /api/worktree` maps errors to `WorktreeError { message, forceRequired }` (400); `POST /api/worktree/refresh` returns 204. `packages/core/src/plugin/skill/opencode/api/worktree.md` documents the same endpoints.

**DOCUMENTED (UI, `aa53a6c`):**

- TUI (`packages/cli-rs/crates/tui/src/dialogs/worktrees.rs`): on remove error, reads `data.forceRequired`; if not `true`, toasts the error title "Failed to delete worktree" and keeps the list. If `true`, it fetches VCS status and shows a "Delete worktree?" / "This worktree has file changes. Do you want to delete it anyway?" dialog listing the changed files; confirming retries `worktree_remove` with `force: true`. If that retry fails, it toasts the error again. Parity scenario `packages/cli-rs/parity/scenarios/E.11b/worktree-delete.app.ts` and fixture `fixtures/E.11b/worktree-delete/failed.json` show the refused-plain-delete → change list → forced retry → failure toast flow.
- TUI worktree list (`packages/cli-rs/crates/tui/src/dialogs/worktrees.rs`): the first successful list read requests `worktree.refresh`; Ctrl+R refreshes and toasts refresh errors only when user-requested. `packages/tui/src/component/dialog-open.tsx` also fires `worktree.refresh` after loading a project's worktrees once.
- Desktop Settings › Worktrees (`packages/desktop/features/settings/src/pages/worktrees/delete.rs`): preflight checks git status and sessions; a single delete's confirmation runs an inspection (15 s timeout) before deleting with force; batch delete-all / delete-without-sessions skip active, session-linked, or dirty worktrees with a toast; each delete has a 60 s timeout; failures toast and the row stays until inventory drops it. The file header also records that the project-checkout-missing case is handled (`opencode#67891`).

**NOT FOUND (source and docs, `aa53a6c`):**

- No automatic removal of a worktree when a session, subagent, or project ends or is archived (the only callers of `Worktree.remove` are the `worktree_remove` tool, the HTTP handler, and tests; `Worktree.create` callers are `worktree_create`, HTTP, and UI/CLI flows).
- No Windows-specific retry, junction/symlink handling, or `fsmonitor` stop in the v2 worktree core files read (`packages/core/src/worktree.ts`, `worktrees/git.ts`, `worktrees/strategies.ts`, `worktrees/directory.ts`, relevant `packages/core/src/git.ts` functions). The only `win32` branch in `worktree.ts` is the setup command shell.
- No startup scan or periodic timer/sweep that refreshes worktrees or removes leftovers. `Worktree.refresh` callers found: `packages/core/src/tool/plugin/opencode.ts` (`worktree_list`), `packages/server/src/handlers/worktree.ts` (`POST /api/worktree/refresh`), TUI worktree dialogs, and open dialog. No call from server/project/session startup.
- No worktree documentation about cleanup failures, orphan recovery, or partial removal beyond the `force` rule.

### 2.5 Refresh: reconciliation of residual state

**DOCUMENTED (source, `aa53a6c`, `Worktree.refresh` in `packages/core/src/worktree.ts`):**

- Loads canonical config/strategies only if the project checkout still exists; reads saved rows; checks `fs.isDir(item.directory)` for each.
- Discovery roots = project canonical checkout plus saved rows with no strategy whose directory exists. For each strategy (in reverse registration order) calls `strategy.list(root)`; a discovery error is caught, logged via `Effect.logWarning("worktree discovery failed", ...)`, and treated as `[]` so other sources continue.
- Discovered entries are canonicalized and de-duplicated; entries with `type === "worktree"` are upserted with that strategy, `root` entries with no strategy (ownership of existing rows is preserved by `ops.create`'s conflict handling). Rows whose directory no longer exists are deleted. All in one transaction; publishes `worktree.updated` if anything changed.
- Tests in `packages/core/test/worktree.test.ts`: "refresh finds and prunes an externally managed git worktree"; "refresh ignores stale git worktree registrations" (a deleted worktree directory is not re-added); "refresh ignores existing directories that are no longer git checkouts"; "refresh prunes missing rows when the project checkout is gone"; "refresh removes missing ordinary checkouts"; "only refresh scans and prunes; list reads saved inventory"; "a failed strategy does not block list or other discovery".
- Refresh only reconciles the saved inventory. It does not delete unregistered directories on disk or `git worktree` metadata; a directory that still exists but is no longer a git worktree remains saved (test "refresh ignores existing directories that are no longer git checkouts" shows the canonical checkout row remains; the plugin docs sentence says "Existing directories remain saved even if no available strategy reports them").

### 2.6 V1 contrast (`v1.19.6`, 2026-11-17)

**DOCUMENTED (source at `v1.19.6`):** V1 worktrees were explicit workspace resources too (`packages/opencode/src/control-plane/adapters/worktree.ts`; `packages/opencode/src/worktree/index.ts`), not created by the `task` tool (`packages/opencode/src/tool/task.ts` contains no `worktree` reference). V1's explicit removal was more defensive than v2's:

- `Worktree.remove` (`packages/opencode/src/worktree/index.ts`):
  - Canonicalizes the path, lowercasing on Windows; disposes the directory from the instance store; stops `git fsmonitor--daemon` in the worktree (`stopFsmonitor`).
  - Always runs `git worktree remove --force <entry.path>` (not conditional on a `force` input; V1 `RemoveInput` has only `directory`).
  - If git exits non-zero, re-runs `git worktree list --porcelain`; if the worktree is no longer listed ("detached" by git before the error), it continues cleanup instead of failing; if still listed, returns `RemoveFailedError` with git's message. Test `packages/opencode/test/project/worktree-remove.test.ts` "continues when git remove exits non-zero after detaching" uses a git shim that removes the worktree then prints `fatal: failed to remove worktree: Directory not empty` and exits 1; it expects success, directory gone, git list entry gone, and branch gone.
  - Then `cleanDirectory(entry.path)`: `fs.rm(target, { recursive: true, force: true })` retried 5 times on non-Windows, 50 times × 100 ms on Windows; failure → `RemoveFailedError`.
  - Then deletes the branch (`git branch -D`) and fails with `RemoveFailedError` if branch deletion fails. (`branch` is recorded by `git worktree list --porcelain`; V1 created branches `opencode/<name>` unless detached, via `git worktree add --no-checkout -b ...` or `--detach` followed by `git reset --hard` in `boot`.)
  - If `git worktree list` has no entry for the directory but the directory still exists on disk, it stops fsmonitor and removes the directory with `cleanDirectory`, returning true (leftover directory cleanup).
  - A Windows-only test "stops fsmonitor before removing a worktree" exercises fsmonitor stop.
- V1 `Worktree.reset` has a `sweep` helper for `git clean -ffdx` failures: parses `warning: failed to remove <path>` lines from stderr, deletes those paths under the worktree root with `prune`, and retries the clean.
- V1 `Worktree.list` reads live `git worktree list --porcelain` (skips the primary checkout), not a DB table; removal failures are exposed as `WorktreeRemoveFailedError`. No startup sweep or automatic worktree removal was found in V1 either.

### 2.7 OpenCode: not found / unknown

- **NOT FOUND** — any OpenCode code path that creates a worktree for a subagent, task tool invocation, or child session; any cleanup hook on subagent completion or crash; any lock, stale-lock sweep, or orphan-registration cleanup for worktrees.
- **NOT FOUND** — v2 handling for a partial `git worktree remove` (git exits non-zero after removing some files or detaching metadata). The v2 code reports the error and keeps the DB row; whether a later `refresh` prunes the row depends only on whether the directory still exists (`fs.isDir`).
- **UNKNOWN** — whether OpenCode performs any cleanup of worktree directories on project removal/archival outside the worktree module (the archive path in `packages/core/src/project.ts` updates project rows; no `Worktree.remove` call was found).
- **UNKNOWN** — whether an explicit non-force removal of a worktree with only untracked files (no modified tracked files) sets `forceRequired`. Git's error wording is regex-matched (`contains modified or untracked files|is dirty`); the regex covers git's documented phrase, and the test covers a new untracked file (`dirty.txt`) with `forceRequired: true`.

## 3. Reported (first-party issue tracker, unverified; not used as evidence of intended behaviour)

Checked 2026-12-27 with `gh issue list -R anthropics/claude-code`. No maintainer replies were present on the issues inspected (`authorAssociation != NONE` filter returned none).

- **REPORTED (open, #109321, 2026-11-12, Windows)**: at the end of `claude --worktree`, a hook-created worktree is removed before stdio MCP servers are stopped, so removal fails with `EBUSY` and the worktree is kept half deleted.
- **REPORTED (open, #116652, 2026-12-12)**: stale agent/workflow worktree sweep never removes clean lanes whose branch has no upstream or whose `HEAD` is detached.
- **REPORTED (open, #106243, 2026-11-27, Windows)**: worktree cleanup continued after a failed junction detach and a shared venv cache was subsequently emptied.
- **REPORTED (open, #93231, 2026-11-26, Windows/VS Code)**: closing a VS Code window never releases the git worktree lock; the dead PID stays named and no later session reaps it. Related **REPORTED (open, #102955, 2026-12-12, Linux)**: a lock whose PID was reused after reboot is judged live, so stale-lock release never frees the lane.
- **REPORTED (open, #95820, 2026-11-26)**: `isolation: "worktree"` reuses a stale per-session cached worktree path that survives manual teardown and filesystem deletion (CHANGELOG 2.1.119 records an earlier stale-reuse fix).

## 4. Sources

All accessed 2026-12-27 unless noted.

### Claude Code

- Docs (Markdown twins of the HTML pages):
  - https://code.claude.com/docs/en/worktrees.md — subagent isolation, finish check, sweep, locks, exit cleanup, non-interactive `-p`, resume/refusal messages, Windows link handling, name reuse, troubleshooting.
  - https://code.claude.com/docs/en/sub-agents.md — `isolation` frontmatter, per-call `isolation`, fork isolation, enforcement inside worktree subagent, instruction files.
  - https://code.claude.com/docs/en/hooks.md — `WorktreeCreate`, `WorktreeRemove`, hook failure contracts.
  - https://code.claude.com/docs/en/agent-view.md — background-session worktrees, deleting a session, `Worktree not removed`, leftover directories.
  - https://code.claude.com/docs/en/errors.md — unpushed commits refusal, kept worktree messages.
  - https://code.claude.com/docs/en/settings-reference.md — `cleanupPeriodDays`.
  - https://code.claude.com/docs/en/claude-directory.md — background sweep after session start, same age cutoff for orphaned worktrees.
  - https://code.claude.com/docs/en/tools-reference.md — `EnterWorktree` / `ExitWorktree` behavior.
  - https://code.claude.com/docs/en/remote-control.md, https://code.claude.com/docs/en/desktop.md — other worktree creation paths (not central here).
- CHANGELOG: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md (`raw.githubusercontent.com/anthropics/claude-code/main/CHANGELOG.md`), head 2.1.358.
- Issues (via `gh`): #109321, #116652, #106243, #93231, #102955, #95820; also inspected #63088, #70451, #84162 (closed without maintainer replies for the cleanup questions).

### OpenCode

- Repository: https://github.com/anomalyco/opencode (formerly `sst/opencode`; `dev` branch).
- Commit `aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a`:
  - `packages/core/src/tool/plugin/subagent.ts` — `subagent` tool, child session creation.
  - `packages/core/src/session.ts` — `Session.create`, child inherits parent `location`.
  - `packages/core/src/tool/plugin/opencode.ts` — `worktree_create`, `worktree_list`, `worktree_remove`, `removeFailure`.
  - `packages/core/src/worktree.ts` — `Worktree.create`, `Worktree.remove`, `Worktree.refresh`, `Worktree.list`, `discard`, `operationError`.
  - `packages/core/src/worktree/git.ts` — Git strategy create/remove/list.
  - `packages/core/src/git.ts` — `worktreeCreate`, `worktreeRemove`, `worktreeList`, `worktreeRun`, `WorktreeError`.
  - `packages/core/src/worktree/strategies.ts`, `worktree/directory.ts`, `worktree/sql.ts` — default directory, registration, table schema.
  - `packages/core/src/project.ts`, `session/projector.ts` — project resolution/events, no worktree cleanup call.
  - `packages/server/src/handlers/worktree.ts`, `packages/core/src/plugin/skill/opencode/api/worktree.md` — HTTP API.
  - `packages/core/test/worktree.test.ts`, `packages/server/test/worktree.test.ts` — behavior tests.
  - `packages/desktop/features/settings/src/pages/worktrees/delete.rs` — desktop delete flow.
  - `packages/cli-rs/crates/tui/src/dialogs/worktrees.rs`, `packages/cli-rs/parity/scenarios/E.11b/worktree-delete.app.ts`, `fixtures/E.11b/worktree-delete/failed.json` — TUI delete flow.
  - `packages/tui/src/component/dialog-open.tsx` — worktree refresh on open dialog.
  - `services/site/src/docs/content/build/plugins/server.mdx` (lines 1205-1318), `services/site/src/docs/content/tools.mdx` (lines 210-278) — docs source.
- V1 tag `v1.19.6`:
  - `packages/opencode/src/worktree/index.ts`, `packages/opencode/src/control-plane/adapters/worktree.ts`, `packages/opencode/src/tool/task.ts`, `packages/opencode/test/project/worktree-remove.test.ts`.
- Published docs:
  - https://opencode.ai/docs/tools.md, https://opencode.ai/docs/config.md, https://opencode.ai/docs/agents.md, https://opencode.ai/build/plugins/server, https://opencode.ai/v1/docs/agents.md.
- CHANGELOG: https://github.com/anomalyco/opencode/blob/dev/CHANGELOG.md — [v2.0.27] built-in worktree tools, [v2.2.6] `opencode run -w`, [v2.4.5] refresh/removal with project checkout gone + rollback when start command fails, [v2.6.7] current head.

## 5. How to verify

Claude Code docs (append `.md` to any page for Markdown):

```sh
curl -sS -L https://code.claude.com/docs/en/worktrees.md
curl -sS -L https://code.claude.com/docs/en/sub-agents.md
curl -sS -L https://code.claude.com/docs/en/hooks.md
curl -sS -L https://code.claude.com/docs/en/agent-view.md
curl -sS -L https://code.claude.com/docs/en/errors.md
curl -sS -L https://code.claude.com/docs/en/settings-reference.md
curl -sS -L https://code.claude.com/docs/en/claude-directory.md
```

Claude Code CHANGELOG:

```sh
gh api repos/anthropics/claude-code/contents/CHANGELOG.md -H 'Accept: application/vnd.github.raw' |
  grep -n -i worktree
```

OpenCode source at a ref (GitHub API, raw body):

```sh
gh api 'repos/anomalyco/opencode/contents/packages/core/src/worktree.ts?ref=aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a' -H 'Accept: application/vnd.github.raw'
gh api 'repos/anomalyco/opencode/contents/packages/core/src/tool/plugin/subagent.ts?ref=aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a' -H 'Accept: application/vnd.github.raw'
gh api 'repos/anomalyco/opencode/contents/packages/core/src/tool/plugin/opencode.ts?ref=aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a' -H 'Accept: application/vnd.github.raw'
gh api 'repos/anomalyco/opencode/contents/packages/core/src/session.ts?ref=aa53a6ce9b18bbb0551ccdb09a791b3e97e3834a' -H 'Accept: application/vnd.github.raw'
```

OpenCode V1 at tag `v1.19.6`:

```sh
gh api 'repos/anomalyco/opencode/contents/packages/opencode/src/worktree/index.ts?ref=v1.19.6' -H 'Accept: application/vnd.github.raw'
gh api 'repos/anomalyco/opencode/contents/packages/opencode/src/tool/task.ts?ref=v1.19.6' -H 'Accept: application/vnd.github.raw'
```

Search the current OpenCode source for worktree references (default branch `dev`):

```sh
gh api 'search/code?q=worktree+repo:anomalyco/opencode+path:packages/core/src&per_page=100' --jq '.items[].path'
gh api 'search/code?q=worktree+repo:anomalyco/opencode+path:packages/server&per_page=100' --jq '.items[].path'
```
