import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { cleanupWorktree, createWorktree, type WorktreeInfo } from "./worktree.js";

function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

/** A repository with one commit on `main`, so HEAD exists and every later assertion has a base. */
function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "subagent-worktree-"));
  gitSync(dir, "init", "-q", "-b", "main");
  gitSync(dir, "config", "user.email", "test@example.com");
  gitSync(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "base\n");
  gitSync(dir, "add", "-A");
  gitSync(dir, "commit", "-q", "-m", "base");
  return dir;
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
      execFileSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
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
      // The parent's checkout is untouched and knows about the copy.
      expect(gitSync(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      // git prints forward slashes on every platform; Node reports backslashes on Windows.
      const listed = gitSync(repo, "worktree", "list", "--porcelain").replace(/\\/g, "/");
      expect(listed).toContain(realpathSync(info.path).replace(/\\/g, "/"));
    } finally {
      if (info) rmSync(info.path, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("cleanupWorktree", () => {
  it("removes a worktree that holds no changes and leaves no branch", async () => {
    const repo = makeRepo();
    const info = await createWorktree(repo, "sub_clean");
    try {
      const result = await cleanupWorktree(repo, info, "clean run");

      expect(result.hasChanges).toBe(false);
      expect(result.branch).toBeUndefined();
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

      const result = await cleanupWorktree(repo, info, "Add the feature");

      expect(result.hasChanges).toBe(true);
      expect(result.error).toBeUndefined();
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

      const result = await cleanupWorktree(repo, info, "Add the feature");

      expect(result.hasChanges).toBe(true);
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

      const result = await cleanupWorktree(repo, info, "Second run");

      expect(result.hasChanges).toBe(true);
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

      expect(result.hasChanges).toBe(true);
      expect(result.branch).toBeUndefined();
      expect(result.mergeCommand).toBeUndefined();
      expect(result.error).toMatch(/could not be preserved/i);
      expect(result.path).toBe(info.path);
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
});
