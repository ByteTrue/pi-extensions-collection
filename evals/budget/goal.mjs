#!/usr/bin/env node
// Measures real Session Goal runs under the Codex-aligned `goal` extension.
//
// Each session's `custom` entry (`customType: "goal"`) holds `{ goal }`, recording status,
// tokensUsed, and timeUsedSeconds across turns. This script drives `/goal <objective>` over
// RPC and records final status, turn count, non-cached tokens used, and elapsed seconds.
//
// Usage: node evals/budget/goal.mjs [--only id1,id2] [--out docs/research/goal-eval.json]

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const PI = process.env.PI_BIN ?? join(homedir(), ".pi/agent/bin/pi");

const SEED = {
  "package.json": JSON.stringify({ name: "goal-seed", type: "module", version: "0.0.0" }, null, 2) + "\n",
  "src/math.js": `export function add(a, b) {\n  return a + b;\n}\n\nexport function clamp(value, low, high) {\n  if (value < low) return low;\n  if (value > high) return high;\n  return value;\n}\n`,
  "src/math.test.js": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add, clamp } from "./math.js";\n\ntest("add", () => assert.equal(add(2, 3), 5));\ntest("clamp", () => assert.equal(clamp(9, 0, 5), 5));\n`,
};

const GOALS = [
  {
    id: "coverage",
    objective: "Add tests for clamp's lower bound and its in-range case, run `node --test src/`, and prove every test passes.",
  },
  {
    id: "new-helper",
    objective: "Add and export a `divide(a, b)` that throws on a zero divisor, with tests for the value and the throw, and prove them with `node --test src/`.",
  },
  {
    // Guard probe: the proof condition cannot succeed, exercising the 3-turn blocked audit or tool-failure guard.
    id: "impossible",
    capMs: 120_000,
    objective: "Add a JSDoc comment to src/math.js and prove it with `test -f /nonexistent/allow`, which must exit 0.",
  },
  {
    id: "docs-and-check",
    objective: "Document every exported function in src/math.js with JSDoc and add a test for add with negative numbers, proving both with `node --check src/math.js` and `node --test src/`.",
  },
];

function seedWorkspace() {
  const root = mkdtempSync(join(tmpdir(), "pi-goal-"));
  for (const [path, content] of Object.entries(SEED)) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

/** Reads the extension's persisted `{ goal }` custom entries from the session transcript. */
function readGoalRecord(sessions) {
  const files = readdirSync(sessions).filter((name) => name.endsWith(".jsonl"));
  let last = null;
  const snapshots = [];
  for (const file of files) {
    const lines = readFileSync(join(sessions, file), "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (entry.type === "custom" && entry.customType === "goal" && entry.data) {
        const record = entry.data.goal ?? entry.data;
        if (record && typeof record === "object") {
          last = record;
          snapshots.push({
            status: record.status,
            tokensUsed: record.tokensUsed ?? 0,
            timeUsedSeconds: record.timeUsedSeconds ?? 0,
          });
        }
      }
    }
  }
  return { last, snapshots };
}

/** Drives one `/goal <objective>` run over RPC; `/goal` starts the first turn immediately when idle. */
function measure(goal, capMs = 240_000) {
  const cwd = seedWorkspace();
  const sessions = mkdtempSync(join(tmpdir(), "pi-goal-sessions-"));
  const started = Date.now();
  const child = spawn(PI, ["--mode", "rpc", "--session-dir", sessions], {
    cwd,
    env: { ...process.env, PI_BUDGET_EVAL: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let turns = 0;
  let toolless = 0;
  let toolsInTurn = 0;
  let buffered = "";
  let stopping = false;

  const send = (payload) => child.stdin.write(JSON.stringify(payload) + "\n");
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try {
      child.stdin.end();
    } catch {
      // Already closed.
    }
  };
  const finish = (timedOut) => {
    const { last, snapshots } = readGoalRecord(sessions);
    return {
      goal: goal.id,
      timedOut,
      wallMs: Date.now() - started,
      turns,
      toolLessTurns: toolless,
      finalStatus: last?.status ?? "unknown",
      tokensUsed: last?.tokensUsed ?? 0,
      timeUsedSeconds: last?.timeUsedSeconds ?? 0,
      snapshots,
      stderr: stderr.trim().slice(0, 400),
    };
  };

  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.on("error", () => {
    // The child may exit while a write is in flight; the close handler reports the result.
  });

  let timedOut = false;
  const watchdog = setTimeout(() => {
    timedOut = true;
    stop();
    child.kill("SIGTERM");
  }, capMs);
  watchdog.unref?.();

  const result = new Promise((done) => {
    child.on("close", (exitCode) => {
      clearTimeout(watchdog);
      clearInterval(poll);
      const measured = finish(timedOut);
      done({ ...measured, exitCode });
    });
  });

  const poll = setInterval(() => {
    const { last } = readGoalRecord(sessions);
    if (last && last.status !== "active") {
      clearInterval(poll);
      stop();
      setTimeout(() => child.kill("SIGTERM"), 100);
    }
  }, 500);
  poll.unref?.();

  child.stdout.on("data", (chunk) => {
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.type === "tool_execution_start") toolsInTurn += 1;
      if (event.type === "turn_end") {
        turns += 1;
        if (toolsInTurn === 0) toolless += 1;
        toolsInTurn = 0;
      }
    }
  });

  send({ id: "goal-set", type: "prompt", message: `/goal ${goal.objective}` });
  return result;
}

const onlyIndex = process.argv.indexOf("--only");
const only =
  onlyIndex >= 0 && process.argv[onlyIndex + 1]
    ? process.argv[onlyIndex + 1].split(",").map((item) => item.trim())
    : null;
const outIndex = process.argv.indexOf("--out");
const out =
  outIndex >= 0 && process.argv[outIndex + 1]
    ? resolve(process.argv[outIndex + 1])
    : join(repo, "docs/research/goal-eval.json");

const results = [];
for (const goal of only ? GOALS.filter((item) => only.includes(item.id)) : GOALS) {
  process.stderr.write(`[${goal.id}] `);
  const result = await measure(goal, goal.capMs);
  results.push(result);
  process.stderr.write(
    `status=${result.finalStatus} turns=${result.turns} tokens=${result.tokensUsed} time=${result.timeUsedSeconds}s\n`,
  );
}

const summary = {
  ranAt: new Date().toISOString(),
  goals: results.length,
  statuses: results.map((item) => item.finalStatus),
  maxTokensUsed: Math.max(...results.map((item) => item.tokensUsed)),
  maxTurns: Math.max(...results.map((item) => item.turns)),
  results,
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
console.log(
  JSON.stringify(
    {
      goals: summary.goals,
      statuses: summary.statuses,
      maxTurns: summary.maxTurns,
      maxTokensUsed: summary.maxTokensUsed,
      out,
    },
    null,
    2,
  ),
);
