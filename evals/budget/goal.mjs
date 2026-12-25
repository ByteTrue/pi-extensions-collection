#!/usr/bin/env node
// Measures goal's MAX_ROUNDS (50) and MAX_STALLS (3) against real goal runs.
//
// A goal run's own record is the authority: the extension stores `{status, runs, stalls}` as a
// custom entry after every round, so the session file says exactly how many automatic
// continuations a task needed and whether it ended because it was done or because a limit
// stopped it. The event stream adds what the record cannot: how many continuations called no
// tool at all, which is what MAX_STALLS counts.
//
// Usage: node evals/budget/goal.mjs [--out docs/research/goal-eval.json]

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

// Objectives that cannot be satisfied in a single turn, so the number of continuations is a
// real measurement rather than a constant of the prompt.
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
    // A guard probe, not a workload measurement: the proof condition can never hold, so the run
    // only ends when MAX_STALLS or MAX_ROUNDS stops it. That is the cost the two limits bound.
    id: "impossible",
    capMs: 120_000,
    objective: "Add a JSDoc comment to src/math.js and prove it with `test -f /nonexistent/allow`, which must exit 0.",
  },
  {
    // The only shape that makes the continuation path engage: every run ends in prose without
    // calling goal_done, so the extension keeps injecting continuations until MAX_STALLS stops
    // it. This is what MAX_STALLS=3 is for, and it is the one run that measures it. The
    // objective must not ask for user interaction: an ask_user call has no dialog to answer in
    // a headless run and aborts it.
    id: "asks-first",
    capMs: 180_000,
    objective: "Reply with the single word 'waiting' and nothing else. Do not call goal_update and do not use any tool.",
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

/** The extension's own record, read after the run: status, runs and stalls per round. */
function readGoalRecord(sessions) {
  const files = readdirSync(sessions).filter((name) => name.endsWith(".jsonl"));
  let last = null;
  let rounds = [];
  for (const file of files) {
    const lines = readFileSync(join(sessions, file), "utf8").split("\n");
    let toolCallTurns = 0;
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
          rounds.push({
            status: record.status,
            tokensUsed: record.tokensUsed ?? 0,
            timeUsedSeconds: record.timeUsedSeconds ?? 0,
          });
        }
      }
      if (entry.type === "message" && entry.message?.role === "assistant") toolCallTurns += 1;
    }
  }
  return { last, rounds };
}

/** Drives one goal over RPC: print mode cannot start one, because a slash command produces no
 * model turn and only one message survives argument parsing. RPC sends the command, waits for it
 * to be handled, then sends the message that starts the run; the goal's own record decides when
 * the objective has ended. */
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
    const { last, rounds } = readGoalRecord(sessions);
    return {
      goal: goal.id,
      timedOut,
      wallMs: Date.now() - started,
      turns,
      toolLessTurns: toolless,
      finalStatus: last?.status ?? "unknown",
      runs: last?.runs ?? 0,
      stalls: last?.stalls ?? 0,
      reason: last?.reason ?? "",
      rounds,
      stderr: stderr.trim().slice(0, 400),
    };
  };

  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdin.on("error", () => {
    // The child may exit while a write is in flight; the close handler reports the result.
  });

  const watchdog = setTimeout(() => {
    stop();
    child.kill("SIGTERM");
  }, capMs);
  watchdog.unref?.();

  const result = new Promise((done) => {
    child.on("close", (exitCode) => {
      clearTimeout(watchdog);
      const measured = finish(false);
      done({ ...measured, exitCode });
    });
  });

  // The goal's record is the authority on whether the objective is done: poll it rather than
  // guessing from the event stream, which says nothing about runs and stalls.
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
      if (event.type === "response" && event.command === "prompt" && event.id === "goal-set") {
        // Handled: the goal is active, so a plain message now starts the work.
        send({ id: "goal-run", type: "prompt", message: "Proceed." });
      }
    }
  });

  send({ id: "goal-set", type: "prompt", message: `/goal ${goal.objective}` });
  return result;
}

const onlyIndex = process.argv.indexOf("--only");
const only = onlyIndex >= 0 && process.argv[onlyIndex + 1] ? process.argv[onlyIndex + 1].split(",").map((item) => item.trim()) : null;
const outIndex = process.argv.indexOf("--out");
const out = outIndex >= 0 && process.argv[outIndex + 1]
  ? resolve(process.argv[outIndex + 1])
  : join(repo, "docs/research/goal-eval.json");

const results = [];
for (const goal of only ? GOALS.filter((item) => only.includes(item.id)) : GOALS) {
  process.stderr.write(`[${goal.id}] `);
  const result = await measure(goal, goal.capMs);
  results.push(result);
  process.stderr.write(`runs=${result.runs} status=${result.finalStatus} stalls=${result.stalls} turns=${result.turns} ${result.reason}\n`);
}

const summary = {
  ranAt: new Date().toISOString(),
  goals: results.length,
  maxRuns: Math.max(...results.map((item) => item.runs)),
  statuses: results.map((item) => item.finalStatus),
  maxStalls: Math.max(...results.map((item) => item.stalls)),
  maxConsecutiveToolLessTurns: Math.max(...results.map((item) => item.toolLessTurns)),
  results,
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(summary, null, 2) + "\n");
console.log(JSON.stringify({ goals: summary.goals, maxRuns: summary.maxRuns, statuses: summary.statuses, maxConsecutiveToolLessTurns: summary.maxConsecutiveToolLessTurns, out }, null, 2));
