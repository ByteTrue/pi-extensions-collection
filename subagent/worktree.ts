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
declare const contentFingerprintBrand: unique symbol;
type ContentFingerprint = string & { readonly [contentFingerprintBrand]: true };
interface RemovalRecord { repo: string; admin: string; identity: string; contentFingerprint?: ContentFingerprint }

function repositoryForAdmin(admin: string, path?: string): string | undefined {
  const worktrees = dirname(admin);
  const gitDir = dirname(worktrees);
  if (basename(worktrees) !== "worktrees" || basename(gitDir) !== ".git" || !isAbsolute(admin)) return;
  if (path && basename(admin) !== basename(path)) return;
  return dirname(gitDir);
}

function directoryIdentity(path: string): string | undefined {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat?.isDirectory() && stat.ino !== 0n) return [stat.dev, stat.ino, stat.birthtimeNs].join(":");
  return undefined;
}

function matchesRemovalDirectory(path: string, record: RemovalRecord): boolean {
  return directoryIdentity(path) === record.identity;
}

function removalMarkerPath(path: string): string {
  const name = basename(path);
  const base = name.replace(/(?:\.pi-removing-[0-9a-f]{8})+$/i, "");
  return base === name ? path : join(dirname(path), base);
}

function restoreQuarantinedWorktree(path: string, markerPath: string): string {
  if (path === markerPath || !existsSync(path) || existsSync(markerPath)) return path;
  try {
    renameSync(path, markerPath);
    return markerPath;
  } catch {
    return path;
  }
}

/** Fingerprints a stable directory snapshot without following links. */
async function worktreeContentFingerprint(root: string): Promise<ContentFingerprint | undefined> {
  const hash = createHash("sha256");
  const observed: Array<{
    path: string;
    dev: bigint;
    ino: bigint;
    mode: bigint;
    size: bigint;
    birthtimeNs: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    kind: "directory" | "file" | "link";
  }> = [];
  const visit = async (directory: string, relative: string): Promise<boolean> => {
    const entries = readdirSync(directory).sort();
    for (const name of entries) {
      const path = join(directory, name);
      const childRelative = relative ? `${relative}/${name}` : name;
      const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!stat) return false;
      const kind = stat.isDirectory() ? "directory" : stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : undefined;
      if (!kind) return false;
      observed.push({
        path,
        dev: stat.dev,
        ino: stat.ino,
        mode: stat.mode,
        size: stat.size,
        birthtimeNs: stat.birthtimeNs,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        kind,
      });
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
    observed.push({
      path: root,
      dev: rootStat.dev,
      ino: rootStat.ino,
      mode: rootStat.mode,
      size: rootStat.size,
      birthtimeNs: rootStat.birthtimeNs,
      mtimeNs: rootStat.mtimeNs,
      ctimeNs: rootStat.ctimeNs,
      kind: "directory",
    });
    if (!(await visit(root, ""))) return undefined;
    for (const before of observed) {
      const after = lstatSync(before.path, { bigint: true, throwIfNoEntry: false });
      if (!after || after.dev !== before.dev || after.ino !== before.ino || after.mode !== before.mode ||
          after.size !== before.size || after.birthtimeNs !== before.birthtimeNs || after.mtimeNs !== before.mtimeNs ||
          after.ctimeNs !== before.ctimeNs ||
          (after.isDirectory() ? "directory" : after.isSymbolicLink() ? "link" : after.isFile() ? "file" : undefined) !== before.kind) {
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
  markerPath = removalMarkerPath(path),
): Promise<boolean> {
  for (let attempt = 0; ; attempt++) {
    try {
      if (lstatSync(record.admin, { throwIfNoEntry: false }) || !matchesRemovalDirectory(path, record)) return false;
      const empty = readdirSync(path).length === 0;
      if (!empty && (!record.contentFingerprint || (await worktreeContentFingerprint(path)) !== record.contentFingerprint)) {
        return false;
      }
      let quarantinePath: string;
      do {
        quarantinePath = `${path}.pi-removing-${randomUUID().slice(0, 8)}`;
      } while (existsSync(quarantinePath));
      renameSync(path, quarantinePath);
      let removed = false;
      try {
        const quarantineEmpty = readdirSync(quarantinePath).length === 0;
        if (quarantineEmpty) {
          if (!matchesRemovalDirectory(quarantinePath, record)) return false;
          await rmdir(quarantinePath);
        } else {
          const fingerprint = record.contentFingerprint && await worktreeContentFingerprint(quarantinePath);
          if (!fingerprint || fingerprint !== record.contentFingerprint ||
              !matchesRemovalDirectory(quarantinePath, record)) return false;
          await rm(quarantinePath, { recursive: true, maxRetries: retries, retryDelay: 100 });
        }
        removed = !existsSync(quarantinePath);
        if (!removed) return false;
      } finally {
        if (!removed && existsSync(quarantinePath) && !existsSync(path)) {
          try {
            renameSync(quarantinePath, path);
          } catch {
            // A failed restore leaves the journal beside a discoverable quarantine directory.
          }
        }
      }
      clearRemovalMarkers(markerPath);
      return true;
    } catch (error) {
      if (attempt >= retries || !["EBUSY", "EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      await delay(100 * (attempt + 1));
    }
  }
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
  let createdRecord = false;
  if (!recorded && admin && repo && identity && !existing) {
    try {
      const record = { repo, admin, identity };
      writeFileSync(worktreePath + PENDING_SUFFIX, JSON.stringify(record), { flag: "wx", mode: 0o600 });
      recorded = record;
      createdRecord = true;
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
  if (recorded && createdRecord && matchesRemovalDirectory(worktreePath, recorded)) {
    const contentFingerprint = await worktreeContentFingerprint(worktreePath);
    if (contentFingerprint) {
      const updated = { ...recorded, contentFingerprint };
      try {
        writeFileSync(worktreePath + PENDING_SUFFIX, JSON.stringify(updated), { mode: 0o600 });
        recorded = updated;
      } catch (error) {
        console.warn(`Cannot fingerprint removal residue ${worktreePath}: ${(error as Error).message}`);
      }
    }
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
    const markerPath = removalMarkerPath(path);
    if (markerPath !== path) {
      const record = pendingRemoval(markerPath);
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
      const suffix = [PENDING_SUFFIX, REPORTED_SUFFIX, REMINDER_LOCK_SUFFIX].find(ext => name.endsWith(ext));
      if (suffix) {
        const stem = name.slice(0, -suffix.length);
        const path = join(root, stem);
        const hasQuarantine = names.some((candidate) => {
          const candidatePath = join(root, candidate);
          return candidate !== stem && removalMarkerPath(candidatePath) === path && existsSync(candidatePath);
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
    const markerPath = removalMarkerPath(item.path);
    const pending = pendingRemoval(markerPath);
    if (pending) {
      if (!matchesRemovalDirectory(item.path, pending)) {
        if (markerPath === item.path) {
          clearRemovalMarkers(markerPath);
          if (!linkedWorktreeAdminDir(item.path)) continue;
        }
      } else {
        if (await finishRemoval(item.path, pending, 1, markerPath)) continue;
        if (!matchesRemovalDirectory(item.path, pending) && markerPath === item.path) {
          clearRemovalMarkers(markerPath);
          if (!linkedWorktreeAdminDir(item.path)) continue;
        }
      }
    }
    const reportPath = restoreQuarantinedWorktree(item.path, markerPath);
    if (!existsSync(reportPath) || hasLiveOwner(reportPath)) continue;
    clearReminderMarkers(markerPath);
    if (!existsSync(reportPath) || hasLiveOwner(reportPath)) continue;
    reports.push({ path: reportPath, repo: item.repo });
  }
  return reports;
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
