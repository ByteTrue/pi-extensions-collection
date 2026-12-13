import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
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
  // Where the parent's cwd sits inside the repository ("" at the root). Git computes this
  // itself, so the two sides cannot disagree on how the path is spelled: a Windows temp
  // directory reached through an 8.3 short name made `relative()` on separately resolved
  // paths walk out of the repository and back into the main checkout.
  const prefix = await git(cwd, ["rev-parse", "--show-prefix"], 5000);

  const branch = `pi-agent-${taskId}`;
  const path = join(tmpdir(), `pi-agent-${taskId}-${randomUUID().slice(0, 8)}`);
  try {
    await git(cwd, ["worktree", "add", "--detach", path, "HEAD"], 30000);
  } catch (error) {
    // A failed add can leave an administrative entry behind.
    await pruneWorktrees(cwd);
    throw new Error(`isolation: could not create a worktree for "${cwd}": ${(error as Error).message}`);
  }
  // The shutdown prune lives in memory; a marker outlives the process so a later sweep can
  // prune entries whose directory is already gone.
  rememberWorktreeRepo(cwd);
  return { path, workPath: worktreeWorkPath(path, prefix), branch, baseSha };
}

/**
 * Where the child starts inside the worktree: the repository-relative prefix git
 * reports for the parent's cwd, mapped into the copy.
 */
export function worktreeWorkPath(worktreePath: string, prefix: string): string {
  const subdir = prefix.replace(/\/$/, "");
  // A prefix that leaves the repository would start the child outside the worktree,
  // in the main checkout, which is the one thing isolation must never do.
  if (subdir === ".." || subdir.startsWith("../")) {
    throw new Error(`isolation: git reported "${prefix}" as the position of the working directory inside its repository`);
  }
  return subdir ? join(worktreePath, subdir) : worktreePath;
}

/** What settling an **Isolated Worktree** left behind. */
export type WorktreeCleanupResult =
  /** The task left nothing, and the worktree is gone. */
  | { kind: "clean" }
  /** The worktree was already gone, so what it held was never checked. */
  | { kind: "vanished"; path: string }
  /** The task's work is on `branch`, and the worktree is gone. */
  | { kind: "branch"; branch: string; mergeCommand: string }
  /** The worktree is still on disk at `path`; `error` says why, and `branch` is set when the work was preserved first. */
  | { kind: "kept"; path: string; error: string; branch?: string; mergeCommand?: string };

/**
 * Settles an **Isolated Worktree**: the task's work is preserved on a branch and
 * the directory is removed. A task that changed nothing leaves nothing behind.
 * Never throws: a worktree that could not be preserved or removed is kept, and
 * the result says where it is and why.
 */
export async function cleanupWorktree(
  repoCwd: string,
  worktree: WorktreeInfo,
  description: string,
): Promise<WorktreeCleanupResult> {
  // Gone before settling: nothing was inspected, so this is not "the task left no changes".
  if (!existsSync(worktree.path)) return { kind: "vanished", path: worktree.path };
  try {
    const status = await git(worktree.path, ["status", "--porcelain"], 10000);
    const currentSha = await git(worktree.path, ["rev-parse", "HEAD"], 5000);
    if (!status && currentSha === worktree.baseSha) {
      const removalError = await removeWorktree(repoCwd, worktree.path);
      return removalError ? { kind: "kept", path: worktree.path, error: `the worktree could not be removed: ${removalError}` } : { kind: "clean" };
    }

    if (status) {
      await git(worktree.path, ["add", "-A"], 10000);
      // The preservation commit is local-only and never pushed, so a pre-commit
      // hook must not be able to strand the task's work.
      await git(worktree.path, ["commit", "--no-verify", "-m", `pi-agent: ${description.slice(0, 200)}`], 10000);
    }
    // An earlier task may already own the name; never move a branch that exists.
    let branch = worktree.branch;
    try {
      await git(worktree.path, ["branch", branch], 5000);
    } catch {
      branch = `${worktree.branch}-${Date.now()}`;
      await git(worktree.path, ["branch", branch], 5000);
    }
    // The branch holds the work from here on, so a failed removal costs only disk.
    const mergeCommand = `git merge ${branch}`;
    const removalError = await removeWorktree(repoCwd, worktree.path);
    return removalError
      ? { kind: "kept", path: worktree.path, error: `the worktree could not be removed: ${removalError}`, branch, mergeCommand }
      : { kind: "branch", branch, mergeCommand };
  } catch (error) {
    // Deleting a worktree whose work could not be preserved would destroy it.
    // A directory left in the temp directory is recoverable; lost work is not.
    return { kind: "kept", path: worktree.path, error: `the task's work could not be preserved on a branch: ${(error as Error).message}` };
  }
}

/** The sentence a settled run's output ends with: where the task's work ended up. */
export function describeWorktreeOutcome(result: WorktreeCleanupResult): string {
  switch (result.kind) {
    case "clean":
      return "Worktree removed; the task left no changes.";
    case "vanished":
      return `The worktree was already gone from ${result.path}, so its changes were never inspected; check \`git branch --list 'pi-agent-*'\` before assuming it left none.`;
    case "branch":
      return `Worktree removed. The task's work is on branch \`${result.branch}\`; land it with \`${result.mergeCommand}\`.`;
    case "kept": {
      const landed = result.branch ? ` The task's work is on branch \`${result.branch}\`; land it with \`${result.mergeCommand}\`.` : "";
      return `Worktree kept at ${result.path}: ${result.error}${landed}`;
    }
  }
}

/**
 * Removes a worktree nothing has run in yet, when a launch fails after creating
 * it. Returns undefined once it is gone, or why it could not be removed.
 */
export async function discardWorktree(repoCwd: string, worktreePath: string): Promise<string | undefined> {
  return removeWorktree(repoCwd, worktreePath);
}

/**
 * Drops the administrative entries of worktrees whose directory is gone, which a
 * crashed process leaves behind. A worktree that is still on disk is left alone.
 */
export async function pruneWorktrees(repoCwd: string): Promise<void> {
  await git(repoCwd, ["worktree", "prune"], 5000).catch(() => undefined);
}

/** Force-removes a worktree; returns undefined once it is gone, or why it could not be removed. */
async function removeWorktree(repoCwd: string, worktreePath: string): Promise<string | undefined> {
  try {
    await git(repoCwd, ["worktree", "remove", "--force", worktreePath], 10000);
    return undefined;
  } catch (error) {
    // A directory that is already gone leaves an administrative entry behind; prune clears it.
    await pruneWorktrees(repoCwd);
    return existsSync(worktreePath) ? (error as Error).message : undefined;
  }
}

/** A worktree a previous process left on disk, with the repository that administers it. */
export interface OrphanedWorktree {
  path: string;
  repo: string;
}

/**
 * Worktrees a crash left behind, discovered from the disk instead of from this process's
 * memory: `/reload` and a restart both empty the in-memory repo set, so the shutdown prune
 * never runs for them. A linked worktree's `.git` is a file naming the repository that owns
 * it, which is the only durable link back.
 */
export function findOrphanedWorktrees(root = tmpdir()): OrphanedWorktree[] {
  const found: OrphanedWorktree[] = [];
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return found;
  }
  for (const name of names) {
    if (!name.startsWith("pi-agent-")) continue;
    const path = join(root, name);
    let pointer: string;
    try {
      pointer = readFileSync(join(path, ".git"), "utf8");
    } catch {
      continue;
    }
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(pointer);
    if (!match) continue;
    // A gitdir can be absolute on Windows too ("C:/..." or "C:\\..."), and join() on Windows
    // produces backslashes for relative paths; normalize separators before parsing.
    const admin = (isAbsolute(match[1]!) ? match[1]! : join(path, match[1]!)).replaceAll("\\", "/");
    const marker = "/worktrees/";
    const index = admin.lastIndexOf(marker);
    if (index < 0) continue;
    const gitdir = admin.slice(0, index);
    if (!gitdir.endsWith("/.git")) continue;
    found.push({ path, repo: normalize(dirname(gitdir)) });
  }
  return found;
}

/**
 * Reports worktrees a crash left behind and clears the administrative entries that no longer
 * have a directory. It never removes a directory: ADR 0005 and GLOSSARY's *Isolated Worktree*
 * both say a worktree a killed process left behind stays on disk for inspection, and another
 * Pi process may own it. Discovery is the part that was missing — `/reload` and a restart both
 * empty the in-memory repo set, so the shutdown prune never ran for these.
 */
export async function sweepOrphanedWorktrees(root = tmpdir()): Promise<OrphanedWorktree[]> {
  const orphaned = findOrphanedWorktrees(root);
  // A repository whose every worktree directory is gone cannot be found from disk, and its
  // administrative entries then live forever. Each repository this extension has used leaves one
  // marker, one file per repository so concurrent processes never overwrite each other.
  const repos = new Set(orphaned.map((item) => item.repo));
  let markers: string[] = [];
  try {
    markers = readdirSync(root).filter((name) => name.startsWith(REPO_MARKER_PREFIX) && name.endsWith(".json"));
  } catch {
    markers = [];
  }
  for (const name of markers) {
    const marker = join(root, name);
    let repo: string | undefined;
    try {
      repo = (JSON.parse(readFileSync(marker, "utf8")) as { repo?: string }).repo;
    } catch {
      repo = undefined;
    }
    // A marker for a repository that is gone, or a broken one, is just litter.
    if (!repo || !existsSync(join(repo, ".git"))) {
      try {
        unlinkSync(marker);
      } catch {
        // Read-only store: it will be retried on the next sweep.
      }
      continue;
    }
    repos.add(repo);
  }
  for (const repo of repos) await pruneWorktrees(repo);
  return orphaned;
}

const REPO_MARKER_PREFIX = "pi-agent-repo-";

/** Records a repository this extension made a worktree in, so a later process can prune it. */
export function rememberWorktreeRepo(repo: string, root = tmpdir()): void {
  const digest = createHash("sha256").update(repo).digest("hex").slice(0, 16);
  try {
    writeFileSync(join(root, `${REPO_MARKER_PREFIX}${digest}.json`), JSON.stringify({ repo }), { mode: 0o600 });
  } catch {
    // A marker is an optimisation for a later prune, never a reason to fail a launch.
  }
}
