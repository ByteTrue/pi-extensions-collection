import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Runs git and returns its trimmed stdout. Every call is async so that several
 * isolated children can be prepared at once without blocking the event loop.
 */
async function git(cwd: string, args: string[], timeout: number): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, timeout, windowsHide: true });
    return stdout.trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || `git ${args.join(" ")} failed`);
  }
}

/** One **Isolated Worktree**: where it lives, where the child starts, and the branch its work is preserved on. */
export interface WorktreeInfo {
  /** Absolute path of the worktree root. */
  path: string;
  /** Where the child starts: the parent's cwd, mapped to the same position inside the worktree. */
  workPath: string;
  /** Branch the task's work is preserved on once cleanup finds changes. */
  branch: string;
  /** Commit the worktree was created from. */
  baseSha: string;
}

/**
 * Creates a detached worktree at the parent session's HEAD for one Subagent Task.
 * Isolation is a strict guarantee: anything that prevents the worktree from
 * existing throws, and the caller must fail the task rather than run unisolated.
 */
export async function createWorktree(cwd: string, taskId: string): Promise<WorktreeInfo> {
  try {
    await git(cwd, ["rev-parse", "--is-inside-work-tree"], 5000);
  } catch {
    throw new Error(`isolation: "${cwd}" is not a git repository`);
  }
  let baseSha: string;
  try {
    baseSha = await git(cwd, ["rev-parse", "HEAD"], 5000);
  } catch {
    throw new Error(`isolation: "${cwd}" has no commits`);
  }
  // Where the parent's cwd sits inside the repository ("" at the root). Both
  // sides are resolved because git reports real paths while cwd may arrive
  // through a symlink.
  const topLevel = await git(cwd, ["rev-parse", "--show-toplevel"], 5000);
  const subdir = relative(realpathSync(topLevel), realpathSync(cwd));

  const branch = `pi-agent-${taskId}`;
  const path = join(tmpdir(), `pi-agent-${taskId}-${randomUUID().slice(0, 8)}`);
  try {
    await git(cwd, ["worktree", "add", "--detach", path, "HEAD"], 30000);
  } catch (error) {
    // A failed add can leave an administrative entry behind.
    await git(cwd, ["worktree", "prune"], 5000).catch(() => undefined);
    throw new Error(`isolation: could not create a worktree for "${cwd}": ${(error as Error).message}`);
  }
  return { path, workPath: subdir ? join(path, subdir) : path, branch, baseSha };
}

/** What settling an **Isolated Worktree** left behind. */
export interface WorktreeCleanupResult {
  /** Whether the task left work behind: uncommitted changes or commits of its own. */
  hasChanges: boolean;
  /** Branch holding the task's work. Only set when `hasChanges`. */
  branch?: string;
  /** The `git merge` command that lands that branch on the parent's current branch. */
  mergeCommand?: string;
  /** Set when the work could not be preserved; the worktree is then left on disk for the parent. */
  error?: string;
  /** Where the worktree was left on disk. Only set together with `error`. */
  path?: string;
}

/**
 * Settles an **Isolated Worktree**: the directory is always removed, and any work
 * the task left is preserved on a branch first. A task that changed nothing
 * leaves nothing behind.
 */
export async function cleanupWorktree(
  repoCwd: string,
  worktree: WorktreeInfo,
  description: string,
): Promise<WorktreeCleanupResult> {
  if (!existsSync(worktree.path)) return { hasChanges: false };

  const status = await git(worktree.path, ["status", "--porcelain"], 10000);
  const currentSha = await git(worktree.path, ["rev-parse", "HEAD"], 5000);
  if (!status && currentSha === worktree.baseSha) {
    await removeWorktree(repoCwd, worktree.path).catch(() => undefined);
    return { hasChanges: false };
  }

  let branch: string;
  try {
    if (status) {
      await git(worktree.path, ["add", "-A"], 10000);
      // The preservation commit is local-only and never pushed, so a pre-commit
      // hook must not be able to strand the task's work.
      await git(worktree.path, ["commit", "--no-verify", "-m", `pi-agent: ${description.slice(0, 200)}`], 10000);
    }
    // An earlier task may already own the name; never move a branch that exists.
    branch = worktree.branch;
    try {
      await git(worktree.path, ["branch", branch], 5000);
    } catch {
      branch = `${worktree.branch}-${Date.now()}`;
      await git(worktree.path, ["branch", branch], 5000);
    }
  } catch (error) {
    // Deleting a worktree whose work could not be preserved would destroy it.
    // A directory left in the temp directory is recoverable; lost work is not.
    return {
      hasChanges: true,
      path: worktree.path,
      error: `the task's work could not be preserved on a branch: ${(error as Error).message}`,
    };
  }
  // The branch holds the work from here on, so a failed removal is harmless.
  await removeWorktree(repoCwd, worktree.path).catch(() => undefined);
  return { hasChanges: true, branch, mergeCommand: `git merge ${branch}` };
}

/** Force-removes a worktree; a failed remove leaves an entry that the next prune clears. */
async function removeWorktree(repoCwd: string, worktreePath: string): Promise<void> {
  try {
    await git(repoCwd, ["worktree", "remove", "--force", worktreePath], 10000);
  } catch {
    await git(repoCwd, ["worktree", "prune"], 5000);
  }
}
