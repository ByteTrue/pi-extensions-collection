import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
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

/** Tracks repositories whose worktree administrative entries need pruning on shutdown. */
export interface WorktreeRepoTracker {
  track(repo: string): void;
  prune(): Promise<void>;
}

/** Creates an isolated worktree repository tracker so pruning one instance never clears another. */
export function createWorktreeRepoTracker(): WorktreeRepoTracker {
  const repos = new Set<string>();
  return {
    track(repo: string): void {
      repos.add(repo);
    },
    async prune(): Promise<void> {
      const snapshot = Array.from(repos);
      repos.clear();
      for (const repo of snapshot) await pruneWorktrees(repo);
    },
  };
}

/** Optional root override for **Isolated Worktree** directories and markers; defaults dynamically to `tmpdir()`. */
export interface WorktreeRootOptions {
  worktreeRoot?: string;
  /** Optional per-coordinator repository tracker; defaults to the process default tracker. */
  repoTracker?: WorktreeRepoTracker;
}

function resolveWorktreeRoot(rootOrOptions?: string | WorktreeRootOptions): string {
  if (typeof rootOrOptions === "string") return rootOrOptions;
  return rootOrOptions?.worktreeRoot ?? tmpdir();
}

const defaultWorktreeRepoTracker = createWorktreeRepoTracker();

/** Records a repository for active shutdown pruning (`pruneTrackedWorktrees`). */
export function trackWorktreeRepo(repo: string): void {
  defaultWorktreeRepoTracker.track(repo);
}

/** Prunes stale worktree administrative entries for all repositories tracked in the default tracker. */
export async function pruneTrackedWorktrees(): Promise<void> {
  await defaultWorktreeRepoTracker.prune();
}

/**
 * Creates a detached worktree at the parent session's HEAD for one Subagent Task.
 * Isolation is a strict guarantee: anything that prevents the worktree from
 * existing throws, and the caller must fail the task rather than run unisolated.
 */
export async function createWorktree(
  cwd: string,
  taskId: string,
  options?: WorktreeRootOptions,
): Promise<WorktreeInfo> {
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

  const root = resolveWorktreeRoot(options);
  const branch = `pi-agent-${taskId}`;
  const path = join(root, `pi-agent-${taskId}-${randomUUID().slice(0, 8)}`);
  try {
    await git(cwd, ["worktree", "add", "--detach", path, "HEAD"], 30000);
  } catch (error) {
    // A failed add can leave an administrative entry behind.
    await pruneWorktrees(cwd);
    throw new Error(`isolation: could not create a worktree for "${cwd}": ${(error as Error).message}`);
  }
  // Track in memory for shutdown pruning and persist a marker so a later sweep can
  // prune entries whose directory is already gone.
  (options?.repoTracker ?? defaultWorktreeRepoTracker).track(cwd);
  rememberWorktreeRepo(cwd, root);
  const admin = linkedWorktreeAdminDir(path);
  if (admin) {
    try {
      markOwner(path, admin);
    } catch (error) {
      console.warn(`Cannot mark active worktree ${path}: ${(error as Error).message}`);
    }
  }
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
  if (!existsSync(worktree.path)) {
    releaseOwner(worktree.path);
    return { kind: "vanished", path: worktree.path };
  }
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
  } finally {
    releaseOwner(worktree.path);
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
  try {
    return await removeWorktree(repoCwd, worktreePath);
  } finally {
    releaseOwner(worktreePath);
  }
}

/**
 * Drops the administrative entries of worktrees whose directory is gone, which a
 * crashed process leaves behind. A worktree that is still on disk is left alone.
 */
export async function pruneWorktrees(repoCwd: string): Promise<void> {
  await git(repoCwd, ["worktree", "prune"], 5000).catch(() => undefined);
}

function linkedWorktreeAdminDir(path: string): string | undefined {
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/.exec(readFileSync(join(path, ".git"), "utf8"))?.[1];
    if (pointer) return normalize(isAbsolute(pointer) ? pointer : join(path, pointer));
  } catch {
    // Not a linked checkout, or already removed.
  }
  return undefined;
}

// Only a running task renews its lease. A recycled PID alone cannot keep it alive.
const heartbeats = new Map<string, { timer: NodeJS.Timeout; marker: string }>();
const HEARTBEAT_MS = 30_000;
const OWNER_MARKER_NAME = "pi-owner";
function markOwner(path: string, admin: string): void {
  const marker = join(admin, OWNER_MARKER_NAME);
  writeFileSync(marker, String(process.pid), { flag: "wx", mode: 0o600 });
  const timer = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(marker, now, now);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") releaseOwner(path);
      else console.warn(`Cannot renew worktree owner: ${(error as Error).message}`);
    }
  }, HEARTBEAT_MS);
  heartbeats.set(path, { timer: timer.unref(), marker });
}

function releaseOwner(path: string): void {
  const owner = heartbeats.get(path);
  if (!owner) return;
  clearInterval(owner.timer);
  heartbeats.delete(path);
  removeMarker(owner.marker);
}

function removeMarker(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn(`Cannot remove marker ${path}: ${(error as Error).message}`);
  }
}

// Written only after preservation (or before a child ever ran). The sibling survives
// partial Git removal, including loss of .git. Never take a deletion path from JSON.
const PENDING_SUFFIX = ".pi-removal.json";
const REPORTED_SUFFIX = ".pi-reported";
const REMINDER_LOCK_SUFFIX = ".pi-reported.lock";
const REMOVAL_LOCK_SUFFIX = ".pi-removal.lock";
declare const contentFingerprintBrand: unique symbol;
type ContentFingerprint = string & { readonly [contentFingerprintBrand]: true };
interface RemovalRecord { repo: string; admin: string; identity: string; contentFingerprint?: ContentFingerprint }
type ContentEntryKind = "directory" | "file" | "link";
interface ContentEntryObservation { path: string; metadata: string; kind: ContentEntryKind }

function repositoryForAdmin(admin: string, path?: string): string | undefined {
  const worktrees = dirname(admin);
  const gitDir = dirname(worktrees);
  if (basename(worktrees) !== "worktrees" || basename(gitDir) !== ".git" || !isAbsolute(admin)) return;
  if (path && basename(admin) !== basename(path)) return;
  return dirname(gitDir);
}

function directoryIdentity(path: string): string | undefined {
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (stat?.isDirectory() && stat.ino !== 0n) return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
    return undefined;
  } catch {
    return undefined;
  }
}

function directoryPresence(path: string): "present" | "missing" | "unknown" {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) ? "present" : "missing";
  } catch {
    return "unknown";
  }
}

function contentEntryKind(stat: BigIntStats): ContentEntryKind | undefined {
  if (stat.isDirectory()) return "directory";
  if (stat.isSymbolicLink()) return "link";
  if (stat.isFile()) return "file";
  return undefined;
}

function contentEntryMetadata(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join(":");
}

function matchesRemovalDirectory(path: string, record: RemovalRecord): boolean {
  return directoryIdentity(path) === record.identity;
}

function journalOwnerPath(path: string): string {
  const name = basename(path);
  const base = name.replace(/(?:\.pi-removing-[0-9a-f]{8})+$/i, "");
  return base === name ? path : join(dirname(path), base);
}

function restoreQuarantinedWorktree(path: string, journalOwner: string): string {
  if (path === journalOwner || !existsSync(path) || existsSync(journalOwner)) return path;
  try {
    renameSync(path, journalOwner);
    return journalOwner;
  } catch (error) {
    console.warn(`Cannot restore quarantined worktree ${path}: ${(error as Error).message}`);
    return path;
  }
}

function findQuarantinedWorktree(root: string, journalOwner: string, record: RemovalRecord): string | undefined {
  for (const name of readdirSync(root)) {
    const candidate = join(root, name);
    if (candidate !== journalOwner && journalOwnerPath(candidate) === journalOwner &&
        matchesRemovalDirectory(candidate, record)) return candidate;
  }
  return undefined;
}

function acquireRemovalLease(journalOwner: string): boolean {
  const lock = journalOwner + REMOVAL_LOCK_SUFFIX;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        console.warn(`Cannot lock worktree removal ${journalOwner}: ${(error as Error).message}`);
        return false;
      }
      try {
        const owner = JSON.parse(readFileSync(lock, "utf8")) as { pid?: unknown };
        if (typeof owner.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
          try {
            process.kill(owner.pid, 0);
            return false;
          } catch (probeError) {
            if ((probeError as NodeJS.ErrnoException).code === "EPERM") return false;
          }
        }
      } catch {
        // A malformed or unreadable lock cannot establish a live owner.
      }
      removeMarker(lock);
      if (existsSync(lock)) return false;
    }
  }
  return false;
}

function removalLeaseActive(journalOwner: string): boolean {
  const lock = journalOwner + REMOVAL_LOCK_SUFFIX;
  if (!existsSync(lock)) return false;
  try {
    const owner = JSON.parse(readFileSync(lock, "utf8")) as { pid?: unknown };
    if (typeof owner.pid !== "number" || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) return false;
    try {
      process.kill(owner.pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "EPERM";
    }
  } catch {
    return false;
  }
}

/** Fingerprints a stable directory snapshot without following links. */
async function worktreeContentFingerprint(root: string): Promise<ContentFingerprint | undefined> {
  const hash = createHash("sha256");
  const observed: ContentEntryObservation[] = [];
  const visit = async (directory: string, relative: string): Promise<boolean> => {
    const entries = readdirSync(directory).sort();
    for (const name of entries) {
      // Git removes the linked-worktree pointer as part of a partial removal; it is not user content.
      if (!relative && name === ".git") continue;
      const path = join(directory, name);
      const childRelative = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!stat) return false;
      const kind = contentEntryKind(stat);
      if (!kind) return false;
      observed.push({ path, metadata: contentEntryMetadata(stat), kind });
      if (stat.isDirectory()) {
        hash.update(`d\0${childRelative}\0`);
        if (!(await visit(path, childRelative))) return false;
      } else if (stat.isSymbolicLink()) {
        const target = readlinkSync(path, "utf8");
        hash.update(`l\0${childRelative}\0${target.length}\0${target}\0`);
      } else if (stat.isFile()) {
        hash.update(`f\0${childRelative}\0${stat.size}\0`);
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        hash.update("\0");
      } else {
        return false;
      }
    }
    return true;
  };

  try {
    const rootStat = lstatSync(root, { bigint: true, throwIfNoEntry: false });
    if (!rootStat?.isDirectory()) return undefined;
    observed.push({ path: root, metadata: contentEntryMetadata(rootStat), kind: "directory" });
    if (!(await visit(root, ""))) return undefined;
    for (const before of observed) {
      const after = lstatSync(before.path, { bigint: true, throwIfNoEntry: false });
      if (!after || contentEntryMetadata(after) !== before.metadata || contentEntryKind(after) !== before.kind) {
        return undefined;
      }
    }
    return hash.digest("hex") as ContentFingerprint;
  } catch {
    return undefined;
  }
}

function parseContentFingerprint(value: unknown): ContentFingerprint | undefined {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)
    ? (value as ContentFingerprint)
    : undefined;
}

function pendingRemoval(path: string): RemovalRecord | undefined {
  if (!existsSync(path + PENDING_SUFFIX)) return;
  try {
    const record = JSON.parse(readFileSync(path + PENDING_SUFFIX, "utf8"));
    if (typeof record.repo === "string" && typeof record.admin === "string" && typeof record.identity === "string" &&
        repositoryForAdmin(record.admin, path) === record.repo) {
      const contentFingerprint = parseContentFingerprint(record.contentFingerprint);
      return {
        repo: record.repo,
        admin: record.admin,
        identity: record.identity,
        ...(contentFingerprint ? { contentFingerprint } : {}),
      };
    }
  } catch {
    // A damaged journal cannot authorize cleanup.
  }
  return undefined;
}

function clearRemovalMarkers(path: string): void {
  removeMarker(path + PENDING_SUFFIX);
  clearReminderMarkers(path);
}

function clearReminderMarkers(path: string): void {
  removeMarker(path + REPORTED_SUFFIX);
  removeMarker(path + REMINDER_LOCK_SUFFIX);
}

async function finishRemoval(
  path: string,
  record: RemovalRecord,
  retries: number,
  journalOwner = journalOwnerPath(path),
): Promise<boolean> {
  if (!acquireRemovalLease(journalOwner)) return false;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        if (lstatSync(record.admin, { throwIfNoEntry: false }) || !(await isSafeRemovalCandidate(path, record))) return false;
        let quarantinePath: string;
        do {
          quarantinePath = `${path}.pi-removing-${randomUUID().slice(0, 8)}`;
        } while (existsSync(quarantinePath));
        renameSync(path, quarantinePath);
        let removed = false;
        try {
          if (!(await isSafeRemovalCandidate(quarantinePath, record))) return false;
          if (readdirSync(quarantinePath).length === 0) {
            await rmdir(quarantinePath);
          } else {
            await rm(quarantinePath, { recursive: true, maxRetries: retries, retryDelay: 100 });
          }
          removed = !existsSync(quarantinePath);
          if (!removed) return false;
        } finally {
          if (!removed && existsSync(quarantinePath) && !existsSync(path)) {
            try {
              renameSync(quarantinePath, path);
            } catch (error) {
              // A failed restore leaves the journal beside a discoverable quarantine directory.
              console.warn(`Cannot restore quarantined worktree ${quarantinePath}: ${(error as Error).message}`);
            }
          }
        }
        clearRemovalMarkers(journalOwner);
        return true;
      } catch (error) {
        if (attempt >= retries || !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
        await delay(100 * (attempt + 1));
      }
    }
  } finally {
    removeMarker(journalOwner + REMOVAL_LOCK_SUFFIX);
  }
}

async function isSafeRemovalCandidate(path: string, record: RemovalRecord): Promise<boolean> {
  if (!matchesRemovalDirectory(path, record)) return false;
  if (readdirSync(path).length === 0) return true;
  if (!record.contentFingerprint) return false;
  return (await worktreeContentFingerprint(path)) === record.contentFingerprint && matchesRemovalDirectory(path, record);
}

async function removeWorktree(repoCwd: string, worktreePath: string): Promise<string | undefined> {
  const admin = linkedWorktreeAdminDir(worktreePath);
  const repo = admin && repositoryForAdmin(admin, worktreePath);
  const existing = pendingRemoval(worktreePath);
  const identity = directoryIdentity(worktreePath);
  let recorded: RemovalRecord | undefined =
    existing && identity && matchesRemovalDirectory(worktreePath, existing) &&
      (!admin || !repo || (existing.repo === repo && existing.admin === admin))
      ? existing
      : undefined;
  if (!recorded && admin && repo && identity && !existing) {
    try {
      const contentFingerprint = await worktreeContentFingerprint(worktreePath);
      const record = {
        repo,
        admin,
        identity,
        ...(contentFingerprint ? { contentFingerprint } : {}),
      };
      writeFileSync(worktreePath + PENDING_SUFFIX, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      recorded = record;
    } catch (error) {
      console.warn(`Cannot journal removal of ${worktreePath}: ${(error as Error).message}`);
    }
  }
  let failure = "Git left the directory on disk";
  try {
    await git(repoCwd, ["worktree", "remove", "--force", worktreePath], 10000);
  } catch (error) {
    failure = (error as Error).message;
    await pruneWorktrees(repoCwd);
  }
  if (!existsSync(worktreePath)) {
    if (recorded || existing) clearRemovalMarkers(worktreePath);
    return undefined;
  }
  if (recorded && await finishRemoval(worktreePath, recorded, 5)) return undefined;
  return failure;
}

/** A worktree a previous process left on disk, with the repository that administers it. */
export interface OrphanedWorktree {
  path: string;
  repo: string;
}

/**
 * Worktrees a crash left behind, discovered from the disk instead of from this process's
 * memory: `/reload` and a restart both empty the in-memory repo set, so the shutdown prune
 * never runs for them. A pending removal can outlive the .git pointer.
 */
export function findOrphanedWorktrees(rootOrOptions?: string | WorktreeRootOptions): OrphanedWorktree[] {
  const root = resolveWorktreeRoot(rootOrOptions);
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
    const journalOwner = journalOwnerPath(path);
    if (journalOwner !== path) {
      const record = pendingRemoval(journalOwner);
      if (record) {
        found.push({ path, repo: record.repo });
        continue;
      }
    }
    const admin = linkedWorktreeAdminDir(path);
    if (!admin) {
      const record = pendingRemoval(path);
      if (record) found.push({ path, repo: record.repo });
      continue;
    }
    const repo = repositoryForAdmin(admin);
    if (repo) found.push({ path, repo });
  }
  return found;
}

/**
 * Only finish an already-requested Git removal after its registration is gone.
 * Non-empty residue also needs the content fingerprint captured after Git's removal attempt.
 */
export async function sweepOrphanedWorktrees(rootOrOptions?: string | WorktreeRootOptions): Promise<OrphanedWorktree[]> {
  const root = resolveWorktreeRoot(rootOrOptions);
  const orphaned = findOrphanedWorktrees(root);
  // A repository whose every worktree directory is gone cannot be found from disk, and its
  // administrative entries then live forever. Each repository this extension has used leaves one
  // marker, one file per repository so concurrent processes never overwrite each other.
  const repos = new Set(orphaned.filter(item => linkedWorktreeAdminDir(item.path)).map(item => item.repo));
  let markers: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(root);
    for (const name of names) {
      const suffix = [PENDING_SUFFIX, REPORTED_SUFFIX, REMINDER_LOCK_SUFFIX, REMOVAL_LOCK_SUFFIX].find(ext => name.endsWith(ext));
      if (suffix) {
        const stem = name.slice(0, -suffix.length);
        const path = join(root, stem);
        const hasQuarantine = names.some((candidate) => {
          const candidatePath = join(root, candidate);
          return candidate !== stem && journalOwnerPath(candidatePath) === path && existsSync(candidatePath);
        });
        if (stem.startsWith("pi-agent-") && !existsSync(path) && !hasQuarantine) removeMarker(join(root, name));
      } else if (name.startsWith(REPO_MARKER_PREFIX) && name.endsWith(".json")) {
        markers.push(name);
      }
    }
  } catch {
    markers = [];
    names = [];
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
  const reports: OrphanedWorktree[] = [];
  for (const item of orphaned) {
    const journalOwner = journalOwnerPath(item.path);
    const pending = pendingRemoval(journalOwner);
    let candidatePath = item.path;
    if (pending && removalLeaseActive(journalOwner)) {
      candidatePath = findQuarantinedWorktree(root, journalOwner, pending) ?? candidatePath;
      reports.push({ path: candidatePath, repo: item.repo });
      continue;
    }
    if (pending) {
      if (!matchesRemovalDirectory(candidatePath, pending)) {
        if (journalOwner === item.path) {
          const presence = directoryPresence(candidatePath);
          if (presence === "present") {
            clearRemovalMarkers(journalOwner);
            if (!linkedWorktreeAdminDir(candidatePath)) continue;
          } else if (presence === "missing") {
            candidatePath = findQuarantinedWorktree(root, journalOwner, pending) ?? candidatePath;
            if (candidatePath === item.path) {
              clearRemovalMarkers(journalOwner);
              continue;
            }
          }
        }
      } else {
        if (await finishRemoval(candidatePath, pending, 1, journalOwner)) continue;
        if (!matchesRemovalDirectory(candidatePath, pending) && journalOwner === item.path) {
          const presence = directoryPresence(candidatePath);
          if (presence === "present") {
            clearRemovalMarkers(journalOwner);
            if (!linkedWorktreeAdminDir(candidatePath)) continue;
          } else if (presence === "missing") {
            candidatePath = findQuarantinedWorktree(root, journalOwner, pending) ?? candidatePath;
            if (candidatePath === item.path) {
              clearRemovalMarkers(journalOwner);
              continue;
            }
          }
        }
      }
    }
    const reportPath = restoreQuarantinedWorktree(candidatePath, journalOwner);
    if (!isReportable(reportPath)) continue;
    clearReminderMarkers(journalOwner);
    // Marker cleanup can race with a concurrent task exit or another process removing the directory.
    if (!isReportable(reportPath)) continue;
    reports.push({ path: reportPath, repo: item.repo });
  }
  return reports;
}

function isReportable(path: string): boolean {
  return directoryPresence(path) !== "missing" && !hasLiveOwner(path);
}

function hasLiveOwner(path: string): boolean {
  const admin = linkedWorktreeAdminDir(path);
  if (!admin) return false;
  try {
    const marker = join(admin, OWNER_MARKER_NAME);
    const pid = Number(readFileSync(marker, "utf8"));
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    if (Date.now() - lstatSync(marker).mtimeMs > 3 * HEARTBEAT_MS) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const REPO_MARKER_PREFIX = "pi-agent-repo-";

/** Records a repository this extension made a worktree in, so a later process can prune it. */
export function rememberWorktreeRepo(repo: string, rootOrOptions?: string | WorktreeRootOptions): void {
  const root = resolveWorktreeRoot(rootOrOptions);
  const digest = createHash("sha256").update(repo).digest("hex").slice(0, 16);
  try {
    writeFileSync(join(root, `${REPO_MARKER_PREFIX}${digest}.json`), JSON.stringify({ repo }), { mode: 0o600 });
  } catch {
    // A marker is an optimisation for a later prune, never a reason to fail a launch.
  }
}
