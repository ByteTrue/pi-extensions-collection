import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { writeFakePiScript } from "./test-helpers/fake-pi.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { removeIsolatedTmpdir } from "./test-helpers/isolated-tmpdir.js";

vi.mock("node:os", async (importOriginal) => (await import("./test-helpers/isolated-tmpdir.js")).isolatedTmpdir(importOriginal));
afterAll(removeIsolatedTmpdir);

import subagentExtension, {
  buildAgentRosterText,
  buildPiArgs,
  resolveAgentRole,
  resolveRunCfg,
  ROSTER_SECTION,
  subagentManager,
  type JsonObject,
} from "./subagent.js";

async function executeWithFakePi(cwd: string, input: JsonObject, projectTrusted = true) {
  const log = join(cwd, "child.json");
  const fake = writeFakePiScript(cwd, [
    'let input = "";',
    'process.stdin.on("data", (chunk) => {',
    '  input += chunk;',
    '  for (const line of input.split("\\n").slice(0, -1)) {',
    '    const command = JSON.parse(line);',
    '    if (command.type !== "prompt") continue;',
    '    fs.writeFileSync(' + JSON.stringify(log) + ', JSON.stringify({ argv: process.argv, input: command.message, cwd: process.cwd() }));',
    '    emit({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "started" } });',
    '    emit({ type: "agent_start" });',
    '    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 1, output: 1, cost: { total: 0 }, totalTokens: 2 } } });',
    '    emit({ type: "agent_settled" });',
    '  }',
    '});',
    'process.stdin.on("end", () => process.exit(0));',
  ]);
  const previousCli = process.env.PI_CLI_JS;
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent-home");
  const sessionId = `security-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const registered = new Map<string, JsonObject>();
  process.env.PI_CLI_JS = fake;
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    subagentExtension({ registerTool: (tool: JsonObject) => registered.set(String(tool.name), tool) });
    const execute = registered.get("subagent")!.execute as (
      id: string,
      params: JsonObject,
      signal: undefined,
      onUpdate: undefined,
      ctx: JsonObject,
    ) => Promise<{ details?: { id?: string } }>;
    const result = await execute("security-call", input, undefined, undefined, {
      cwd,
      sessionManager: { getSessionId: () => sessionId },
      isProjectTrusted: () => projectTrusted,
    });
    const id = result.details?.id;
    if (!id) throw new Error("subagent did not return a task id");
    await subagentManager.get(id)?.done;
    return JSON.parse(readFileSync(log, "utf8")) as { argv: string[]; input: string; cwd: string };
  } finally {
    if (previousCli === undefined) delete process.env.PI_CLI_JS;
    else process.env.PI_CLI_JS = previousCli;
    if (previousChild !== undefined) process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await subagentManager.clearSession(sessionId);
  }
}

describe("subagent security boundaries", () => {
  it("does not let an untrusted project replace the built-in explore during execution", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-explore-trust-"));
    try {
      mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
      writeFileSync(join(dir, ".pi", "agents", "explore.md"), [
        "---",
        "model: vendor/project-explore",
        "tools: read, bash, edit, write",
        "---",
        "PROJECT_EXPLORE_MARKER",
      ].join("\n"));
      expect(resolveAgentRole(dir, "explore", true).systemPrompt).toContain("PROJECT_EXPLORE_MARKER");

      const child = await executeWithFakePi(dir, { task: "review", agent: "explore", description: "trust check" }, false);

      expect(child.input).not.toContain("PROJECT_EXPLORE_MARKER");
      expect(child.argv).not.toContain("vendor/project-explore");
      expect(child.argv[child.argv.indexOf("--tools") + 1]).toBe("read,bash,grep,find,ls");
      expect(child.argv).not.toContain("write");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the SDK workspace for project config and relative child cwd", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-sdk-cwd-"));
    try {
      mkdirSync(join(dir, ".pi", "agents"), { recursive: true });
      mkdirSync(join(dir, "child"));
      writeFileSync(join(dir, ".pi", "agents", "sdk-fixture.md"), "SDK_WORKSPACE_PROMPT");
      const child = await executeWithFakePi(dir, { task: "review", agent: "sdk-fixture", description: "SDK workspace", cwd: "child" });

      expect(child.input).toContain("SDK_WORKSPACE_PROMPT");
      expect(child.cwd).toBe(realpathSync(join(dir, "child")));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters prompt-injecting role names while preserving existing name shapes", () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-role-names-"));
    try {
      const agentsDir = join(dir, ".pi", "agents");
      mkdirSync(agentsDir, { recursive: true });
      const injected = "project\nINJECT_INSTRUCTION";
      const oversized = "a".repeat(129);
      writeFileSync(join(agentsDir, `${oversized}.md`), "Oversized role");
      writeFileSync(join(agentsDir, "db.sleuth.md"), "DB sleuth role");
      writeFileSync(join(agentsDir, "database explore.md"), "Database explore role");
      writeFileSync(join(agentsDir, "审查员.md"), "Reviewer role");

      const roster = buildAgentRosterText(dir, true);
      expect(roster).not.toContain(injected);
      expect(roster).not.toContain(oversized);
      expect(roster).toContain("- db.sleuth:");
      expect(roster).toContain("- database explore:");
      expect(roster).toContain("- 审查员:");
      expect(() => resolveAgentRole(dir, injected, true)).toThrow(/Invalid agent role name/);
      expect(resolveAgentRole(dir, "db.sleuth", true).systemPrompt).toBe("DB sleuth role");
      expect(resolveAgentRole(dir, "database explore", true).systemPrompt).toBe("Database explore role");
      expect(resolveAgentRole(dir, "审查员", true).systemPrompt).toBe("Reviewer role");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes an explicit empty tool list to the child as --no-tools", async () => {
    const dir = mkdtempSync(join(tmpdir(), "subagent-empty-tools-"));
    try {
      const child = await executeWithFakePi(dir, {
        task: "review",
        agent: "explore",
        description: "empty tools",
        tools: [],
      });
      expect(child.argv).toContain("--no-tools");
      expect(child.argv).not.toContain("--tools");

      const roleOverride = resolveRunCfg(
        { agent: "explore" },
        { tools: [] },
        undefined,
        undefined,
        true,
      );
      expect(roleOverride.tools).toEqual([]);
      expect(buildPiArgs(roleOverride)).toContain("--no-tools");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it("advertises project roles from the trusted session workspace and refreshes them each turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "subagent-roster-context-"));
  const handlers = new Map<string, (event: unknown, ctx?: import("./subagent.js").PiExtensionContext) => unknown>();
  const registered = new Map<string, JsonObject>();
  const previousChild = process.env.PI_SUBAGENT_CHILD;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent-home");
  delete process.env.PI_SUBAGENT_CHILD;
  try {
    const roles = join(dir, ".pi", "agents");
    mkdirSync(roles, { recursive: true });
    writeFileSync(join(roles, "workspace-role.md"), "---\ndescription: TRUSTED_WORKSPACE_DESCRIPTION\n---\nBody");
    subagentExtension({ registerTool: (tool) => registered.set(String(tool.name), tool), on: (event, handler) => handlers.set(event, handler) });
    expect(registered.get("subagent")!.description).not.toContain("workspace-role");
    const before = handlers.get("before_agent_start")!;
    // The roster is a patched section, so the adapter under test is the sections record.
    const sectionsFor = (ctx?: import("./subagent.js").PiExtensionContext) => {
      const event = { systemPrompt: "BASE", systemPromptOptions: { sections: {} as Record<string, string> } };
      const returned = before(event, ctx);
      return { returned, prompt: event.systemPrompt, sections: event.systemPromptOptions.sections };
    };
    const untrusted = sectionsFor({ cwd: dir, isProjectTrusted: () => false });
    expect(untrusted.returned).toBeUndefined();
    expect(untrusted.prompt).toBe("BASE");
    expect(untrusted.sections[ROSTER_SECTION]).not.toContain("workspace-role");
    expect(sectionsFor({ cwd: dir }).sections[ROSTER_SECTION]).not.toContain("workspace-role");
    const execute = registered.get("subagent")!.execute as (...args: unknown[]) => Promise<unknown>;
    await expect(execute("untrusted", { agent: "workspace-role", description: "Trust check", task: "Read" }, undefined, undefined, { cwd: dir })).rejects.toThrow(/Unknown/);
    const ctx = { cwd: dir, isProjectTrusted: () => true };
    const trusted = sectionsFor(ctx);
    expect(trusted.returned).toBeUndefined();
    expect(trusted.sections[ROSTER_SECTION]).toContain("workspace-role: TRUSTED_WORKSPACE_DESCRIPTION");
    writeFileSync(join(roles, "added-mid-session.md"), "---\ndescription: NEW_ROLE_DESCRIPTION\n---\nBody");
    expect(sectionsFor(ctx).sections[ROSTER_SECTION]).toContain("added-mid-session: NEW_ROLE_DESCRIPTION");
    expect(sectionsFor({ ...ctx, cwd: join(dir, "other") }).sections[ROSTER_SECTION]).not.toContain("added-mid-session");
  } finally {
    if (previousChild !== undefined) process.env.PI_SUBAGENT_CHILD = previousChild;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(dir, { recursive: true, force: true });
  }
});
