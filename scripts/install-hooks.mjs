#!/usr/bin/env node
// Points git at this repo's .githooks directory, so commits run the fast local
// gates. Opt-in per clone because the package is also installed as a git
// dependency, where no hooks should be configured: npm run hooks
import { execFileSync } from "node:child_process";
import { chmodSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const hooksPath = fileURLToPath(new URL("../.githooks", import.meta.url));
const preCommit = fileURLToPath(new URL("../.githooks/pre-commit", import.meta.url));

// A hook git cannot execute is worse than no hook: this script would report success and
// nothing would ever run. The bit is kept here rather than trusted to the checkout.
try {
  if ((statSync(preCommit).mode & 0o111) === 0) chmodSync(preCommit, 0o755);
} catch (error) {
  console.error(`install-hooks: cannot make ${preCommit} executable (${error.message})`);
  process.exit(1);
}
try {
  execFileSync("git", ["config", "core.hooksPath", hooksPath], { stdio: "inherit" });
} catch {
  console.error("install-hooks: git config core.hooksPath failed (not a git checkout?)");
  process.exit(1);
}
if ((statSync(preCommit).mode & 0o111) === 0) {
  console.error(`install-hooks: ${preCommit} is still not executable; commits will skip it`);
  process.exit(1);
}
console.log("install-hooks: commits now run " + hooksPath + "/pre-commit (bypass once: git commit --no-verify)");
