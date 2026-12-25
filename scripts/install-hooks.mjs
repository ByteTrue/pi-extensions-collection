#!/usr/bin/env node
// Points git at this repo's .githooks directory, so commits run the fast local
// gates. Opt-in per clone because the package is also installed as a git
// dependency, where no hooks should be configured: npm run hooks
import { execFileSync } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const hooksPath = fileURLToPath(new URL("../.githooks", import.meta.url));
const defaultHooks = [
  fileURLToPath(new URL("../.githooks/pre-commit", import.meta.url)),
  fileURLToPath(new URL("../.githooks/commit-msg", import.meta.url)),
];

/**
 * Makes every configured hook executable and points git at it. Returns the process exit code
 * and reports through the injected functions, so every failure can be reached from a test: a
 * hook git cannot execute is worse than no hook, because this script would report success and
 * nothing would ever run.
 */
export function installHooks({
  hooksPath: path,
  preCommit,
  hooks = preCommit ? [preCommit] : defaultHooks,
  chmod = chmodSync,
  stat = statSync,
  run = execFileSync,
  log = console.log,
  error = console.error,
}) {
  for (const hook of hooks) {
    try {
      if ((stat(hook).mode & 0o111) === 0) chmod(hook, 0o755);
    } catch (failure) {
      error(`install-hooks: cannot make ${hook} executable (${failure.message})`);
      return 1;
    }
  }
  try {
    run("git", ["config", "core.hooksPath", path], { stdio: "inherit" });
  } catch {
    error("install-hooks: git config core.hooksPath failed (not a git checkout?)");
    return 1;
  }
  for (const hook of hooks) {
    if ((stat(hook).mode & 0o111) === 0) {
      error(`install-hooks: ${hook} is still not executable; commits will skip it`);
      return 1;
    }
  }
  log("install-hooks: commits now run hooks in " + path + " (bypass once: git commit --no-verify)");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(installHooks({ hooksPath, hooks: defaultHooks }));
}
