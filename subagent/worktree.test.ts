import { afterEach, describe, it, expect, vi } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, symlinkSync, unlinkSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { cleanupWorktree, createWorktree, DEFAULT_CLEANUP_PERIOD_DAYS, describeWorktreeOutcome, discardWorktree, findOrphanedWorktrees, pruneTrackedWorktrees, pruneWorktrees, rememberWorktreeRepo, resolveCleanupPeriodDays, sweepOrphanedWorktrees, trackWorktreeRepo, worktreeWorkPath, type WorktreeCleanupResult, type WorktreeInfo } from "./worktree.js";
import { gitSync, makeRepo } from "./test-helpers/git-repo.js";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    createReadStream: vi.fn(fs.createReadStream),
    linkSync: vi.fn(fs.linkSync),
    lstatSync: vi.fn(fs.lstatSync),
    readFileSync: vi.fn(fs.readFileSync),
    readdirSync: vi.fn(fs.readdirSync),
    renameSync: vi.fn(fs.renameSync),
    utimesSync: vi.fn(fs.utimesSync),
    unlinkSync: vi.fn(fs.unlinkSync),
    writeFileSync: vi.fn(fs.writeFileSync),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rmdir: vi.fn(fs.rmdir) };
});

/** Removes a temporary directory, retrying transient Windows file locks. */
function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Ages a residue directory and its removal journal together for cleanup-period tests. */
function ageResidue(path: string, when: Date): void {
  utimesSync(path, when, when);
  const journal = path + ".pi-removal.json";
  if (existsSync(journal)) utimesSync(journal, when, when);
}

const worktreeRoots: string[] = [];

function makeWorktreeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-worktree-root-"));
  worktreeRoots.push(root);
  return root;
}

async function makeLockedWorktree(taskId: string): Promise<{
  repo: string;
  root: string;
  info: WorktreeInfo;
  admin: string;
}> {
  const repo = makeRepo();
  const root = makeWorktreeRoot();
  const info = await createWorktree(repo, taskId, { worktreeRoot: root });
  const admin = gitSync(info.path, "rev-parse", "--absolute-git-dir");
  gitSync(repo, "worktree", "lock", info.path);
  return { repo, root, info, admin };
}

async function expectKeptCleanup(repo: string, info: WorktreeInfo): Promise<void> {
  const result = await cleanupWorktree(repo, info, "locked");
  if (result.kind !== "kept") throw new Error(`expected a kept worktree, got ${JSON.stringify(result)}`);
}

afterEach(() => {
  for (const root of worktreeRoots.splice(0)) removeDir(root);
});

/** Asserts that settling preserved the work on a branch, and narrows the result to that case. */
function expectBranch(result: WorktreeCleanupResult): Extract<WorktreeCleanupResult, { kind: "branch" }> {
  if (result.kind !== "branch") throw new Error(`expected the work to be preserved on a branch, got ${JSON.stringify(result)}`);
  return result;
}

describe("createWorktree", () => {
  it("refuses to isolate a directory that is not a git repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
    try {
      await expect(createWorktree(dir, "sub_000000000000", { worktreeRoot: makeWorktreeRoot() })).rejects.toThrow(/not a git repository/i);
    } finally {
      removeDir(dir);
    }
  });

  it("refuses a repository that has no commits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
    try {
      gitSync(dir, "init", "-q");
      await expect(createWorktree(dir, "sub_000000000000", { worktreeRoot: makeWorktreeRoot() })).rejects.toThrow(/no commits/i);
    } finally {
      removeDir(dir);
    }
  });

  it("creates a detached worktree at HEAD and maps the parent's subdirectory into it", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "packages", "api"), { recursive: true });
    const root = makeWorktreeRoot();
    let info: WorktreeInfo | undefined;
    try {
      info = await createWorktree(join(repo, "packages", "api"), "sub_abc123", { worktreeRoot: root });
      const head = gitSync(repo, "rev-parse", "HEAD");

      expect(info.baseSha).toBe(head);
      expect(info.branch).toBe("pi-agent-sub_abc123");
      // The worktree lives inside the configured worktree root, named after the task.
      expect(dirname(info.path)).toBe(root);
      expect(basename(info.path)).toMatch(/^pi-agent-sub_abc123-[0-9a-f]{8}$/);
      // A package-scoped cwd stays scoped inside the copy.
      expect(info.workPath).toBe(join(info.path, "packages", "api"));

      // Detached at the base commit: the copy is on no branch.
      expect(gitSync(info.path, "rev-parse", "HEAD")).toBe(head);
      expect(gitSync(info.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
      // The parent's checkout is untouched and knows about the copy, under the copy's own directory name.
      expect(gitSync(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
    } finally {
      if (info) removeDir(info.path);
      removeDir(repo);
    }
  });
});

describe("cleanupPeriodDays setting", () => {
  it("defaults to 30 days and rejects values below 1 or of another type", () => {
    expect(DEFAULT_CLEANUP_PERIOD_DAYS).toBe(30);
    expect(resolveCleanupPeriodDays(undefined)).toBe(30);
    expect(resolveCleanupPeriodDays({})).toBe(30);
    expect(resolveCleanupPeriodDays({ cleanupPeriodDays: 1 })).toBe(1);
    expect(resolveCleanupPeriodDays({ cleanupPeriodDays: 7.5 })).toBe(7.5);
    for (const bad of [0, -1, Number.NaN, Infinity, "30", null, {}]) {
      expect(resolveCleanupPeriodDays({ cleanupPeriodDays: bad })).toBeUndefined();
    }
  });
});

describe("worktreeWorkPath", () => {
  it("maps the repository-relative prefix git reports into the worktree", () => {
    expect(worktreeWorkPath("/tmp/wt", "")).toBe("/tmp/wt");
    expect(worktreeWorkPath("/tmp/wt", "packages/api/")).toBe(join("/tmp/wt", "packages", "api"));
  });

  it("refuses a prefix that leaves the repository", () => {
    // Such a prefix would start the child in the main checkout, outside the worktree.
    expect(() => worktreeWorkPath("/tmp/wt", "..")).toThrow(/position of the working directory/);
    expect(() => worktreeWorkPath("/tmp/wt", "../../repo/")).toThrow(/position of the working directory/);
  });
});

describe("cleanupWorktree", () => {
  it("removes a worktree that holds no changes and leaves no branch", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_clean", { worktreeRoot: makeWorktreeRoot() });
    try {
      const result = await cleanupWorktree(repo, info, "clean run");

      expect(result).toEqual({ kind: "clean" });
      expect(existsSync(info.path)).toBe(false);
      expect(gitSync(repo, "branch", "--list", "pi-agent-sub_clean")).toBe("");
      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("pi-agent-sub_clean");
      // The parent's own branch never moved.
      expect(gitSync(repo, "rev-parse", "HEAD")).toBe(info.baseSha);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("removes a worktree whose gitignored node_modules is a directory link", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const target = mkdtempSync(join(tmpdir(), "subagent-link-target-"));
    try {
      writeFileSync(join(repo, ".gitignore"), "node_modules\n");
      gitSync(repo, "add", "-A");
      gitSync(repo, "commit", "-q", "-m", "ignore node_modules");
      const info = await createWorktree(repo, "sub_link_removal", { worktreeRoot: root });
      mkdirSync(join(target, "pkg"), { recursive: true });
      writeFileSync(join(target, "pkg", "index.js"), "export {};\n");
      symlinkSync(target, join(info.path, "node_modules"), process.platform === "win32" ? "junction" : "dir");
      expect(gitSync(info.path, "status", "--porcelain")).toBe("");

      await expect(cleanupWorktree(repo, info, "linked dependencies")).resolves.toEqual({ kind: "clean" });

      expect(existsSync(info.path)).toBe(false);
      expect(readFileSync(join(target, "pkg", "index.js"), "utf8")).toBe("export {};\n");
      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain(basename(info.path));
    } finally {
      removeDir(target);
      removeDir(root);
      removeDir(repo);
    }
  });

  it("says a worktree was already gone instead of claiming it held no changes", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_vanished", { worktreeRoot: makeWorktreeRoot() });
    try {
      // Something else removed it - another process, or a user tidying up.
      rmSync(info.path, { recursive: true, force: true });

      const result = await cleanupWorktree(repo, info, "vanished run");

      expect(result).toEqual({ kind: "vanished", path: info.path });
      // "Clean" would mean "the task left no changes", which nothing checked here.
      expect(describeWorktreeOutcome(result)).toContain("never inspected");
    } finally {
      removeDir(repo);
    }
  });

  it("preserves uncommitted changes on a branch, even when a pre-commit hook would reject them", async () => {
    const repo = makeRepo();
    // A hook that always fails must not be able to strand the task's work.
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const info = await createWorktree(repo, "sub_dirty", { worktreeRoot: makeWorktreeRoot() });
    try {
      writeFileSync(join(info.path, "README.md"), "changed\n");
      gitSync(info.path, "add", "README.md");
      writeFileSync(join(info.path, "feature.txt"), "new\n");

      const result = expectBranch(await cleanupWorktree(repo, info, "Add the feature"));

      expect(result.branch).toBe("pi-agent-sub_dirty");
      expect(result.mergeCommand).toBe("git merge pi-agent-sub_dirty");
      expect(existsSync(info.path)).toBe(false);

      // One preservation commit on top of the base holds the staged edit and the untracked file.
      expect(gitSync(repo, "rev-list", "--count", `${info.baseSha}..pi-agent-sub_dirty`)).toBe("1");
      expect(gitSync(repo, "show", "pi-agent-sub_dirty:README.md")).toBe("changed");
      expect(gitSync(repo, "show", "pi-agent-sub_dirty:feature.txt")).toBe("new");
      expect(gitSync(repo, "log", "-1", "--format=%s", "pi-agent-sub_dirty")).toBe("pi-agent: Add the feature");
      // The parent's checkout never moved and stays clean.
      expect(gitSync(repo, "rev-parse", "HEAD")).toBe(info.baseSha);
      expect(gitSync(repo, "status", "--porcelain")).toBe("");
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps the task's own commits on the branch without adding a preservation commit", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_committed", { worktreeRoot: makeWorktreeRoot() });
    try {
      writeFileSync(join(info.path, "feature.txt"), "done\n");
      gitSync(info.path, "add", "-A");
      gitSync(info.path, "commit", "-q", "-m", "feat: the task's own commit");
      const taskHead = gitSync(info.path, "rev-parse", "HEAD");

      const result = expectBranch(await cleanupWorktree(repo, info, "Add the feature"));

      expect(result.branch).toBe("pi-agent-sub_committed");
      expect(gitSync(repo, "rev-parse", "pi-agent-sub_committed")).toBe(taskHead);
      expect(gitSync(repo, "log", "-1", "--format=%s", "pi-agent-sub_committed")).toBe("feat: the task's own commit");
      expect(gitSync(repo, "rev-list", "--count", `${info.baseSha}..pi-agent-sub_committed`)).toBe("1");
      expect(existsSync(info.path)).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("lands on a suffixed branch when the task's branch name is already taken", async () => {
    const repo = makeRepo();
    gitSync(repo, "branch", "pi-agent-sub_taken");
    const info = await createWorktree(repo, "sub_taken", { worktreeRoot: makeWorktreeRoot() });
    try {
      writeFileSync(join(info.path, "feature.txt"), "new\n");

      const result = expectBranch(await cleanupWorktree(repo, info, "Second run"));

      expect(result.branch).toMatch(/^pi-agent-sub_taken-\d+$/);
      expect(result.mergeCommand).toBe(`git merge ${result.branch}`);
      expect(gitSync(repo, "show", `${result.branch}:feature.txt`)).toBe("new");
      // The branch that already held the name is untouched.
      expect(gitSync(repo, "rev-parse", "pi-agent-sub_taken")).toBe(info.baseSha);
      expect(existsSync(info.path)).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps the worktree and says why when the work cannot be preserved", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_noid", { worktreeRoot: makeWorktreeRoot() });
    // No commit identity anywhere, so the preservation commit cannot be created.
    gitSync(repo, "config", "--unset", "user.email");
    gitSync(repo, "config", "--unset", "user.name");
    gitSync(repo, "config", "user.useConfigOnly", "true");
    const emptyGlobal = join(repo, "empty-gitconfig");
    writeFileSync(emptyGlobal, "");
    const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
    const prevNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      writeFileSync(join(info.path, "feature.txt"), "new\n");

      const result = await cleanupWorktree(repo, info, "Add the feature");

      expect(result).toEqual({
        kind: "kept",
        path: info.path,
        error: expect.stringMatching(/could not be preserved/i),
      });
      // The work is still on disk and no branch claims it.
      expect(existsSync(join(info.path, "feature.txt"))).toBe(true);
      expect(gitSync(repo, "branch", "--list", "pi-agent-sub_noid")).toBe("");
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain("pi-agent-sub_noid");
    } finally {
      if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
      if (prevNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = prevNoSystem;
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps the worktree and still names the branch when git refuses to remove it", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_locked", { worktreeRoot: makeWorktreeRoot() });
    try {
      writeFileSync(join(info.path, "feature.txt"), "new\n");
      // A locked worktree can be read and committed to, but git will not remove it.
      gitSync(repo, "worktree", "lock", info.path);

      const result = await cleanupWorktree(repo, info, "Add the feature");

      expect(result).toEqual({
        kind: "kept",
        path: info.path,
        error: expect.stringMatching(/could not be removed/i),
        branch: "pi-agent-sub_locked",
        mergeCommand: "git merge pi-agent-sub_locked",
      });
      // The work is on the branch all the same, and the directory is where the result says.
      expect(gitSync(repo, "show", "pi-agent-sub_locked:feature.txt")).toBe("new");
      expect(existsSync(join(info.path, "feature.txt"))).toBe(true);
    } finally {
      try {
        gitSync(repo, "worktree", "unlock", info.path);
      } catch {}
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps a clean worktree and says so when git refuses to remove it", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_locked_clean", { worktreeRoot: makeWorktreeRoot() });
    try {
      gitSync(repo, "worktree", "lock", info.path);

      const result = await cleanupWorktree(repo, info, "Look around");

      expect(result).toEqual({
        kind: "kept",
        path: info.path,
        error: expect.stringMatching(/could not be removed/i),
      });
      expect(existsSync(info.path)).toBe(true);
      expect(gitSync(repo, "branch", "--list", "pi-agent-sub_locked_clean")).toBe("");
    } finally {
      try {
        gitSync(repo, "worktree", "unlock", info.path);
      } catch {}
      removeDir(info.path);
      removeDir(repo);
    }
  });
});

describe("pruneWorktrees", () => {
  it("drops the entry of a worktree whose directory is gone and leaves a live one alone", async () => {
    const repo = makeRepo();
    const gone = join(repo, "gone");
    const live = await createWorktree(repo, "sub_live", { worktreeRoot: makeWorktreeRoot() });
    try {
      // What a process that died between `git worktree add` and its cleanup leaves behind.
      gitSync(repo, "worktree", "add", "--detach", gone, "HEAD");
      rmSync(gone, { recursive: true, force: true });
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain("gone");

      await pruneWorktrees(repo);

      const listed = gitSync(repo, "worktree", "list", "--porcelain");
      expect(listed).not.toContain("gone");
      expect(listed).toContain("sub_live");
      expect(existsSync(live.path)).toBe(true);
    } finally {
      removeDir(live.path);
      removeDir(repo);
    }
  });

  it("does nothing outside a repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
    try {
      await expect(pruneWorktrees(dir)).resolves.toBeUndefined();
    } finally {
      removeDir(dir);
    }
  });
});

describe("describeWorktreeOutcome", () => {
  it("names the branch and the merge command when the work was preserved", () => {
    const line = describeWorktreeOutcome({ kind: "branch", branch: "pi-agent-sub_x", mergeCommand: "git merge pi-agent-sub_x" });
    expect(line).toBe("Worktree removed. The task's work is on branch `pi-agent-sub_x`; land it with `git merge pi-agent-sub_x`.");
  });

  it("says where a kept worktree is, why, and where the work went", () => {
    const line = describeWorktreeOutcome({
      kind: "kept",
      path: "/tmp/pi-agent-sub_x-1234abcd",
      error: "the worktree could not be removed: busy",
      branch: "pi-agent-sub_x",
      mergeCommand: "git merge pi-agent-sub_x",
    });
    expect(line).toBe(
      "Worktree kept at /tmp/pi-agent-sub_x-1234abcd: the worktree could not be removed: busy The task's work is on branch `pi-agent-sub_x`; land it with `git merge pi-agent-sub_x`.",
    );
  });

  it("reports a clean worktree as leaving nothing", () => {
    expect(describeWorktreeOutcome({ kind: "clean" })).toBe("Worktree removed; the task left no changes.");
  });
});

describe("repository markers", () => {
  it("prunes the dead admin entry of a repository whose worktree directory is gone", async () => {
    // With no directory left there is nothing for findOrphanedWorktrees to find, so the entry
    // used to survive every sweep. The marker is what remembers the repository.
    const repo = makeRepo();
    const root = mkdtempSync(join(tmpdir(), "pi-agent-markers-"));
    const info = await createWorktree(repo, "sub_pruned", { worktreeRoot: makeWorktreeRoot() });
    try {
      rmSync(info.path, { recursive: true, force: true });
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain("sub_pruned");
      rememberWorktreeRepo(repo, root);

      await sweepOrphanedWorktrees(root);

      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("sub_pruned");
    } finally {
      removeDir(root);
      removeDir(info.path);
      removeDir(repo);
    }
  });
});

describe("worktrees a crash left behind", () => {
  it("warns when writing ownership fails and still reports the directory", async () => {
    const repo = makeRepo();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const real = vi.mocked(writeFileSync).getMockImplementation()!;
    vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
      if (basename(String(path)) === "pi-owner") throw new Error("denied");
      real(path, data, options);
    });
    let info: WorktreeInfo | undefined;
    try {
      info = await createWorktree(repo, "sub_denied", { worktreeRoot: makeWorktreeRoot() });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot mark active worktree"));
      expect(await sweepOrphanedWorktrees(dirname(info.path))).toContainEqual({ path: info.path, repo });
    } finally {
      vi.mocked(writeFileSync).mockImplementation(real);
      warn.mockRestore();
      if (info) removeDir(info.path);
      removeDir(repo);
    }
  });

  it("renews long-running tasks, recovers from a denied heartbeat and stops on marker loss", async () => {
    const repo = makeRepo();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let info: WorktreeInfo | undefined;
    try {
      info = await createWorktree(repo, "sub_long", { worktreeRoot: makeWorktreeRoot() });
      const root = dirname(info.path);
      const marker = join(gitSync(info.path, "rev-parse", "--absolute-git-dir"), "pi-owner");
      vi.setSystemTime(Date.now() + 2 * 86_400_000);
      vi.mocked(utimesSync).mockImplementationOnce(() => { throw Object.assign(new Error("denied"), { code: "EACCES" }); });
      vi.advanceTimersByTime(60_000);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot renew worktree owner"));
      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      rmSync(marker);
      vi.advanceTimersByTime(30_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
      if (info) removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports stale PID reuse and keeps a worktree with a damaged removal journal", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_stale", { worktreeRoot: makeWorktreeRoot() });
    const admin = gitSync(info.path, "rev-parse", "--absolute-git-dir");
    const journal = info.path + ".pi-removal.json";
    const lease = info.path + ".pi-removal.lock";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      utimesSync(join(admin, "pi-owner"), new Date(0), new Date(0));
      writeFileSync(journal, "broken");
      expect(await sweepOrphanedWorktrees(dirname(info.path))).toContainEqual({ path: info.path, repo });
      gitSync(repo, "worktree", "lock", info.path);
      expect(await cleanupWorktree(repo, info, "locked")).toMatchObject({ kind: "kept" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot journal removal"));
      expect(existsSync(info.path)).toBe(true);
    } finally {
      warn.mockRestore();
      removeDir(journal);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps fresh residue until the cleanup period passes, then removes it", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_aged");
    const now = Date.UTC(2026, 11, 27);
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      rmSync(join(info.path, ".git"));
      ageResidue(info.path, new Date(now - 29 * DAY_MS));

      expect(await sweepOrphanedWorktrees(root, { cleanupPeriodDays: 30, now })).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
      expect(existsSync(info.path + ".pi-removal.json")).toBe(true);

      ageResidue(info.path, new Date(now - 31 * DAY_MS));
      expect(await sweepOrphanedWorktrees(root, { cleanupPeriodDays: 30, now })).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(false);
      expect(existsSync(info.path + ".pi-removal.json")).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps aged residue when a new file was added after partial Git removal", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_aged_added");
    const now = Date.UTC(2026, 11, 27);
    try {
      writeFileSync(join(info.path, "leftover.txt"), "ignored residue\n");
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      rmSync(join(info.path, ".git"));
      rmSync(join(info.path, "README.md"));
      writeFileSync(join(info.path, "new.txt"), "keep me\n");
      ageResidue(info.path, new Date(now - 31 * DAY_MS));

      expect(await sweepOrphanedWorktrees(root, { cleanupPeriodDays: 30, now })).toContainEqual({ path: info.path, repo });
      expect(readFileSync(join(info.path, "new.txt"), "utf8")).toBe("keep me\n");
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps aged residue when its cleanup age cannot be read", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_age_unreadable");
    const realLstat = vi.mocked(lstatSync).getMockImplementation()!;
    const now = Date.UTC(2026, 11, 27);
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      rmSync(join(info.path, ".git"));
      ageResidue(info.path, new Date(now - 31 * DAY_MS));
      vi.mocked(lstatSync).mockImplementation((candidate, options) => {
        if (
          (String(candidate) === info.path || String(candidate) === info.path + ".pi-removal.json") &&
          !(options as { bigint?: boolean } | undefined)?.bigint
        ) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realLstat(candidate, options);
      });

      expect(await sweepOrphanedWorktrees(root, { cleanupPeriodDays: 30, now })).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(lstatSync).mockImplementation(realLstat);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("removes an unchanged non-empty worktree after its Git admin entry is gone", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_unchanged");
    try {
      await expectKeptCleanup(repo, info);
      expect(existsSync(info.path)).toBe(true);

      removeDir(admin);
      rmSync(join(info.path, ".git"));

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(false);
      expect(existsSync(info.path + ".pi-removal.json")).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("removes residue left after Git deleted tracked files when remaining entries match the journal manifest", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_partial_git");
    try {
      writeFileSync(join(info.path, "leftover.txt"), "ignored residue\n");
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      rmSync(join(info.path, ".git"));
      rmSync(join(info.path, "README.md"));

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(false);
      expect(existsSync(info.path + ".pi-removal.json")).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps residue when a new file appears after Git partial removal", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_partial_added");
    try {
      writeFileSync(join(info.path, "leftover.txt"), "ignored residue\n");
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      rmSync(join(info.path, ".git"));
      rmSync(join(info.path, "README.md"));
      writeFileSync(join(info.path, "new.txt"), "keep me\n");

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(readFileSync(join(info.path, "new.txt"), "utf8")).toBe("keep me\n");
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("ignores a damaged content manifest and keeps partial residue", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_partial_bad_manifest");
    const journal = info.path + ".pi-removal.json";
    try {
      writeFileSync(join(info.path, "leftover.txt"), "ignored residue\n");
      await expectKeptCleanup(repo, info);
      const record = JSON.parse(readFileSync(journal, "utf8")) as Record<string, unknown>;
      record.contentManifest = { "leftover.txt": "not-a-digest" };
      writeFileSync(journal, JSON.stringify(record));
      removeDir(admin);
      rmSync(join(info.path, ".git"));
      rmSync(join(info.path, "README.md"));

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(readFileSync(join(info.path, "leftover.txt"), "utf8")).toBe("ignored residue\n");
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("recovers a quarantine directory after the process that renamed it exits", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_quarantined");
    const quarantine = `${info.path}.pi-removing-1234abcd`;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      renameSync(info.path, quarantine);

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: quarantine, repo });
      expect(existsSync(quarantine)).toBe(false);
      expect(existsSync(info.path + ".pi-removal.json")).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(quarantine);
      removeDir(repo);
    }
  });

  it("keeps the journal while another process owns the removal lease", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_leased");
    const lease = info.path + ".pi-removal.lock";
    const quarantine = `${info.path}.pi-removing-1234abcd`;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "live-owner" }));
      renameSync(info.path, quarantine);

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: quarantine, repo });
      expect(existsSync(info.path + ".pi-removal.json")).toBe(true);
      expect(existsSync(quarantine)).toBe(true);

      rmSync(lease);
      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: quarantine, repo });
      expect(existsSync(quarantine)).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(quarantine);
      removeDir(repo);
    }
  });

  it("does not run Git removal when contents change after the journal is written", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const info = await createWorktree(repo, "sub_recover_journal_race", { worktreeRoot: root });
    const journal = info.path + ".pi-removal.json";
    const added = join(info.path, "after-journal.txt");
    const realWrite = vi.mocked(writeFileSync).getMockImplementation()!;
    let injected = false;
    try {
      vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
        realWrite(path, data, options);
        if (!injected && String(path) === journal && (options as { flag?: string } | undefined)?.flag === "wx") {
          injected = true;
          realWrite(added, "keep me\n");
        }
      });

      await expect(cleanupWorktree(repo, info, "changed during cleanup")).resolves.toMatchObject({ kind: "kept" });
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      expect(injected).toBe(true);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
      expect(readFileSync(added, "utf8")).toBe("keep me\n");
    } finally {
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      await discardWorktree(repo, info.path);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps a replaced .git pointer even when the new pointer has identical bytes", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_replaced_git_pointer");
    const gitPointer = join(info.path, ".git");
    try {
      await expectKeptCleanup(repo, info);
      const pointerText = readFileSync(gitPointer, "utf8");
      removeDir(admin);
      rmSync(gitPointer);
      writeFileSync(gitPointer, pointerText);

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(readFileSync(gitPointer, "utf8")).toBe(pointerText);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("refuses a second Git cleanup while a live removal lease is held", async () => {
    const { repo, info } = await makeLockedWorktree("sub_recover_git_lease");
    const lease = info.path + ".pi-removal.lock";
    try {
      await expectKeptCleanup(repo, info);
      writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "live-owner" }));

      await expect(discardWorktree(repo, info.path)).resolves.toContain("already removing");
      expect(existsSync(info.path)).toBe(true);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
    } finally {
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("treats an inaccessible lease owner process as live", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_lease_eperm");
    const lease = info.path + ".pi-removal.lock";
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("denied"), { code: "EPERM" });
    });
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: 42_424, token: "inaccessible-owner" }));

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
    } finally {
      kill.mockRestore();
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports retained residue when a removal lease cannot be acquired", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_lease_denied");
    const lease = info.path + ".pi-removal.lock";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realLink = vi.mocked(linkSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      vi.mocked(linkSync).mockImplementation((existingPath, newPath) => {
        if (String(newPath) === lease) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realLink(existingPath, newPath);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot lock worktree removal"));
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(linkSync).mockImplementation(realLink);
      warn.mockRestore();
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("retains residue when an existing removal lease cannot be read", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_lease_read_denied");
    const lease = info.path + ".pi-removal.lock";
    const realRead = vi.mocked(readFileSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "owner" }));
      vi.mocked(readFileSync).mockImplementation((path, options) => {
        if (String(path) === lease) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realRead(path, options);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
      expect(existsSync(lease)).toBe(true);
    } finally {
      vi.mocked(readFileSync).mockImplementation(realRead);
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("stops cleanup when a new removal lease cannot be created", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const info = await createWorktree(repo, "sub_recover_cleanup_lease_denied", { worktreeRoot: root });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realLink = vi.mocked(linkSync).getMockImplementation()!;
    try {
      vi.mocked(linkSync).mockImplementation((oldPath, newPath) => {
        if (String(newPath) === info.path + ".pi-removal.lock") {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realLink(oldPath, newPath);
      });

      await expect(cleanupWorktree(repo, info, "lease denied")).resolves.toMatchObject({ kind: "kept" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot lock worktree removal"));
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
    } finally {
      vi.mocked(linkSync).mockImplementation(realLink);
      await discardWorktree(repo, info.path);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("stops Git cleanup if lease ownership changes before the destructive command", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const info = await createWorktree(repo, "sub_recover_lost_lease", { worktreeRoot: root });
    const lease = info.path + ".pi-removal.lock";
    const realRead = vi.mocked(readFileSync).getMockImplementation()!;
    let returnedOtherOwner = false;
    try {
      vi.mocked(readFileSync).mockImplementation((path, options) => {
        if (!returnedOtherOwner && String(path) === lease) {
          returnedOtherOwner = true;
          return JSON.stringify({ pid: process.pid, token: "other-owner" }) as never;
        }
        return realRead(path, options);
      });

      await expect(cleanupWorktree(repo, info, "lease stolen")).resolves.toMatchObject({ kind: "kept" });
      expect(returnedOtherOwner).toBe(true);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(readFileSync).mockImplementation(realRead);
      await discardWorktree(repo, info.path);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("preserves cleanup state when lease ownership cannot be read", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const info = await createWorktree(repo, "sub_recover_lost_lease_read", { worktreeRoot: root });
    const lease = info.path + ".pi-removal.lock";
    const realRead = vi.mocked(readFileSync).getMockImplementation()!;
    let denied = false;
    try {
      vi.mocked(readFileSync).mockImplementation((path, options) => {
        if (!denied && String(path) === lease) {
          denied = true;
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realRead(path, options);
      });

      await expect(cleanupWorktree(repo, info, "lease read denied")).resolves.toMatchObject({ kind: "kept" });
      expect(denied).toBe(true);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(readFileSync).mockImplementation(realRead);
      await discardWorktree(repo, info.path);
      removeDir(info.path);
      removeDir(repo);
    }
  });


  it("adopts a removal journal created by a competing writer", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const info = await createWorktree(repo, "sub_recover_journal_eexist", { worktreeRoot: root });
    const journal = info.path + ".pi-removal.json";
    const realWrite = vi.mocked(writeFileSync).getMockImplementation()!;
    let raced = false;
    try {
      gitSync(repo, "worktree", "lock", info.path);
      vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
        if (!raced && String(path) === journal && (options as { flag?: string } | undefined)?.flag === "wx") {
          raced = true;
          realWrite(path, data, options);
          throw Object.assign(new Error("exists"), { code: "EEXIST" });
        }
        return realWrite(path, data, options);
      });

      await expect(cleanupWorktree(repo, info, "raced journal")).resolves.toMatchObject({ kind: "kept" });
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      expect(raced).toBe(true);
      expect(existsSync(journal)).toBe(true);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain(basename(info.path));
    } finally {
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reclaims a malformed removal lease and resumes safe cleanup", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_malformed_lease");
    const lease = info.path + ".pi-removal.lock";
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, "not-json");

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(false);
      expect(existsSync(lease)).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps a claimed lease when reclaiming its original name fails", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_claim_restore_denied");
    const lease = info.path + ".pi-removal.lock";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realRename = vi.mocked(renameSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "owner" }));
      const stale = new Date(Date.now() - 60_000);
      utimesSync(lease, stale, stale);
      vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
        if (String(oldPath) === lease && String(newPath).includes(".stale-")) {
          realRename(oldPath, newPath);
          writeFileSync(String(newPath), "changed lease generation");
          return;
        }
        if (String(newPath) === lease && String(oldPath).includes(".stale-")) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realRename(oldPath, newPath);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot restore claimed worktree lease"));
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(renameSync).mockImplementation(realRename);
      warn.mockRestore();
      removeDir(root);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports the residue when a lease cannot be renamed for stale-claim recovery", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_claim_rename_denied");
    const lease = info.path + ".pi-removal.lock";
    const realRename = vi.mocked(renameSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: 999_999_999, token: "stale-owner" }));
      const stale = new Date(Date.now() - 60_000);
      utimesSync(lease, stale, stale);
      vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
        if (String(oldPath) === lease && String(newPath).includes(".stale-")) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realRename(oldPath, newPath);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(renameSync).mockImplementation(realRename);
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reclaims a numeric lease from a process that exited", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_dead_lease");
    const lease = info.path + ".pi-removal.lock";
    const dead = spawnSync(process.execPath, ["-e", ""]);
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: dead.pid, token: "stale-owner" }));
      const stale = new Date(Date.now() - 60_000);
      utimesSync(lease, stale, stale);

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(false);
      expect(existsSync(lease)).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("does not replace a fresh lease moved into a stale-claim race", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_lease_race");
    const lease = info.path + ".pi-removal.lock";
    const realRename = vi.mocked(renameSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: 999_999_999, token: "stale-owner" }));
      const stale = new Date(Date.now() - 60_000);
      utimesSync(lease, stale, stale);
      vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
        const result = realRename(oldPath, newPath);
        if (String(oldPath) === lease && String(newPath).includes(".stale-")) {
          writeFileSync(String(newPath), JSON.stringify({ pid: process.pid, token: "fresh-owner" }));
        }
        return result;
      });

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(JSON.parse(readFileSync(lease, "utf8"))).toEqual({ pid: process.pid, token: "fresh-owner" });
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(renameSync).mockImplementation(realRename);
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps residue and warns when a stale lease claim cannot be removed", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_lease_unlink_denied");
    const lease = info.path + ".pi-removal.lock";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realUnlink = vi.mocked(unlinkSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: 999_999_999, token: "stale-owner" }));
      const stale = new Date(Date.now() - 60_000);
      utimesSync(lease, stale, stale);
      vi.mocked(unlinkSync).mockImplementation((path) => {
        if (String(path).includes(".stale-")) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realUnlink(path);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot reclaim worktree removal lease"));
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(unlinkSync).mockImplementation(realUnlink);
      warn.mockRestore();
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports a quarantine directory when restoring its name fails", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_restore_failed");
    const quarantine = `${info.path}.pi-removing-1234abcd`;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realRename = vi.mocked(renameSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      renameSync(info.path, quarantine);
      writeFileSync(join(quarantine, "README.md"), "changed while quarantined\n");
      vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
        if (String(newPath) === info.path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realRename(oldPath, newPath);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: quarantine, repo });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot restore quarantined worktree"));
      expect(existsSync(quarantine)).toBe(true);
      expect(existsSync(info.path)).toBe(false);
    } finally {
      vi.mocked(renameSync).mockImplementation(realRename);
      warn.mockRestore();
      removeDir(info.path);
      removeDir(quarantine);
      removeDir(repo);
    }
  });

  it("warns and retains worktree reporting when quarantine scanning fails", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_quarantine_scan_denied");
    const lease = info.path + ".pi-removal.lock";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realReadDir = vi.mocked(readdirSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      writeFileSync(lease, JSON.stringify({ pid: process.pid, token: "live-owner" }));
      vi.mocked(readdirSync).mockImplementation((path, ...args) => {
        if (String(path) === root && new Error().stack?.includes("findQuarantinedWorktree")) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realReadDir(path, ...args);
      });

      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot scan quarantined worktrees"));
    } finally {
      vi.mocked(readdirSync).mockImplementation(realReadDir);
      warn.mockRestore();
      removeDir(lease);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports an un-restored quarantine when rollback fails after content changes", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_rollback_failed");
    const realRename = vi.mocked(renameSync).getMockImplementation()!;
    const realStream = vi.mocked(createReadStream).getMockImplementation()!;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let changed = false;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      vi.mocked(createReadStream).mockImplementation((path, ...args) => {
        if (!changed && String(path).includes(".pi-removing-") && String(path).endsWith("README.md")) {
          changed = true;
          writeFileSync(String(path), "changed during recovery\n");
        }
        return realStream(path, ...args);
      });
      vi.mocked(renameSync).mockImplementation((oldPath, newPath) => {
        if (String(newPath) === info.path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realRename(oldPath, newPath);
      });

      const reports = await sweepOrphanedWorktrees(root);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.path).toContain(".pi-removing-");
      expect(changed).toBe(true);
      expect(warn.mock.calls.filter(([message]) => String(message).includes("Cannot restore quarantined worktree"))).toHaveLength(2);
    } finally {
      vi.mocked(renameSync).mockImplementation(realRename);
      vi.mocked(createReadStream).mockImplementation(realStream);
      warn.mockRestore();
      removeDir(info.path);
      removeDir(root);
      removeDir(repo);
    }
  });

  it("keeps non-empty legacy removal journals without a content fingerprint", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_legacy");
    try {
      await expectKeptCleanup(repo, info);
      const journal = info.path + ".pi-removal.json";
      const record = JSON.parse(readFileSync(journal, "utf8")) as Record<string, unknown>;
      delete record.contentFingerprint;
      writeFileSync(journal, JSON.stringify(record));
      removeDir(admin);

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
      record.contentFingerprint = "not-a-sha256-fingerprint";
      writeFileSync(journal, JSON.stringify(record));
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports non-empty legacy residue when reading its directory is denied", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_legacy_denied");
    const journal = info.path + ".pi-removal.json";
    const realRead = vi.mocked(readdirSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      const record = JSON.parse(readFileSync(journal, "utf8")) as Record<string, unknown>;
      delete record.contentFingerprint;
      writeFileSync(journal, JSON.stringify(record));
      removeDir(admin);
      vi.mocked(readdirSync).mockImplementation((path, ...args) => {
        if (String(path) === info.path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realRead(path, ...args);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
      expect(existsSync(journal)).toBe(true);
    } finally {
      vi.mocked(readdirSync).mockImplementation(realRead);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps non-empty residue when the removal fingerprint cannot be read", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_unreadable");
    const realRead = vi.mocked(readdirSync).getMockImplementation()!;
    const record = await cleanupWorktree(repo, info, "locked");
    expect(record.kind).toBe("kept");
    const journal = JSON.parse(readFileSync(info.path + ".pi-removal.json", "utf8")) as Record<string, unknown>;
    expect(journal.contentFingerprint).toEqual(expect.any(String));
    let worktreeReads = 0;
    try {
      removeDir(admin);
      vi.mocked(readdirSync).mockImplementation((path, ...args) => {
        if (String(path) === info.path && ++worktreeReads === 2 ||
            String(path).includes(".pi-removing-") && ++worktreeReads === 4) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realRead(path, ...args);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(worktreeReads).toBe(2);
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(readdirSync).mockImplementation(realRead);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("still reports a retained directory whose identity cannot be read", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_metadata_denied");
    const realLstat = vi.mocked(lstatSync).getMockImplementation()!;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      vi.mocked(lstatSync).mockImplementation((path, options) => {
        if (String(path) === info.path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realLstat(path, options);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path + ".pi-removal.json")).toBe(true);
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(lstatSync).mockImplementation(realLstat);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports unjournaled directories when reading their metadata is denied", async () => {
    const root = makeWorktreeRoot();
    const path = join(root, "pi-agent-sub_unjournaled_stat_denied-12345678");
    mkdirSync(path);
    const realLstat = vi.mocked(lstatSync).getMockImplementation()!;
    try {
      vi.mocked(lstatSync).mockImplementation((candidate, options) => {
        if (String(candidate) === path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return realLstat(candidate, options);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path, repo: "" });
    } finally {
      vi.mocked(lstatSync).mockImplementation(realLstat);
      removeDir(path);
    }
  });

  it("keeps non-empty residue when the fingerprint journal cannot be written", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_unjournaled");
    const journal = info.path + ".pi-removal.json";
    const lease = info.path + ".pi-removal.lock";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realWrite = vi.mocked(writeFileSync).getMockImplementation()!;
    try {
      vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
        if (String(path) === journal && (options as { flag?: string } | undefined)?.flag === "wx") {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realWrite(path, data, options);
      });
      await expectKeptCleanup(repo, info);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot journal removal"));
      expect(existsSync(lease)).toBe(false);
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      expect(existsSync(info.path)).toBe(true);
      removeDir(admin);

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
    } finally {
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      warn.mockRestore();
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("preserves files added after journaling and before Git removal", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_during_removal");
    const journal = info.path + ".pi-removal.json";
    const added = join(info.path, "added-after-removal-request.txt");
    const realWrite = vi.mocked(writeFileSync).getMockImplementation()!;
    let journalWritten = false;
    try {
      vi.mocked(writeFileSync).mockImplementation((path, data, options) => {
        realWrite(path, data, options);
        if (!journalWritten && String(path) === journal && (options as { flag?: string } | undefined)?.flag === "wx") {
          journalWritten = true;
          realWrite(added, "preserve me\n");
        }
      });

      await expectKeptCleanup(repo, info);
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      expect(journalWritten).toBe(true);
      expect(readFileSync(added, "utf8")).toBe("preserve me\n");
      removeDir(admin);
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(readFileSync(added, "utf8")).toBe("preserve me\n");
    } finally {
      vi.mocked(writeFileSync).mockImplementation(realWrite);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("preserves files changed after a removal fingerprint was recorded", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_partial");
    try {
      await expectKeptCleanup(repo, info);
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      removeDir(admin);
      for (const name of readdirSync(info.path)) removeDir(join(info.path, name));
      const file = join(info.path, "unsaved");
      writeFileSync(file, "keep me");
      expect(findOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      await sweepOrphanedWorktrees(root);
      expect(readFileSync(file, "utf8")).toBe("keep me");
      rmSync(file);
      vi.mocked(rmdir)
        .mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EBUSY" }))
        .mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EBUSY" }));
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path)).toBe(true);
      vi.mocked(rmdir).mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EBUSY" }));
      expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: info.path, repo });
      expect(existsSync(info.path + ".pi-removal.json")).toBe(false);
      expect(existsSync(info.path)).toBe(false);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("revalidates contents after atomically quarantining a directory", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_quarantine_race");
    const target = join(info.path, "README.md");
    const realStream = vi.mocked(createReadStream).getMockImplementation()!;
    let changed = false;
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      vi.mocked(createReadStream).mockImplementation((path, ...args) => {
        if (!changed && String(path).includes(".pi-removing-") && String(path).endsWith("README.md")) {
          changed = true;
          writeFileSync(String(path), "changed while quarantined\n");
        }
        return realStream(path, ...args);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(changed).toBe(true);
      expect(existsSync(info.path)).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("changed while quarantined\n");
    } finally {
      vi.mocked(createReadStream).mockImplementation(realStream);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("detects a file changed after its stream was read during quarantine validation", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_late_change");
    const lateFile = join(info.path, "zz-after-read.txt");
    const readme = join(info.path, "README.md");
    const realStream = vi.mocked(createReadStream).getMockImplementation()!;
    let changed = false;
    try {
      writeFileSync(lateFile, "tail\n");
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      vi.mocked(createReadStream).mockImplementation((path, ...args) => {
        if (!changed && String(path).includes(".pi-removing-") && String(path).endsWith("zz-after-read.txt")) {
          changed = true;
          writeFileSync(join(dirname(String(path)), "README.md"), "changed after its stream was read\n");
        }
        return realStream(path, ...args);
      });

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(changed).toBe(true);
      expect(existsSync(info.path)).toBe(true);
      expect(readFileSync(readme, "utf8")).toBe("changed after its stream was read\n");
    } finally {
      vi.mocked(createReadStream).mockImplementation(realStream);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("preserves a new .git directory created after the removal fingerprint", async () => {
    const { repo, root, info, admin } = await makeLockedWorktree("sub_recover_new_git_dir");
    const gitPath = join(info.path, ".git");
    try {
      await expectKeptCleanup(repo, info);
      removeDir(admin);
      rmSync(gitPath);
      mkdirSync(gitPath);
      writeFileSync(join(gitPath, "config"), "new git metadata\n");

      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path: info.path, repo });
      expect(readFileSync(join(gitPath, "config"), "utf8")).toBe("new git metadata\n");
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("reports unjournaled directories with missing Git pointers", async () => {
    const root = makeWorktreeRoot();
    const path = join(root, "pi-agent-sub_unjournaled-12345678");
    mkdirSync(path);
    writeFileSync(join(path, "unsaved.txt"), "keep me\n");
    try {
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path, repo: "" });
      expect(readFileSync(join(path, "unsaved.txt"), "utf8")).toBe("keep me\n");
    } finally {
      removeDir(path);
    }
  });

  it("reports directories with malformed linked-worktree pointers", async () => {
    const root = makeWorktreeRoot();
    const path = join(root, "pi-agent-sub_malformed_pointer-12345678");
    mkdirSync(path);
    writeFileSync(join(path, ".git"), "gitdir: relative-but-not-a-worktree\n");
    try {
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path, repo: "" });
    } finally {
      removeDir(path);
    }
  });

  it("retries removeWorktree after transient locks and clears existing removal journals", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const first = await createWorktree(repo, "sub_retry", { worktreeRoot: root });
    const second = await createWorktree(repo, "sub_discard", { worktreeRoot: root });
    const third = await createWorktree(repo, "sub_exhaust", { worktreeRoot: root });
    try {
      gitSync(repo, "worktree", "lock", first.path);
      expect(await cleanupWorktree(repo, first, "locked")).toMatchObject({ kind: "kept" });
      expect(existsSync(first.path + ".pi-removal.json")).toBe(true);
      removeDir(gitSync(first.path, "rev-parse", "--absolute-git-dir"));
      for (const name of readdirSync(first.path)) removeDir(join(first.path, name));
      vi.mocked(rmdir).mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EBUSY" }));
      expect(await discardWorktree(repo, first.path)).toBeUndefined();
      expect(existsSync(first.path)).toBe(false);
      expect(existsSync(first.path + ".pi-removal.json")).toBe(false);

      gitSync(repo, "worktree", "lock", third.path);
      await cleanupWorktree(repo, third, "locked");
      removeDir(gitSync(third.path, "rev-parse", "--absolute-git-dir"));
      for (const name of readdirSync(third.path)) removeDir(join(third.path, name));
      for (let i = 0; i < 6; i++) {
        vi.mocked(rmdir).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
      }
      expect(await discardWorktree(repo, third.path)).toBeTruthy();
      expect(existsSync(third.path)).toBe(true);

      const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 500)"], { cwd: second.path, windowsHide: true });
      const closed = new Promise<void>(resolve => holder.once("close", () => resolve()));
      await new Promise<void>(resolve => holder.once("spawn", resolve));
      try {
        expect(await discardWorktree(repo, second.path)).toBeUndefined();
      } finally {
        await closed;
      }
      expect(existsSync(second.path)).toBe(false);
      expect(existsSync(second.path + ".pi-removal.json")).toBe(false);
    } finally {
      for (const path of [first.path, third.path]) {
        if (existsSync(join(path, ".git"))) {
          try {
            gitSync(repo, "worktree", "unlock", path);
          } catch {}
        }
        removeDir(path);
      }
      removeDir(second.path);
      removeDir(repo);
    }
  });

  it("ignores directories removed concurrently during a sweep without writing reminders", async () => {
    const repo = makeRepo();
    const root = makeWorktreeRoot();
    const infoA = await createWorktree(repo, "sub_conc_a", { worktreeRoot: root });
    const infoB = await createWorktree(repo, "sub_conc_b", { worktreeRoot: root });
    const realUnlink = vi.mocked(unlinkSync).getMockImplementation()!;
    try {
      gitSync(repo, "worktree", "lock", infoA.path);
      await cleanupWorktree(repo, infoA, "locked");
      removeDir(gitSync(infoA.path, "rev-parse", "--absolute-git-dir"));
      for (const name of readdirSync(infoA.path)) removeDir(join(infoA.path, name));
      removeDir(gitSync(infoB.path, "rev-parse", "--absolute-git-dir"));

      const realRmdir = vi.mocked(rmdir).getMockImplementation()!;
      vi.mocked(rmdir).mockImplementationOnce(async (p) => {
        removeDir(infoB.path);
        return realRmdir(p);
      });
      const reports = await sweepOrphanedWorktrees(root);
      expect(reports).not.toContainEqual({ path: infoB.path, repo });
      expect(existsSync(infoB.path + ".pi-reported")).toBe(false);

      const infoC = await createWorktree(repo, "sub_conc_c", { worktreeRoot: root });
      try {
        removeDir(gitSync(infoC.path, "rev-parse", "--absolute-git-dir"));
        writeFileSync(infoC.path + ".pi-reported", "");
      vi.mocked(unlinkSync).mockImplementation((p) => {
          if (String(p) === infoC.path + ".pi-reported") removeDir(infoC.path);
          return realUnlink(p);
        });
        expect(await sweepOrphanedWorktrees(root)).not.toContainEqual({ path: infoC.path, repo });
        expect(existsSync(infoC.path + ".pi-reported")).toBe(false);
      } finally {
        vi.mocked(unlinkSync).mockImplementation(realUnlink);
        removeDir(infoC.path);
      }
    } finally {
      vi.mocked(unlinkSync).mockImplementation(realUnlink);
      removeDir(infoA.path);
      removeDir(infoB.path);
      removeDir(repo);
    }
  });

  it("clears stale markers without rescanning the worktree root for each one", async () => {
    const root = makeWorktreeRoot();
    const markerPairs = 25;
    try {
      for (let i = 0; i < 200; i++) writeFileSync(join(root, `unrelated-${i}.tmp`), "");
      for (let i = 0; i < markerPairs; i++) {
        const stem = `pi-agent-sub_stale_${i}-${i.toString(16).padStart(8, "0")}`;
        writeFileSync(join(root, `${stem}.pi-removal.json`), "{}");
        writeFileSync(join(root, `${stem}.pi-reported`), "");
      }
      vi.mocked(readdirSync).mockClear();

      expect(await sweepOrphanedWorktrees(root)).toEqual([]);

      const rootScans = vi.mocked(readdirSync).mock.calls.filter(([path]) => path === root).length;
      expect(rootScans).toBeLessThanOrEqual(3);
      for (let i = 0; i < markerPairs; i++) {
        const stem = `pi-agent-sub_stale_${i}-${i.toString(16).padStart(8, "0")}`;
        expect(existsSync(join(root, `${stem}.pi-removal.json`))).toBe(false);
        expect(existsSync(join(root, `${stem}.pi-reported`))).toBe(false);
      }
    } finally {
      removeDir(root);
    }
  });

  it("keeps stale markers when the root cannot be rescanned for quarantined copies", async () => {
    const root = makeWorktreeRoot();
    const stem = "pi-agent-sub_rescan_denied-12345678";
    const journal = join(root, `${stem}.pi-removal.json`);
    const reported = join(root, `${stem}.pi-reported`);
    const realReadDir = vi.mocked(readdirSync).getMockImplementation()!;
    try {
      writeFileSync(journal, "{}");
      writeFileSync(reported, "");
      vi.mocked(readdirSync).mockImplementation((path, ...args) => {
        if (String(path) === root && new Error().stack?.includes("quarantineDirectoryIndex")) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realReadDir(path, ...args);
      });

      expect(await sweepOrphanedWorktrees(root)).toEqual([]);
      expect(existsSync(journal)).toBe(true);
      expect(existsSync(reported)).toBe(true);
    } finally {
      vi.mocked(readdirSync).mockImplementation(realReadDir);
      removeDir(root);
    }
  });

  it("reports a replacement directory and reaps abandoned markers", async () => {
    const repo = makeRepo();
    const { path, ...rest } = await createWorktree(repo, "sub_replaced", { worktreeRoot: makeWorktreeRoot() });
    const root = dirname(path);
    try {
      gitSync(repo, "worktree", "lock", path);
      await cleanupWorktree(repo, { path, ...rest }, "locked");
      removeDir(gitSync(path, "rev-parse", "--absolute-git-dir"));
      renameSync(path, path + ".old");
      mkdirSync(path);
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path, repo });
      expect(existsSync(path)).toBe(true);
      expect(existsSync(path + ".pi-removal.json")).toBe(false);
      expect(existsSync(path + ".pi-reported")).toBe(false);
    } finally {
      removeDir(path);
      removeDir(path + ".old");
      removeDir(repo);
    }
  });

  it("reports a fresh marker once its owner process has exited", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_dead_pid", { worktreeRoot: makeWorktreeRoot() });
    try {
      const dead = spawnSync(process.execPath, ["-e", ""]);
      const marker = join(gitSync(info.path, "rev-parse", "--absolute-git-dir"), "pi-owner");
      writeFileSync(marker, String(dead.pid));
      expect(await sweepOrphanedWorktrees(dirname(info.path))).toContainEqual({ path: info.path, repo });
    } finally {
      await discardWorktree(repo, info.path);
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("warns and retries when deleting a stale marker fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "markers-"));
    const repo = makeRepo();
    const path = join(root, "pi-agent-sub_report_retry-12345678");
    const marker = path + ".pi-reported";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realUnlink = vi.mocked(unlinkSync).getMockImplementation()!;
    let denied = false;
    try {
      mkdirSync(path);
      writeFileSync(join(path, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "missing")}`);
      writeFileSync(marker, "");
      vi.mocked(unlinkSync).mockImplementation((candidate) => {
        if (!denied && String(candidate) === marker) {
          denied = true;
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return realUnlink(candidate);
      });
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path, repo });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("Cannot remove marker"));
      expect(await sweepOrphanedWorktrees(root)).toContainEqual({ path, repo });
      expect(existsSync(marker)).toBe(false);
      expect(await sweepOrphanedWorktrees(join(root, "missing"))).toEqual([]);
    } finally {
      vi.mocked(unlinkSync).mockImplementation(realUnlink);
      warn.mockRestore();
      removeDir(repo);
      removeDir(root);
    }
  });

  it("skips live owners and reports each leftover on every startup scan", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_live", { worktreeRoot: makeWorktreeRoot() });
    const root = dirname(info.path);
    try {
      const reported = async () => (await sweepOrphanedWorktrees(root)).map(item => item.path);
      expect(await reported()).not.toContain(info.path);
      // Git lost the registration but the directory survived.
      removeDir(gitSync(info.path, "rev-parse", "--absolute-git-dir"));
      expect(await reported()).toContain(info.path);
      expect(await reported()).toContain(info.path);
      expect(existsSync(`${info.path}.pi-reported`)).toBe(false);
      expect(existsSync(info.path)).toBe(true);
    } finally {
      removeDir(info.path);
      removeDir(repo);
    }
  });

  it("keeps unjournaled directories found from disk, per ADR 0011", async () => {
    // The in-memory repo set is empty after a reload or restart, so the shutdown prune never
    // runs; a worktree's own .git file is the durable link back to its repository.
    const repo = makeRepo();
    const root = mkdtempSync(join(tmpdir(), "pi-agent-orphan-root-"));
    const orphan = join(root, "pi-agent-sub_dddddddddddd-11111111");
    const posixOrphan = join(root, "pi-agent-sub_eeeeeeeeeeee-22222222");
    try {
      mkdirSync(orphan);
      writeFileSync(join(orphan, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "nowhere")}\n`);
      mkdirSync(posixOrphan);
      writeFileSync(join(posixOrphan, ".git"), `gitdir: ${repo.replaceAll("\\", "/")}/.git/worktrees/nowhere\n`);
      // The repository knows nothing about it; without a removal journal, it remains for inspection.
      expect(findOrphanedWorktrees(root)).toEqual([
        { path: orphan, repo },
        { path: posixOrphan, repo },
      ]);
      const swept = await sweepOrphanedWorktrees(root);
      expect(swept.map((item) => item.path)).toEqual([orphan, posixOrphan]);
      expect(existsSync(orphan)).toBe(true);
      expect(existsSync(posixOrphan)).toBe(true);
    } finally {
      removeDir(root);
      removeDir(repo);
    }
  });

  it("supports an injectable worktreeRoot option and tracks active repos for pruning", async () => {
    const repo = makeRepo();
    const extraRepo = makeRepo();
    const customRoot = mkdtempSync(join(tmpdir(), "pi-agent-custom-root-"));
    try {
      const info = await createWorktree(repo, "sub_custom_root", { worktreeRoot: customRoot });
      expect(dirname(info.path)).toBe(customRoot);
      expect(findOrphanedWorktrees({ worktreeRoot: customRoot }).map((item) => item.path)).toEqual([info.path]);

      rememberWorktreeRepo(extraRepo, { worktreeRoot: customRoot });
      const markerFiles = readdirSync(customRoot).filter((name) => name.startsWith("pi-agent-repo-"));
      expect(markerFiles).toHaveLength(2);

      // Delete the linked worktree directory out-of-band so pruning drops its admin entry.
      removeDir(info.path);
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain("sub_custom_root");
      await pruneTrackedWorktrees();
      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("sub_custom_root");

      // Explicitly tracked repos are pruned and cleared after pruning.
      const stale = await createWorktree(extraRepo, "sub_tracked_prune", { worktreeRoot: customRoot });
      const trackedOnly = makeRepo();
      const stale2 = await createWorktree(trackedOnly, "sub_tracked_only", { worktreeRoot: customRoot });
      // Remove directories directly so git worktree prune removes both admin entries.
      removeDir(stale.path);
      removeDir(stale2.path);
      trackWorktreeRepo(trackedOnly);
      await pruneTrackedWorktrees();
      expect(gitSync(extraRepo, "worktree", "list", "--porcelain")).not.toContain("sub_tracked_prune");
      expect(gitSync(trackedOnly, "worktree", "list", "--porcelain")).not.toContain("sub_tracked_only");
      expect(await sweepOrphanedWorktrees({ worktreeRoot: customRoot })).toEqual([]);
      removeDir(trackedOnly);
    } finally {
      removeDir(customRoot);
      removeDir(extraRepo);
      removeDir(repo);
    }
  });
});
