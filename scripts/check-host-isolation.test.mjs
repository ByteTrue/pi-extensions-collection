import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const roots = [...(rootPackage.workspaces ?? []), "shared"].filter((dir) =>
  existsSync(join(repoRoot, dir)),
);
const bannedPattern = /\b(byspace|paseo)\b|bytetrue\./i;

function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(fullPath));
    } else if (/\.(ts|js|mjs|md|json)$/.test(entry.name)) {
      out.push(fullPath);
    }
  }
  return out;
}

test("extensions contain no host-coupled identifiers", () => {
  const hits = [];
  for (const root of roots) {
    for (const file of collectFiles(join(repoRoot, root))) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, idx) => {
        if (bannedPattern.test(line)) {
          hits.push(`${relative(repoRoot, file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
  }
  assert.deepEqual(hits, []);
});
