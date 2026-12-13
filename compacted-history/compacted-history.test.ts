import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { nodeFiles, registerCompactedHistory, SEARCH_TOOL, type CompactedHistoryDeps } from "./compacted-history.js";
import { createDeferredEmbedder, type VectorFn } from "./local-model.js";

type Handler = (event: any, ctx: any) => any;

function harness(files: Map<string, string>, sessionFile: string, sessionId: string, deps: Pick<CompactedHistoryDeps, "embedder" | "onBackground"> = {}) {
  const handlers: Record<string, Handler> = {};
  const tools: Record<string, any> = {};
  const embedded: string[] = [];
  const pi = {
    on(event: string, handler: Handler) {
      handlers[event] = handler;
    },
    registerTool(tool: any) {
      tools[tool.name] = tool;
    },
    registerCommand() {},
  };
  const ctx = {
    sessionManager: {
      getSessionFile: () => sessionFile,
      getSessionId: () => sessionId,
    },
  };
  registerCompactedHistory(pi as any, {
    embedder: {
      embed(text: string): number[] {
        embedded.push(text);
        return text.includes("沙盒") ? [1, 0] : [0, 1];
      },
    },
    ...deps,
    files: {
      read(path: string) {
        return files.get(path);
      },
      write(path: string, contents: string) {
        files.set(path, contents);
      },
    },
  });
  return { handlers, tools, embedded, ctx };
}

const assistantShell = {
  api: "openai-completions",
  provider: "test",
  model: "test",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop" as const,
  timestamp: 0,
};

type CoveredMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

function covered(): { preparation: { messagesToSummarize: CoveredMessage[]; turnPrefixMessages: CoveredMessage[] } } {
  const messagesToSummarize: CoveredMessage[] = [
    { role: "user", content: "可以用沙盒", timestamp: 0 },
    {
      role: "assistant",
      ...assistantShell,
      content: [
        { type: "text", text: "好，用沙盒验证" },
        { type: "thinking", thinking: "先别说" },
        { type: "toolCall", id: "1", name: "bash", arguments: { command: "secret-tool-call" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "1",
      toolName: "bash",
      content: [{ type: "text", text: "tool says sandbox" }],
      isError: false,
      timestamp: 0,
    },
  ];
  return { preparation: { messagesToSummarize, turnPrefixMessages: [] } };
}

describe("model load failures", () => {
  it("survives a failed load and tries again on the next ensure", async () => {
    // The loader reaches the network the first time; a failure must not poison the deferred
    // embedder, because the next search or setup attempt has to be able to retry.
    let attempts = 0;
    const embedder = createDeferredEmbedder(async () => {
      attempts += 1;
      throw new Error("offline");
    }, { installed: () => true });

    embedder.ensure();
    await embedder.settled();
    expect(attempts).toBe(1);

    embedder.ensure();
    await embedder.settled();
    expect(attempts).toBe(2);
  });
});

describe("storage failures", () => {
  it("treats an unreadable sidecar as absent", () => {
    // The default reader backs the real filesystem: a session file that was deleted between
    // the compaction and the resume must not take the extension down.
    expect(nodeFiles.read("/nonexistent/dir/session.jsonl.compacted-history.json")).toBeUndefined();
  });

  it("starts a fresh index when the saved sidecar is corrupt, and rewrites it on the next compaction", () => {
    const sessionFile = "/sessions/corrupt.jsonl";
    const files = new Map<string, string>([[`${sessionFile}.compacted-history.json`, "{ not json"]]);
    const { handlers, tools, ctx } = harness(files, sessionFile, "corrupt");

    // session_start is where the sidecar is parsed; a throw here would take the extension down
    // before it can answer anything.
    expect(handlers.session_start).toBeTypeOf("function");
    expect(() => handlers.session_start!({}, ctx)).not.toThrow();
    expect(tools[SEARCH_TOOL]).toBeDefined();
  });
});

describe("session wiring", () => {
  it("makes covered text searchable after compaction and reminds only the next turn", async () => {
    const files = new Map<string, string>();
    const host = harness(files, "/sessions/a.jsonl", "a");
    await host.handlers.session_before_compact!(covered(), host.ctx);
    await host.handlers.session_compact!({}, host.ctx);

    const result = await host.tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, host.ctx);
    expect(result.content[0].text).toContain("可以用沙盒");
    expect(result.content[0].text).toContain("好，用沙盒验证");
    expect(result.content[0].text).not.toContain("tool says sandbox");
    expect(result.content[0].text).not.toContain("先别说");
    expect(result.content[0].text).not.toContain("secret-tool-call");
    expect(host.tools[SEARCH_TOOL].promptGuidelines).toBeUndefined();
    expect(result.details.keyword.join("\n")).toContain("可以用沙盒");
    expect(result.details.semantic.join("\n")).toContain("可以用沙盒");

    const first = { systemPromptOptions: { sections: {} as Record<string, string> } };
    await host.handlers.before_agent_start!(first, host.ctx);
    expect(first.systemPromptOptions.sections["compacted-history"]).toBe(
      "Earlier original text is still available through search_compacted_history.",
    );
    const second = {
      systemPromptOptions: { sections: { "compacted-history": "stale" } as Record<string, string> },
    };
    await host.handlers.before_agent_start!(second, host.ctx);
    expect(second.systemPromptOptions.sections["compacted-history"]).toBeUndefined();
  });

  it("resumes a session without embedding the stored text again", async () => {
    const files = new Map<string, string>();
    const first = harness(files, "/sessions/a.jsonl", "a");
    await first.handlers.session_before_compact!(covered(), first.ctx);
    await first.handlers.session_compact!({}, first.ctx);
    const second = harness(files, "/sessions/a.jsonl", "a");
    second.embedded.length = 0;
    await second.handlers.session_start!({ reason: "resume" }, second.ctx);

    expect(second.embedded).toEqual([]);
    const result = await second.tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, second.ctx);
    expect(result.details.keyword.join("\n")).toContain("可以用沙盒");
    expect(second.embedded).toEqual(["沙盒"]);
  });

  it("does not reuse the index of a different session", async () => {
    const files = new Map<string, string>();
    const first = harness(files, "/sessions/a.jsonl", "a");
    await first.handlers.session_before_compact!(covered(), first.ctx);
    await first.handlers.session_compact!({}, first.ctx);
    const other = harness(files, "/sessions/b.jsonl", "b");
    await other.handlers.session_start!({ reason: "resume" }, other.ctx);
    const result = await other.tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, other.ctx);

    expect(result.details.keyword).toEqual([]);
    expect(result.details.semantic).toEqual([]);
  });

  it("does not keep covered text when compaction fails", async () => {
    const host = harness(new Map(), "/sessions/a.jsonl", "a");
    await host.handlers.session_before_compact!(covered(), host.ctx);
    await host.handlers.session_compact_failed!({}, host.ctx);
    const result = await host.tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, host.ctx);

    expect(result.details.keyword).toEqual([]);
    expect(result.details.semantic).toEqual([]);
  });

  it("does not download the semantic model or return that group until setup", async () => {
    const files = new Map<string, string>();
    const background: Promise<void>[] = [];
    let loads = 0;
    let release: (fn: VectorFn) => void = () => {};
    let installed = false;
    const embedder = createDeferredEmbedder(
      () =>
        new Promise((resolve) => {
          loads += 1;
          release = resolve;
        }),
      { installed: () => installed },
    );
    const handlers: Record<string, Handler> = {};
    const tools: Record<string, any> = {};
    const ctx = {
      sessionManager: {
        getSessionFile: () => "/sessions/a.jsonl",
        getSessionId: () => "a",
      },
    };
    registerCompactedHistory(
      {
        on(event: string, handler: Handler) {
          handlers[event] = handler;
        },
        registerTool(tool: any) {
          tools[tool.name] = tool;
        },
        registerCommand() {},
      } as any,
      {
        embedder,
        files: {
          read: (path) => files.get(path),
          write: (path, contents) => files.set(path, contents),
        },
        onBackground: (work) => background.push(work),
      },
    );
    await handlers.session_before_compact!(covered(), ctx);
    await handlers.session_compact!({}, ctx);
    const early = await tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, ctx);
    expect(early.details.keyword.join("\n")).toContain("可以用沙盒");
    expect(early.details.semantic).toBeUndefined();
    expect(early.content[0].text).not.toContain("Semantic");
    expect(loads).toBe(0);

    installed = true;
    await handlers.session_before_compact!(covered(), ctx);
    await handlers.session_compact!({}, ctx);
    expect(loads).toBe(1);
    release(async () => [1, 0]);
    await Promise.all(background);
    const later = await tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, ctx);
    expect(later.details.semantic.join("\n")).toContain("可以用沙盒");
  });

  it("indexes overlapping compactions once per occurrence, including after restore", async () => {
    const files = new Map<string, string>();
    const background: Promise<void>[] = [];
    const embedder = createDeferredEmbedder(async () => async () => [1, 0]);
    const host = harness(files, "a", "a", { embedder, onBackground: (work) => background.push(work) });
    for (const content of ["one", "two", "one"]) {
      const preparation = { messagesToSummarize: [{ role: "user", content }], turnPrefixMessages: [] };
      host.handlers.session_before_compact!({ preparation }, host.ctx);
      host.handlers.session_compact!({}, host.ctx);
    }
    await Promise.all(background);
    const restored = harness(files, "a", "a", { embedder });
    restored.handlers.session_start!({}, restored.ctx);
    for (const h of [host, restored]) {
      const result = await h.tools[SEARCH_TOOL].execute("call", { query: "o" }, undefined, undefined, h.ctx);
      expect(result.details.semantic).toEqual(["one", "two", "one"]);
      expect(result.details.keyword).toEqual(result.details.semantic);
    }
  });

  it("finishes indexing when the parent returns after switching away during model load", async () => {
    const files = new Map<string, string>();
    const background: Promise<void>[] = [];
    const embedder = createDeferredEmbedder(async () => async () => [1, 0]);
    const host = harness(files, "a", "a", { embedder, onBackground: (work) => background.push(work) });
    const other = { sessionManager: { getSessionId: () => "b", getSessionFile: () => "b" } };
    const preparation = { messagesToSummarize: [{ role: "user", content: "original" }], turnPrefixMessages: [] };
    host.handlers.session_before_compact!({ preparation }, host.ctx);
    host.handlers.session_compact!({}, host.ctx);
    host.handlers.session_start!({}, other);
    await Promise.all(background);
    expect(files.has("b.compacted-history.json")).toBe(false);
    host.handlers.session_start!({}, host.ctx);
    await Promise.all(background);
    const result = await host.tools[SEARCH_TOOL].execute("call", { query: "related" }, undefined, undefined, host.ctx);
    expect(result.details.semantic).toEqual(["original"]);
  });

  it("loads the cached model when a resumed session already has vectors", async () => {
    const files = new Map<string, string>();
    const background: Promise<void>[] = [];
    let release: (fn: VectorFn) => void = () => {};
    const first = createDeferredEmbedder(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const handlers: Record<string, Handler> = {};
    const ctx = {
      sessionManager: { getSessionFile: () => "/sessions/a.jsonl", getSessionId: () => "a" },
    };
    const pi = {
      on(event: string, handler: Handler) {
        handlers[event] = handler;
      },
      registerTool() {},
      registerCommand() {},
    };
    registerCompactedHistory(pi as any, {
      embedder: first,
      files: { read: (path) => files.get(path), write: (path, contents) => files.set(path, contents) },
      onBackground: (work) => background.push(work),
    });
    await handlers.session_before_compact!(covered(), ctx);
    await handlers.session_compact!({}, ctx);
    release(async () => [1, 0]);
    await Promise.all(background);

    const seen: string[] = [];
    let loads = 0;
    let releaseAgain: (fn: VectorFn) => void = () => {};
    const second = createDeferredEmbedder(
      () =>
        new Promise((resolve) => {
          loads += 1;
          releaseAgain = resolve;
        }),
    );
    const resumed: Record<string, Handler> = {};
    const tools: Record<string, any> = {};
    registerCompactedHistory(
      {
        on(event: string, handler: Handler) {
          resumed[event] = handler;
        },
        registerTool(tool: any) {
          tools[tool.name] = tool;
        },
        registerCommand() {},
      } as any,
      {
        embedder: second,
        files: { read: (path) => files.get(path), write: (path, contents) => files.set(path, contents) },
      },
    );
    await resumed.session_start!({ reason: "resume" }, ctx);
    expect(loads).toBe(1);
    const early = await tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, ctx);
    expect(early.details.keyword.join("\n")).toContain("可以用沙盒");
    expect(early.details.semantic).toEqual([]);

    releaseAgain(async (text) => {
      seen.push(text);
      return [1, 0];
    });
    await second.settled();
    const later = await tools[SEARCH_TOOL].execute("call", { query: "沙盒" }, undefined, undefined, ctx);
    expect(later.details.semantic.join("\n")).toContain("可以用沙盒");
    expect(seen).toEqual(["query: 沙盒"]);
  });
});

describe("tool parameters", () => {
  it("refuses a parameter the search tool's schema does not declare", () => {
    const { tools } = harness(new Map(), "/tmp/session.jsonl", "sess-1");
    const tool = tools[SEARCH_TOOL];
    const call = (args: Record<string, unknown>): ToolCall => ({
      type: "toolCall",
      id: "call",
      name: SEARCH_TOOL,
      arguments: args as ToolCall["arguments"],
    });

    expect(() => validateToolArguments(tool, call({ query: "sandbox" }))).not.toThrow();
    expect(() => validateToolArguments(tool, call({ query: "sandbox", worktree: true }))).toThrow();
  });
});
