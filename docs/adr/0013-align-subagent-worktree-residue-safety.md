# ADR 0013: Align subagent worktree residue safety with Claude Code

- Status: Accepted
- Date: 2026-12-27

## Context

Subagent worktrees keep Pi's existing creation and settlement contract: detached worktrees at the parent session's `HEAD` in the OS temp directory, uncommitted work preserved on `pi-agent-<task-id>` branches before removal, and continuation rules from ADR 0005. The residue cleanup rules were compared with Claude Code's documented `isolation: worktree` behavior (see `docs/research/opencode-claude-code-worktree-handling.md`). Claude Code removes clean subagent worktrees right away, keeps worktrees that hold work or cannot be verified, runs a background sweep after session start keyed to `cleanupPeriodDays` (default 30 days, minimum 1), never falls back to recursive deletion when Git removal fails, deletes only NTFS junctions/symlinks and not their targets on Windows, and leaves non-interactive `-p` worktrees for a later sweep or manual cleanup.

## Decision

- Keep the existing Pi contract for worktree creation, automatic preservation branches, completion notices, and continuation refusals.
- An automatic startup sweep removes eligible unchanged residue only once its directory and removal-journal timestamps are at least `cleanupPeriodDays` old. `cleanupPeriodDays` is read from Pi settings (`pi.getSettings()`, so `~/.pi/agent/settings.json` or project settings); default 30 days, minimum 1. Invalid or unreadable settings skip the sweep with a warning instead of guessing a retention period.
- Residue with added or changed files, unverifiable content or age, a legacy journal without a fingerprint or manifest, or no removal journal stays on disk for inspection. Empty, exact-fingerprint, and unchanged-manifest-subset residue older than the period is removed through the existing lease and quarantine validation. Running worktrees and user-set Git worktree locks are never reclaimed; stale owner heartbeats and removal leases remain reclaimable by later scans.
- Non-interactive Pi sessions (`print` and `json` modes) do not run the proactive worktree sweep on `session_start`; a later interactive session runs it. Orphan process cleanup still runs.
- Failed Git removal never falls back to recursive deletion. On Windows, junctions and symlinks are unlinked without deleting their targets.

## Considered options

- Adopt Claude Code's full worktree lifecycle (location, default-branch base, keeping dirty worktrees instead of preserving to a branch, Git locks): rejected for now because it breaks the existing Pi subagent contract and merge instructions.
- Remove unchanged residue immediately on every startup (previous behavior): rejected because it removes fresh orphaned work before a Claude Code-like retention period.

## Consequences

- Eligible fresh residue remains on disk and may still be reported on startup until `cleanupPeriodDays` has elapsed.
- Non-empty legacy journals without a content fingerprint remain unremovable by sweep.
- Non-interactive runs leave residue for a later interactive session to sweep.
