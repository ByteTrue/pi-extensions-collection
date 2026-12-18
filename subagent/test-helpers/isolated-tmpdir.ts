import { vi } from "vitest";

/**
 * `vi.mock("node:os", …)` factory that gives the test file its own temp root. `createWorktree()`
 * writes worktrees and `pi-agent-repo-*.json` markers directly into `tmpdir()`, and Vitest runs
 * test files in parallel workers: with a shared root another file's `session_start` sweep runs
 * `git worktree prune` inside this file's temporary repo while cleanup is deleting it (EBUSY on
 * Windows). Remove the root in `afterAll(removeIsolatedTmpdir)`.
 */
const isolatedRoots = new Set<string>();
let removeIsolatedRoot: ((path: string) => void) | undefined;

export async function isolatedTmpdir(
  importOriginal: () => Promise<typeof import("node:os")>,
): Promise<typeof import("node:os")> {
  const actual = await importOriginal();
  const { mkdtempSync, rmSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const { join } = await vi.importActual<typeof import("node:path")>("node:path");
  const isolated = mkdtempSync(join(actual.tmpdir(), "pi-subagent-worktree-"));
  isolatedRoots.add(isolated);
  removeIsolatedRoot ??= (path) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const initialTmpEnv = [process.env.TMPDIR, process.env.TMP, process.env.TEMP];
  return {
    ...actual,
    // Honor explicit per-test TMPDIR/TMP/TEMP overrides (e.g. write-failure tests) while
    // keeping default tmpdir() calls isolated from sibling Vitest workers.
    tmpdir: () =>
      process.env.TMPDIR !== initialTmpEnv[0] ||
      process.env.TMP !== initialTmpEnv[1] ||
      process.env.TEMP !== initialTmpEnv[2]
        ? actual.tmpdir()
        : isolated,
  };
}

/** Removes only the temp roots `isolatedTmpdir()` created for this file. */
export function removeIsolatedTmpdir(): void {
  for (const root of isolatedRoots) removeIsolatedRoot?.(root);
  isolatedRoots.clear();
}
