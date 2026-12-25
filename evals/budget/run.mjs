#!/usr/bin/env node
// Measures the three active budget constants against real Pi runs instead of guesses:
//   goal MAX_ROUNDS (50), goal MAX_STALLS (3), subagent's stall watchdog (10 min).
// Context/compaction metrics are still recorded for historical comparison with the removed
// auto-compact 400k threshold (see docs/adr/0008-drop-auto-compact-extension.md).
//
// Every number here comes from the event stream of a real run: `turn_end` counts a round,
// `tool_execution_start` counts a tool call, an assistant message's input+cacheRead is the
// context it carried, and the arrival gap between two events is what the stall watchdog sees.
//
// Usage: node evals/budget/run.mjs [--only a,b] [--out docs/research/budget-eval.json]
// Requires the `pi` binary; runs in a scratch workspace so nothing in the repository changes.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const PI = process.env.PI_BIN ?? join(homedir(), ".pi/agent/bin/pi");

// A seed project every task starts from: small enough to read in one turn, big enough that a
// task can need several. `node --test` and `node --check` are the checks; no install step.
const SEED = {
  "package.json": JSON.stringify({ name: "budget-seed", type: "module", version: "0.0.0" }, null, 2) + "\n",
  "src/math.js": `export function add(a, b) {\n  return a + b;\n}\n\nexport function multiply(a, b) {\n  let total = 0;\n  for (let i = 0; i < b; i++) total = add(total, a);\n  return total;\n}\n\nexport function clamp(value, low, high) {\n  if (value < low) return low;\n  if (value > high) return high;\n  return value;\n}\n`,
  "src/strings.js": `export function slugify(text) {\n  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-");\n}\n\nexport function titleCase(text) {\n  return text.replace(/\\w\\S*/g, (word) => word[0].toUpperCase() + word.slice(1).toLowerCase());\n}\n`,
  "src/math.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add, multiply, clamp } from "./math.js";\n\ntest("add", () => assert.equal(add(2, 3), 5));\ntest("multiply", () => assert.equal(multiply(4, 3), 12));\ntest("clamp", () => assert.equal(clamp(9, 0, 5), 5));\n`,
  "README.md": `# budget-seed\n\nSmall JavaScript project used to measure agent budgets.\n\n- \`src/math.js\` - arithmetic helpers\n- \`src/strings.js\` - string helpers\n- \`src/math.test.js\` - tests for math helpers\n`,
};

// Tasks are ordered by how much work they need. A run's cost is dominated by turns, not by
// any single turn, so the set spans one-turn answers to multi-file edits.
const TASKS = [
  { id: "read-value", tier: "trivial", prompt: "Read src/math.js and reply with the name of the third exported function and nothing else." },
  { id: "list-tree", tier: "trivial", prompt: "List the files in this project (including src/). Reply with just the paths." },
  { id: "grep-symbol", tier: "trivial", prompt: "Which file defines slugify? Reply with the path only." },
  { id: "run-tests", tier: "trivial", prompt: "Run the tests with `node --test src/`. Reply with the pass count only." },
  {
    id: "add-constant",
    tier: "medium",
    prompt: "Add an exported constant `MAX_SIDES = 6` to src/math.js next to the existing exports, then verify the module still parses with `node --check`. Reply with the check result.",
  },
  {
    id: "add-test",
    tier: "medium",
    prompt: "Add a test to src/math.test.js covering clamp's lower bound, then run `node --test src/` and reply with the pass count.",
  },
  {
    id: "fix-bug",
    tier: "medium",
    prompt: "multiply() is implemented with a loop. Replace it with a direct computation that keeps the existing test green, then run `node --test src/` and reply with the pass count.",
  },
  {
    id: "add-function",
    tier: "medium",
    prompt: "Add and export a `divide(a, b)` function to src/math.js that throws on a zero divisor, plus a test for both the value and the throw. Run `node --test src/` and reply with the pass count.",
  },
  {
    id: "multi-file",
    tier: "hard",
    prompt: "Create src/strings.test.js covering slugify and titleCase (three assertions each), run `node --test src/`, and fix anything the tests reveal. Reply with the final pass count.",
  },
  {
    id: "refactor-dup",
    tier: "hard",
    prompt: "src/math.js has a fold-like loop in multiply. Extract a `reduceRange(times, fn)` helper into a new src/range.js, use it from multiply, and keep every test green. Reply with the pass count.",
  },
  {
    id: "harden-input",
    tier: "hard",
    prompt: "Make slugify collapse repeated separators and trim leading/trailing dashes, add tests for those cases, and keep existing tests green. Reply with the pass count.",
  },
  {
    id: "document-module",
    tier: "hard",
    prompt: "Add a JSDoc comment to every exported function in src/math.js and src/strings.js stating parameters and return value, then run `node --check` on both. Reply with the check results.",
  },
];

function parseArgs(argv) {
  const args = { only: null, out: null, repeats: 1 };
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index];
    const value = argv[index + 1];
    if (name === "--only") args.only = value.split(",").map((item) => item.trim()).filter(Boolean);
    else if (name === "--out") args.out = value;
    else if (name === "--repeats") args.repeats = Math.max(1, Number(value) || 1);
    else if (name === "--help") {
      console.log("node evals/budget/run.mjs [--only id,id] [--out file.json] [--repeats n]");
      process.exit(0);
    }
  }
  return args;
}

// The heavy tasks need a codebase that takes real work to change: two callers of one API, a
// planted defect in each, and tests that cover only part of it.
const BIG_SEED = {
  "package.json": JSON.stringify({ name: "budget-big", type: "module", version: "0.0.0" }, null, 2) + "\n",
  "src/parse.js": `export function parseRecord(line) {\n  const [id, name, amount] = line.split(",");\n  return { id, name, amount: Number(amount) };\n}\n\nexport function parseAll(text) {\n  return text.split("\\n").filter(Boolean).map(parseRecord);\n}\n`,
  "src/validate.js": `import { parseRecord } from "./parse.js";\n\nexport function validateRecord(record) {\n  if (!record.id) return "missing id";\n  if (!record.name) return "missing name";\n  if (Number.isNaN(record.amount)) return "bad amount";\n  return null;\n}\n\nexport function validateLine(line) {\n  return validateRecord(parseRecord(line));\n}\n`,
  "src/report.js": `import { parseAll } from "./parse.js";\nimport { validateRecord } from "./validate.js";\n\nexport function summarize(text) {\n  const records = parseAll(text);\n  const bad = records.filter((record) => validateRecord(record) !== null);\n  const good = records.filter((record) => validateRecord(record) === null);\n  const total = good.reduce((sum, record) => sum + record.amount, 0);\n  return { count: records.length, good: good.length, bad: bad.length, total };\n}\n`,
  "src/parse.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { parseRecord } from "./parse.js";\n\ntest("parses a line", () => assert.deepEqual(parseRecord("1,tea,3"), { id: "1", name: "tea", amount: 3 }));\n`,
  "src/report.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { summarize } from "./report.js";\n\ntest("counts good and bad", () => {\n  assert.deepEqual(summarize("1,tea,3\\n,bread,2"), { count: 2, good: 1, bad: 1, total: 3 });\n});\n`,
  "README.md": "# budget-big\n\n- src/parse.js - record parsing\n- src/validate.js - record validation\n- src/report.js - aggregates records\n",
};

const BIG_TASKS = [
  {
    id: "three-modules",
    tier: "heavy",
    seed: "big",
    prompt:
      "Add a src/format.js with `formatRow(record)` and `formatSummary(summary)` plus a test file for both, and make `summarize` reject a record whose amount is not finite while keeping every existing test green. Prove it with `node --test src/`. Reply with the pass count.",
  },
  {
    id: "hunt-defects",
    tier: "heavy",
    seed: "big",
    prompt:
      "This project has at least two real defects in how it handles blank and malformed lines. Find them, add a failing test for each before fixing it, fix them, and prove the result with `node --test src/`. Reply with the pass count and the defects you found.",
  },
  {
    id: "add-api",
    tier: "heavy",
    seed: "big",
    prompt:
      "Add `parseHeader(line)` to src/parse.js that reads a `#name` header and throws on anything else, wire it into parseAll so a leading header line is skipped, add tests for both the throw and the skip, and prove everything with `node --test src/`. Reply with the pass count.",
  },
];

function seedWorkspace(profile) {
  const root = mkdtempSync(join(tmpdir(), "pi-budget-"));
  const files = profile === "big" ? BIG_SEED : SEED;
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

/** One real run. Returns the metrics the budget constants (and context usage) are judged on. */
async function measure(task, attempt) {
  const cwd = seedWorkspace(task.seed);
  const sessions = mkdtempSync(join(tmpdir(), "pi-budget-sessions-"));
  const started = Date.now();
  const child = spawn(PI, ["-p", "--mode", "json", "--session-dir", sessions, task.prompt], {
    cwd,
    env: { ...process.env, PI_BUDGET_EVAL: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let buffer = "";
  let stderr = "";
  const turns = [];
  const toolCalls = [];
  const gaps = [];
  let lastArrival = Date.now();
  let peakContext = 0;
  let compactions = 0;

  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const handle = (event) => {
    const arrival = Date.now();
    gaps.push(arrival - lastArrival);
    lastArrival = arrival;
    if (event.type === "turn_end") turns.push(event);
    else if (event.type === "tool_execution_start") toolCalls.push(event.toolName ?? event.name ?? "?");
    else if (event.type === "message_end" && event.message?.role === "assistant") {
      const usage = event.message.usage ?? {};
      peakContext = Math.max(peakContext, (usage.input ?? 0) + (usage.cacheRead ?? 0));
    }
    if (String(event.type).includes("compact")) compactions += 1;
  };

  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        handle(JSON.parse(line));
      } catch {
        // A non-JSON line is a harness problem, not a measurement: keep going.
      }
    }
  });

  const exitCode = await new Promise((done) => child.on("close", done));
  const sorted = [...gaps].sort((a, b) => a - b);
  const percentile = (fraction) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] : 0);
  return {
    task: task.id,
    tier: task.tier,
    attempt,
    exitCode,
    wallMs: Date.now() - started,
    turns: turns.length,
    toolCalls: toolCalls.length,
    peakContext,
    compactions,
    gapP50: percentile(0.5),
    gapP95: percentile(0.95),
    gapMax: sorted.at(-1) ?? 0,
    stderr: stderr.trim().slice(0, 400),
  };
}

const args = parseArgs(process.argv.slice(2));
const allTasks = [...TASKS, ...BIG_TASKS];
const selected = args.only ? allTasks.filter((task) => args.only.includes(task.id)) : allTasks;
if (!selected.length) {
  console.error(`No task matched ${args.only?.join(",")}`);
  process.exit(1);
}
if (!existsSync(PI)) {
  console.error(`No pi binary at ${PI}; set PI_BIN.`);
  process.exit(1);
}

const results = [];
for (const task of selected) {
  for (let attempt = 1; attempt <= args.repeats; attempt++) {
    process.stderr.write(`[${task.id} ${attempt}/${args.repeats}] `);
    const result = await measure(task, attempt);
    results.push(result);
    process.stderr.write(`turns=${result.turns} tools=${result.toolCalls} peak=${result.peakContext} gapMax=${result.gapMax}ms\n`);
  }
}

const summary = {
  ranAt: new Date().toISOString(),
  // Paths stay out of the committed artifact: they are the author's machine, not a measurement.
  pi: "pi",
  tasks: results.length,
  turns: { max: Math.max(...results.map((item) => item.turns)), values: results.map((item) => item.turns).sort((a, b) => a - b) },
  toolCalls: { max: Math.max(...results.map((item) => item.toolCalls)) },
  peakContext: { max: Math.max(...results.map((item) => item.peakContext)) },
  gapMs: { p95: Math.max(...results.map((item) => item.gapP95)), max: Math.max(...results.map((item) => item.gapMax)) },
  compactions: results.reduce((total, item) => total + item.compactions, 0),
  results,
};

const out = args.out
  ? resolve(args.out)
  : join(repo, "docs/research/budget-eval.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify({ tasks: summary.tasks, turns: summary.turns, peakContext: summary.peakContext, gapMs: summary.gapMs, compactions: summary.compactions, out }, null, 2));
