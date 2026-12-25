import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const evalsDir = join(repoRoot, "evals", "budget");

test("every budget eval script passes node --check", () => {
  const files = readdirSync(evalsDir)
    .filter((name) => name.endsWith(".mjs"))
    .sort();
  assert.ok(files.length > 0, "expected at least one .mjs file under evals/budget/");
  for (const name of files) {
    execFileSync(process.execPath, ["--check", join(evalsDir, name)], { stdio: "pipe" });
  }
});
