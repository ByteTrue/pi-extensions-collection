import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import register, { acquireSubagentSession, subagentManager } from "./subagent.js";

it.each(["normal", "shutdown", "stop-on-shutdown", "resume"])("publishes a live pointer and replayable completion (%s)", async (mode) => {
  const stopping = mode === "stop-on-shutdown";
  const shutdown = mode === "shutdown" || stopping;
  const resume = mode === "resume" ? "sub_resume_fixture" : undefined;
  const dir = mkdtempSync(join(tmpdir(), "subagent-async-run-"));
  const child = join(dir, "fake-pi.cjs");
  const released = join(dir, "release");
  const sessionDir = join(dir, "sessions", "--" + resolve(dir).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(child, [
    'const fs = require("node:fs");',
    'const id = process.argv[process.argv.indexOf(process.argv.includes("--session") ? "--session" : "--session-id") + 1];',
    'const file = process.argv.includes("--session") ? id : ' + JSON.stringify(sessionDir + '/') + ' + "test_" + id + ".jsonl";',
    'fs.writeFileSync(file, "{}\\n");',
    'console.log(JSON.stringify({ type: "agent_start" }));',
    'const timer = setInterval(() => { if (!fs.existsSync(' + JSON.stringify(released) + ')) return; clearInterval(timer); console.log(JSON.stringify({type:"message_end",message:{role:"assistant",content:[{type:"text",text:"done"}]}})); }, 20);',
  ].join("\n"));
  vi.stubEnv("PI_CLI_JS", child);
  vi.stubEnv("PI_CODING_AGENT_DIR", dir);
  vi.stubEnv("PI_SUBAGENT_CHILD", undefined);
  const tools = new Map<string, unknown>();
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const sendMessage = vi.fn();
  const session = "async-run-test";
  const ctx = { sessionManager: { getSessionId: () => session } };
  let asyncDir: string | undefined;
  try {
    if (resume) {
      acquireSubagentSession(dir, dir, resume, session, false).release();
      writeFileSync(join(sessionDir, `test_${resume}.jsonl`), "{}\n");
    }
    register({
      registerTool: (tool) => tools.set(String(tool.name), tool),
      on: (event, handler) => handlers.set(event, handler as never),
      sendMessage,
    });
    await handlers.get("session_start")?.({}, ctx);
    const { execute } = tools.get("subagent") as { execute: (...args: unknown[]) => Promise<{ details: { id: string; sessionId: string; asyncDir: string } }> };
    const { details } = await execute("call-async-run", { agent: "explore", task: "Read", description: "Read the fixture", cwd: dir, resume }, undefined, undefined, ctx);
    asyncDir = details.asyncDir;
    expect(details).toMatchObject({ mode: "single", status: "running", asyncId: details.id, results: [] });
    expect(basename(asyncDir)).toMatch(/^run-\d+-[A-Za-z0-9]{6}$/);
    const file = join(sessionDir, "test_" + details.sessionId + ".jsonl");
    const status = () => JSON.parse(readFileSync(join(asyncDir!, "status.json"), "utf8"));
    let pointer = file;
    await vi.waitFor(() => {
      const snapshot = status();
      expect(snapshot.state).toBe("running");
      pointer = snapshot.steps[0].sessionFile;
      expect(readFileSync(pointer, "utf8")).toBe("{}\n");
    }, { timeout: 3000 });
    if (resume) expect(details.sessionId).toBe(resume);
    expect(pointer).toBe(file);
    if (shutdown) await handlers.get("agent_start")?.({}, ctx);
    if (!stopping) {
      writeFileSync(released, "");
      await subagentManager.get(details.id)?.done;
    }
    if (shutdown) {
      expect(sendMessage).not.toHaveBeenCalled();
      await handlers.get("session_shutdown")?.({ reason: "quit" }, ctx);
      expect(sendMessage.mock.calls[0]?.[1]).toMatchObject({ triggerTurn: false });
    }
    expect(status()).toMatchObject({ state: stopping ? "stopped" : "complete", steps: [{ sessionFile: pointer }] });
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    const notice = sendMessage.mock.calls[0]?.[0];
    expect(notice).toMatchObject({ customType: "subagent-notify", details: { id: details.id, sessionId: details.sessionId } });
    expect(notice.content.split("\n").slice(0, 3)).toEqual([
      `Background task ${stopping ? "stopped" : "completed"}: **${details.id}**`,
      "Retention-managed async directory: " + asyncDir,
      "Session file: " + pointer,
    ]);
  } finally {
    await subagentManager.clearSession(session);
    if (asyncDir) rmSync(asyncDir, { recursive: true, force: true });
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
