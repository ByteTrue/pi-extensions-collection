# ADR 0012: Recover unchanged subagent worktree residue

- Status: Accepted (cleanup period and non-interactive behavior amended by ADR 0013)
- Date: 2026-12-26

## Context

On Windows, Git can remove a worktree's administrative entry while leaving part of its directory on disk. Startup recovery already journals requested removals and checks directory identity, but it only removes empty directories; non-empty residue is printed as a path list with `console.warn`. Repeated startup warnings are noisy, while recursive deletion could erase files added after the removal request.

## Decision

- Before requesting Git removal, record a stable content fingerprint and a per-entry content manifest with the removal journal, and separately fingerprint the root `.git` pointer. Recovery accepts that pointer only unchanged or absent (Git may remove it during partial cleanup); a new or changed `.git` entry is retained. Recovery may recursively remove residue only after Git's administrative entry is gone and the directory identity still matches, when either the content fingerprint is unchanged or every remaining entry is an unchanged subset of the recorded manifest (Git deletes tracked files during partial cleanup); any added or changed entry is retained. A per-directory process lease with a heartbeat serializes cleanup; recovery atomically renames the directory to a temporary quarantine name and checks identity and content again before deletion.
- Empty directories continue to use the existing identity and registration checks. Changed directories, unreadable directories, and non-empty legacy journals without a content fingerprint remain on disk for inspection.
- Every startup scan summarizes retained directories in one native Pi warning notification. It is a transient UI notification: it is not written into session history and does not trigger an agent turn.

## Considered options

- Retain every non-empty residue indefinitely: simple and protective, with growing temporary-directory clutter.
- Recursively remove every unregistered residue: clears the clutter, with a risk of deleting files added after task cleanup.

## Consequences

Legacy removal records without a content fingerprint or manifest cannot authorize removal of non-empty directories. New removal journals require a directory read before each requested Git removal and store per-entry digests; a missing or damaged manifest falls back to exact fingerprint matching only. A retained-worktree notification contains a count and no paths; the directory remains available for manual inspection.
