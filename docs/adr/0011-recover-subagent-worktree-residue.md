# ADR 0011: Recover unchanged subagent worktree residue

- Status: Accepted
- Date: 2026-12-26

## Context

On Windows, Git can remove a worktree's administrative entry while leaving part of its directory on disk. Startup recovery already journals requested removals and checks directory identity, but it only removes empty directories; non-empty residue is printed as a path list with `console.warn`. Repeated startup warnings are noisy, while recursive deletion could erase files added after the removal request.

## Decision

- After a requested Git removal leaves a directory behind, record a content fingerprint of the remaining directory. Recovery may recursively remove that residue only after Git's administrative entry is gone, the directory identity still matches, and the content fingerprint is unchanged. Recovery atomically renames the directory to a temporary quarantine name and checks identity and content again before deletion.
- Empty directories continue to use the existing identity and registration checks. Changed directories, unreadable directories, and non-empty legacy journals without a content fingerprint remain on disk for inspection.
- Every startup scan summarizes retained directories in the Pi `subagent` status slot. Later subagent task status may replace the startup summary.

## Considered options

- Retain every non-empty residue indefinitely: simple and protective, with growing temporary-directory clutter.
- Recursively remove every unregistered residue: clears the clutter, with a risk of deleting files added after task cleanup.

## Consequences

Legacy removal records without a content fingerprint cannot authorize removal of non-empty directories. New content fingerprints require a directory read when a Git removal leaves residue. A retained-directory status contains a count and no paths; the directory remains available for manual inspection.
