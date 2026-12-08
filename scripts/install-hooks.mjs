#!/usr/bin/env node
// Points git at this repo's .githooks directory, so commits run the fast local
// gates. Opt-in per clone because the package is also installed as a git
// dependency, where no hooks should be configured: npm run hooks
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const hooksPath = fileURLToPath(new URL("../.githooks", import.meta.url));
try {
  execFileSync("git", ["config", "core.hooksPath", hooksPath], { stdio: "inherit" });
} catch {
  console.error("install-hooks: git config core.hooksPath failed (not a git checkout?)");
  process.exit(1);
}
console.log("install-hooks: commits now run " + hooksPath + "/pre-commit (bypass once: git commit --no-verify)");
