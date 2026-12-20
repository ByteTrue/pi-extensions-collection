import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// CODING_STANDARDS.md ("Host-dependent tests"): prefer injectable per-test roots (storageDir,
// orphanDir, worktreeRoot, resultRoot, supervisor). Tests that still touch default OS temp state
// (default extension entry points, default runtime/manager/runner singletons, default orphan or
// worktree helpers, or literal tmpdir()/"background-terminal"|"pi-subagent") must isolate
// node:os tmpdir() per file and remove their created roots on teardown.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
const workspaceRoots = (rootPackage.workspaces ?? []).filter((dir) => existsSync(join(repoRoot, dir)));

const DEFAULT_SUBAGENT_IMPORT =
  /\bimport\s+[A-Za-z_$][\w$]*\s*(?:,\s*\{[^}]*\}\s*)?\bfrom\s+["']\.\/subagent\.js["']/;
const DEFAULT_BG_IMPORT =
  /\bimport\s+([A-Za-z_$][\w$]*)\s*(?:,\s*\{[^}]*\}\s*)?\bfrom\s+["']\.\/background-terminal\.js["']/g;
const NAMESPACE_ENTRY_IMPORT =
  /\bimport\s+\*\s+as\s+[A-Za-z_$][\w$]*\s+from\s+["']\.\/(?:subagent|background-terminal)\.js["']/;
const DYNAMIC_ENTRY_IMPORT = /\bimport\s*\(\s*["']\.\/(?:subagent|background-terminal)\.js["']\s*\)/;
const BG_MANAGER_IMPORT =
  /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\bmanager\b[^}]*\}\s*from\s+["']\.\/background-terminal\.js["']/;
const DEFAULT_STATE_IMPORT =
  /\bimport\s+(?:[A-Za-z_$][\w$]*\s*,\s*)?\{[^}]*\b(?:reapSubagentOrphans|runPi|sweepOrphanLogs|reapOrphans|rpcRunner|createDefaultBackgroundTerminalRuntime)\b[^}]*\}\s*from\s+["']\.\/(?:subagent|background-terminal|task-coordinator|rpc-runner)\.js["']/;
const DEFAULT_STATE_SYMBOLS =
  /(?<!\.)\b(?:reapSubagentOrphans|runPi|sweepOrphanLogs|reapOrphans|createDefaultBackgroundTerminalRuntime)\b/;
const LITERAL_FIXED_TMPDIR =
  /\btmpdir\s*\(\s*\)\s*,\s*["'](?:pi-subagent|background-terminal)["']/;

function stripComments(source) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        out += source[i] === "\n" ? "\n" : " ";
        i++;
      }
      if (i < source.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripStringLiterals(code) {
  let out = "";
  let quote = null;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\" && i + 1 < code.length) {
        out += "  ";
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += ch;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    }
    out += ch;
  }
  return out;
}

function stripImportStatements(code) {
  return code.replace(/^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["'][^"']+["'];?/gm, (match) =>
    match.replace(/[^\n]/g, " "),
  );
}

function splitCallArgs(code, openParenIndex) {
  const args = [];
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote = null;
  let start = openParenIndex + 1;
  for (let i = openParenIndex + 1; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\" && i + 1 < code.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") {
      if (depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
        const tail = code.slice(start, i).trim();
        if (tail.length > 0) args.push(tail);
        return { args, end: i, closed: true };
      }
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  return { args: [], end: code.length, closed: false };
}

function findCalls(code, pattern) {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  const calls = [];
  for (let match = re.exec(code); match !== null; match = re.exec(code)) {
    const openParen = match.index + match[0].length - 1;
    calls.push(splitCallArgs(code, openParen));
  }
  return calls;
}

function hasTopLevelObjectKeys(arg, requiredKeys, mode = "any") {
  if (!arg) return false;
  const trimmed = arg.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const inner = trimmed.slice(1, -1);
  const keys = new Set();
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let quote = null;
  let start = 0;
  const recordProp = (segment) => {
    const m = /^\s*([A-Za-z_$][\w$]*)\s*(?::|$)/.exec(segment);
    if (m) keys.add(m[1]);
  };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === "\\" && i + 1 < inner.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    else if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "," && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      recordProp(inner.slice(start, i));
      start = i + 1;
    }
  }
  recordProp(inner.slice(start));
  return mode === "all"
    ? requiredKeys.every((key) => keys.has(key))
    : requiredKeys.some((key) => keys.has(key));
}

function hasUnisolatedDefaultBgUse(code, codeWithoutImports) {
  for (const match of code.matchAll(DEFAULT_BG_IMPORT)) {
    const alias = match[1];
    const refRe = new RegExp(`(?<!\\.)\\b${alias}\\b`, "g");
    for (let ref = refRe.exec(codeWithoutImports); ref !== null; ref = refRe.exec(codeWithoutImports)) {
      const after = codeWithoutImports.slice(ref.index + alias.length);
      const openMatch = /^\s*\(/.exec(after);
      if (!openMatch) return true;
      const call = splitCallArgs(codeWithoutImports, ref.index + alias.length + openMatch[0].length - 1);
      if (!call.closed || call.args.length < 2) return true;
      if (!hasTopLevelObjectKeys(call.args[1], ["runtime", "storageDir", "supervisor"], "any")) {
        return true;
      }
    }
  }
  return false;
}

function hasUnisolatedCall(code, pattern, isIsolated) {
  return findCalls(code, pattern).some((call) => !call.closed || !isIsolated(call.args));
}

export function touchesSharedTempState(source) {
  const code = stripComments(source);
  const body = stripImportStatements(code);
  const bodySymbols = stripStringLiterals(body);
  const redirectsTmpEnv =
    /\bprocess\.env\.TMPDIR\s*=/.test(body) && /\bprocess\.env\.TEMP\s*=/.test(body);
  return (
    DEFAULT_SUBAGENT_IMPORT.test(code) ||
    NAMESPACE_ENTRY_IMPORT.test(code) ||
    DYNAMIC_ENTRY_IMPORT.test(code) ||
    BG_MANAGER_IMPORT.test(code) ||
    LITERAL_FIXED_TMPDIR.test(body) ||
    DEFAULT_STATE_IMPORT.test(code) ||
    DEFAULT_STATE_SYMBOLS.test(bodySymbols) ||
    hasUnisolatedDefaultBgUse(code, body) ||
    hasUnisolatedCall(body, /\bnew\s+BackgroundManager\s*\(/, (args) =>
      hasTopLevelObjectKeys(args[0], ["storageDir", "supervisor"], "any"),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\bcreateBackgroundTerminalRuntime\s*\(/, (args) =>
      hasTopLevelObjectKeys(args[0], ["storageDir", "supervisor"], "any"),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\bcreateTaskCoordinator\s*\(/, (args) =>
      hasTopLevelObjectKeys(args[0], ["orphanDir", "worktreeRoot"], "all"),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\bcreateRpcRunner\s*\(/, (args) =>
      hasTopLevelObjectKeys(args[0], ["supervisor", "resultRoot"], "all"),
    ) ||
    (!redirectsTmpEnv &&
      hasUnisolatedCall(body, /(?<!\.)\bsubagentOrphanDir\s*\(/, (args) =>
        Boolean(args[0]?.trim()),
      )) ||
    hasUnisolatedCall(body, /(?<!\.)\brehydrateInterruptedTask\s*\(/, (args) =>
      Boolean(args[2]?.trim()),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\bcreateWorktree\s*\(/, (args) =>
      hasTopLevelObjectKeys(args[2], ["worktreeRoot"], "any"),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\bsweepOrphanedWorktrees\s*\(/, (args) =>
      Boolean(args[0]?.trim()),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\bfindOrphanedWorktrees\s*\(/, (args) =>
      Boolean(args[0]?.trim()),
    ) ||
    hasUnisolatedCall(body, /(?<!\.)\brememberWorktreeRepo\s*\(/, (args) =>
      Boolean(args[1]?.trim()),
    )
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

test("tests touching default OS temp state isolate tmpdir() per file", () => {
  const files = workspaceRoots.flatMap((root) =>
    collectTestFiles(join(repoRoot, root)).map((fullPath) => ({
      path: relative(repoRoot, fullPath).replaceAll("\\", "/"),
      content: readFileSync(fullPath, "utf8"),
    })),
  );
  assert.deepEqual(unisolatedTestFiles(files), []);
});

test("flags unisolated tests touching default OS temp paths or uninjected factories", () => {
  assert.deepEqual(
    unisolatedTestFiles([
      {
        path: "subagent/default-entry.test.ts",
        content: 'import subagent from "./subagent.js";\nimport { subagentOrphanDir } from "../shared/process-supervision.js";\nsubagentOrphanDir();',
      },
      {
        path: "subagent/dynamic-import.test.ts",
        content: 'const mod = await import("./subagent.js");',
      },
      {
        path: "background-terminal/default-manager.test.ts",
        content: 'import { manager } from "./background-terminal.js";',
      },
      {
        path: "background-terminal/default-register-no-opts.test.ts",
        content: [
          'import registerBackgroundTerminal from "./background-terminal.js";',
          "registerBackgroundTerminal(pi);",
        ].join("\n"),
      },
      {
        path: "background-terminal/default-register-ops-only.test.ts",
        content: [
          'import registerBackgroundTerminal from "./background-terminal.js";',
          "registerBackgroundTerminal(pi, { operations: fakeOps });",
        ].join("\n"),
      },
      {
        path: "background-terminal/default-register-bare-ref.test.ts",
        content: [
          'import registerBackgroundTerminal from "./background-terminal.js";',
          "createExtensionHarness(registerBackgroundTerminal);",
        ].join("\n"),
      },
      {
        path: "background-terminal/default-register-nested-key.test.ts",
        content: [
          'import registerBackgroundTerminal from "./background-terminal.js";',
          "registerBackgroundTerminal(pi, { operations: { storageDir: fakeDir } });",
        ].join("\n"),
      },
      {
        path: "background-terminal/default-bg-manager.test.ts",
        content: [
          'import { BackgroundManager } from "./runtime.js";',
          "const m = new BackgroundManager({ tasks: new Map() });",
        ].join("\n"),
      },
      {
        path: "background-terminal/default-runtime.test.ts",
        content: [
          'import { createBackgroundTerminalRuntime } from "./runtime.js";',
          "const rt = createBackgroundTerminalRuntime({ operations: fakeOps });",
        ].join("\n"),
      },
      {
        path: "background-terminal/literal-tmpdir.test.ts",
        content: 'const d = join(tmpdir(), "background-terminal");',
      },
      {
        path: "background-terminal/default-reap.test.ts",
        content: 'import { reapOrphans } from "./background-terminal.js";\nawait reapOrphans();',
      },
      {
        path: "subagent/default-rpc-runner.test.ts",
        content: 'import { rpcRunner } from "./rpc-runner.js";\nawait rpcRunner.run(req);',
      },
      {
        path: "subagent/default-create-rpc-runner.test.ts",
        content: 'import { createRpcRunner } from "./rpc-runner.js";\ncreateRpcRunner({ supervisor });',
      },
      {
        path: "subagent/default-coordinator.test.ts",
        content: 'import { createTaskCoordinator } from "./task-coordinator.js";\ncreateTaskCoordinator({ orphanDir });',
      },
      {
        path: "subagent/default-rehydrate.test.ts",
        content: 'rehydrateInterruptedTask("sub_1", "parent");',
      },
      {
        path: "subagent/default-worktree.test.ts",
        content: 'await createWorktree(repo, "sub_1");',
      },
      {
        path: "subagent/default-sweep-worktree.test.ts",
        content: "await sweepOrphanedWorktrees();",
      },
      {
        path: "subagent/default-find-worktree.test.ts",
        content: "findOrphanedWorktrees();",
      },
      {
        path: "subagent/default-remember-repo.test.ts",
        content: "rememberWorktreeRepo(repo);",
      },
      {
        path: "subagent/unused-cleanup.test.ts",
        content: [
          'import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";',
          'vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));',
          'import { subagentOrphanDir } from "../shared/process-supervision.js";',
          "subagentOrphanDir();",
        ].join("\n"),
      },
    ]),
    [
      "subagent/default-entry.test.ts",
      "subagent/dynamic-import.test.ts",
      "background-terminal/default-manager.test.ts",
      "background-terminal/default-register-no-opts.test.ts",
      "background-terminal/default-register-ops-only.test.ts",
      "background-terminal/default-register-bare-ref.test.ts",
      "background-terminal/default-register-nested-key.test.ts",
      "background-terminal/default-bg-manager.test.ts",
      "background-terminal/default-runtime.test.ts",
      "background-terminal/literal-tmpdir.test.ts",
      "background-terminal/default-reap.test.ts",
      "subagent/default-rpc-runner.test.ts",
      "subagent/default-create-rpc-runner.test.ts",
      "subagent/default-coordinator.test.ts",
      "subagent/default-rehydrate.test.ts",
      "subagent/default-worktree.test.ts",
      "subagent/default-sweep-worktree.test.ts",
      "subagent/default-find-worktree.test.ts",
      "subagent/default-remember-repo.test.ts",
      "subagent/unused-cleanup.test.ts",
    ],
  );
});

test("accepts isolated default-path tests, injected-root tests, and stateless tests", () => {
  assert.deepEqual(
    unisolatedTestFiles([
      {
        path: "subagent/isolated-default.test.ts",
        content: [
          'import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";',
          'vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));',
          "afterAll(removeIsolatedTmpdir);",
          'import register from "./subagent.js";',
          'import { subagentOrphanDir } from "../shared/process-supervision.js";',
          "subagentOrphanDir();",
        ].join("\n"),
      },
      {
        path: "background-terminal/injected-runtime.test.ts",
        content: [
          'import registerBackgroundTerminal from "./background-terminal.js";',
          'import { createBackgroundTerminalRuntime } from "./runtime.js";',
          "const runtime = createBackgroundTerminalRuntime({ storageDir });",
          "createExtensionHarness((pi) => registerBackgroundTerminal(pi, { runtime }));",
          "await runtime.reapOrphans();",
          "runtime.sweepOrphanLogs();",
        ].join("\n"),
      },
      {
        path: "background-terminal/injected-storage.test.ts",
        content: [
          'import registerBackgroundTerminal from "./background-terminal.js";',
          'import { BackgroundManager } from "./runtime.js";',
          "registerBackgroundTerminal(pi, { storageDir: dir });",
          "const manager = new BackgroundManager({ storageDir: dir });",
        ].join("\n"),
      },
      {
        path: "subagent/injected-coordinator.test.ts",
        content: [
          'import { createTaskCoordinator } from "./task-coordinator.js";',
          'import { createRpcRunner } from "./rpc-runner.js";',
          "const rpcRunner = createRpcRunner({ supervisor, resultRoot });",
          "const coordinator = createTaskCoordinator({ rpcRunner, orphanDir, worktreeRoot });",
        ].join("\n"),
      },
      {
        path: "subagent/injected-worktree.test.ts",
        content: [
          'import { createWorktree, findOrphanedWorktrees, rememberWorktreeRepo, sweepOrphanedWorktrees } from "./worktree.js";',
          'await createWorktree(repo, "sub_1", { worktreeRoot: root });',
          "findOrphanedWorktrees(root);",
          "rememberWorktreeRepo(repo, { worktreeRoot: root });",
          "await sweepOrphanedWorktrees({ worktreeRoot: root });",
          'rehydrateInterruptedTask("sub_1", "parent", orphanDir);',
          "subagentOrphanDir(root);",
        ].join("\n"),
      },
      {
        path: "subagent/command.test.ts",
        content: 'import { tmpdir } from "node:os";\nimport { runSubagentCommand, subagentManager } from "./subagent.js";',
      },
      {
        path: "background-terminal/execution.test.ts",
        content: 'import { createBackgroundBashOperations } from "./runtime.js";',
      },
    ]),
    [],
  );
});
