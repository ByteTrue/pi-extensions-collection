import { describe, it, expect } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { cleanupWorktree, createWorktree, describeWorktreeOutcome, findOrphanedWorktrees, pruneWorktrees, rememberWorktreeRepo, sweepOrphanedWorktrees, worktreeWorkPath, type WorktreeCleanupResult, type WorktreeInfo } from "./worktree.js";
import { gitSync, makeRepo } from "./test-helpers/git-repo.js";

/** Asserts that settling preserved the work on a branch, and narrows the result to that case. */
function expectBranch(result: WorktreeCleanupResult): Extract<WorktreeCleanupResult, { kind: "branch" }> {
  if (result.kind !== "branch") throw new Error(`expected the work to be preserved on a branch, got ${JSON.stringify(result)}`);
  return result;
}

describe("createWorktree", () => {
  it("refuses to isolate a directory that is not a git repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
    try {
      await expect(createWorktree(dir, "sub_000000000000")).rejects.toThrow(/not a git repository/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a repository that has no commits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
    try {
      gitSync(dir, "init", "-q");
      await expect(createWorktree(dir, "sub_000000000000")).rejects.toThrow(/no commits/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("creates a detached worktree at HEAD and maps the parent's subdirectory into it", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, "packages", "api"), { recursive: true });
    let info: WorktreeInfo | undefined;
    try {
      info = await createWorktree(join(repo, "packages", "api"), "sub_abc123");
      const head = gitSync(repo, "rev-parse", "HEAD");

      expect(info.baseSha).toBe(head);
      expect(info.branch).toBe("pi-agent-sub_abc123");
      // The worktree lives in the OS temp directory, named after the task.
      expect(dirname(info.path)).toBe(tmpdir());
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
      if (info) rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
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
    const info = await createWorktree(repo, "sub_clean");
    try {
      const result = await cleanupWorktree(repo, info, "clean run");

      expect(result).toEqual({ kind: "clean" });
      expect(existsSync(info.path)).toBe(false);
      expect(gitSync(repo, "branch", "--list", "pi-agent-sub_clean")).toBe("");
      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("pi-agent-sub_clean");
      // The parent's own branch never moved.
      expect(gitSync(repo, "rev-parse", "HEAD")).toBe(info.baseSha);
    } finally {
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("says a worktree was already gone instead of claiming it held no changes", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_vanished");
    try {
      // Something else removed it - another process, or a user tidying up.
      rmSync(info.path, { recursive: true, force: true });

      const result = await cleanupWorktree(repo, info, "vanished run");

      expect(result).toEqual({ kind: "vanished", path: info.path });
      // "Clean" would mean "the task left no changes", which nothing checked here.
      expect(describeWorktreeOutcome(result)).toContain("never inspected");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("preserves uncommitted changes on a branch, even when a pre-commit hook would reject them", async () => {
    const repo = makeRepo();
    // A hook that always fails must not be able to strand the task's work.
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const info = await createWorktree(repo, "sub_dirty");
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
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps the task's own commits on the branch without adding a preservation commit", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_committed");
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
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("lands on a suffixed branch when the task's branch name is already taken", async () => {
    const repo = makeRepo();
    gitSync(repo, "branch", "pi-agent-sub_taken");
    const info = await createWorktree(repo, "sub_taken");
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
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps the worktree and says why when the work cannot be preserved", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_noid");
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
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps the worktree and still names the branch when git refuses to remove it", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_locked");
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
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("keeps a clean worktree and says so when git refuses to remove it", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_locked_clean");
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
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("pruneWorktrees", () => {
  it("drops the entry of a worktree whose directory is gone and leaves a live one alone", async () => {
    const repo = makeRepo();
    const gone = join(repo, "gone");
    const live = await createWorktree(repo, "sub_live");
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
      rmSync(live.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("does nothing outside a repository", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
    try {
      await expect(pruneWorktrees(dir)).resolves.toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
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
    const info = await createWorktree(repo, "sub_pruned");
    try {
      rmSync(info.path, { recursive: true, force: true });
      expect(gitSync(repo, "worktree", "list", "--porcelain")).toContain("sub_pruned");
      rememberWorktreeRepo(repo, root);

      await sweepOrphanedWorktrees(root);

      expect(gitSync(repo, "worktree", "list", "--porcelain")).not.toContain("sub_pruned");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("worktrees a crash left behind", () => {
  it("finds them from disk and never removes a directory, per ADR 0005", async () => {
    // The in-memory repo set is empty after a reload or restart, so the shutdown prune never
    // runs; a worktree's own .git file is the durable link back to its repository.
    const repo = makeRepo();
    const root = mkdtempSync(join(tmpdir(), "pi-agent-orphan-root-"));
    const orphan = join(root, "pi-agent-sub_dddddddddddd-11111111");
    try {
      mkdirSync(orphan);
      writeFileSync(join(orphan, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "nowhere")}\n`);
      // The repository knows nothing about it; ADR 0005 still keeps it for inspection, so a
      // sweep that must never delete is what protects another Pi process's live worktree.
      expect(findOrphanedWorktrees(root).map((item) => item.path)).toEqual([orphan]);
      const swept = await sweepOrphanedWorktrees(root);
      expect(swept.map((item) => item.path)).toEqual([orphan]);
      expect(existsSync(orphan)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
