import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Runs git synchronously in `cwd` and returns its trimmed stdout. */
export function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
}

/** A repository with one commit on `main`, so HEAD exists and every later assertion has a base. */
export function makeRepo(): string {
  const temporary = mkdtempSync(join(tmpdir(), "subagent-git-repo-"));
  // Git writes the long repository path into .git even when Windows TEMP uses an 8.3 alias.
  const dir = process.platform === "win32" ? realpathSync.native(temporary) : temporary;
  gitSync(dir, "init", "-q", "-b", "main");
  gitSync(dir, "config", "user.email", "test@example.com");
  gitSync(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "base\n");
  gitSync(dir, "add", "-A");
  gitSync(dir, "commit", "-q", "-m", "base");
  return dir;
}
