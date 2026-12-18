import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// CODING_STANDARDS.md ("Host-dependent tests"): tests touching a fixed shared directory under
// tmpdir() (background-terminal's OUTPUT_DIR or subagent's SUBAGENT_ORPHAN_DIR) must isolate
// node:os tmpdir() per file and remove their created roots on teardown.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const workspaceRoots = (rootPackage.workspaces ?? []).filter((dir) => existsSync(join(repoRoot, dir)));

const DEFAULT_ENTRY_IMPORT =
  /\bimport\s+[A-Za-z_$][\w$]*\s*(?:,\s*\{[^}]*\}\s*)?\bfrom\s+["']\.\/(?:subagent|background-terminal)\.js["']/;
const BG_MANAGER_IMPORT =
  /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\bmanager\b[^}]*\}\s*from\s+["']\.\/background-terminal\.js["']/;
const SHARED_DIR_SYMBOLS =
  /\b(?:SUBAGENT_ORPHAN_DIR|reapSubagentOrphans|rehydrateInterruptedTask|runPi|sweepOrphanLogs|reapOrphans|BackgroundManager)\b/;
const LITERAL_FIXED_TMPDIR =
  /\btmpdir\s*\(\s*\)\s*,\s*["'](?:pi-subagent|background-terminal)["']/;

export function touchesSharedTempState(source) {
  return (
    DEFAULT_ENTRY_IMPORT.test(source) ||
    BG_MANAGER_IMPORT.test(source) ||
    SHARED_DIR_SYMBOLS.test(source) ||
    LITERAL_FIXED_TMPDIR.test(source)
  );
}

export function hasIsolatedTmpdir(source) {
  return (
    /\bisolatedTmpdir\s*\(/.test(source) &&
    /\bafterAll\s*\(/.test(source) &&
    /\bremoveIsolatedTmpdir\s*(?:\(\s*\)|\)|,)/.test(source)
  );
}

export function unisolatedTestFiles(files) {
  return files
    .filter(({ content }) => touchesSharedTempState(content) && !hasIsolatedTmpdir(content))
    .map(({ path }) => path);
}

function collectTestFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTestFiles(fullPath));
    else if (entry.name.endsWith(".test.ts")) out.push(fullPath);
  }
  return out;
}

test("tests touching shared temp directories isolate tmpdir() per file", () => {
  const files = workspaceRoots.flatMap((root) =>
    collectTestFiles(join(repoRoot, root)).map((fullPath) => ({
      path: relative(repoRoot, fullPath).replaceAll("\\", "/"),
      content: readFileSync(fullPath, "utf8"),
    })),
  );
  assert.deepEqual(unisolatedTestFiles(files), []);
});

test("flags unisolated tests touching shared temp dirs or default entries", () => {
  assert.deepEqual(
    unisolatedTestFiles([
      {
        path: "subagent/a.test.ts",
        content: 'import subagent from "./subagent.js";\nimport { SUBAGENT_ORPHAN_DIR } from "./subagent.js";',
      },
      {
        path: "background-terminal/b.test.ts",
        content: 'import { manager } from "./background-terminal.js";',
      },
      {
        path: "background-terminal/c.test.ts",
        content: 'const d = join(tmpdir(), "background-terminal");',
      },
      {
        path: "subagent/d.test.ts",
        content: 'import { runPi } from "./subagent.js";',
      },
      {
        path: "subagent/unused-cleanup.test.ts",
        content: [
          'import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";',
          'vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));',
          'import { SUBAGENT_ORPHAN_DIR } from "./subagent.js";',
        ].join("\n"),
      },
    ]),
    ["subagent/a.test.ts", "background-terminal/b.test.ts", "background-terminal/c.test.ts", "subagent/d.test.ts", "subagent/unused-cleanup.test.ts"],
  );
});

test("accepts isolated tests and ignores stateless tests", () => {
  assert.deepEqual(
    unisolatedTestFiles([
      {
        path: "subagent/ok.test.ts",
        content: [
          'import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";',
          'vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));',
          "afterAll(removeIsolatedTmpdir);",
          'import register, { SUBAGENT_ORPHAN_DIR } from "./subagent.js";',
        ].join("\n"),
      },
      {
        path: "subagent/command.test.ts",
        content: 'import { tmpdir } from "node:os";\nimport { runSubagentCommand, subagentManager } from "./subagent.js";',
      },
      {
        path: "background-terminal/execution.test.ts",
        content: 'import { createBackgroundBashOperations } from "./background-terminal.js";',
      },
    ]),
    [],
  );
});
