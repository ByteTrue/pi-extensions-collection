import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  AgentSettledEvent,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  RegisteredCommand,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolDefinition,
  ToolExecutionEndEvent,
  TurnEndEvent,
  TurnEndEventResult,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";

export interface RecordedUiCalls {
  statuses: Array<{ key: string; text: string | undefined }>;
  notifications: Array<{ message: string; level: string | undefined }>;
  confirms: Array<{ title: string; message: string; result: boolean }>;
  editors: Array<{ title: string; prefill: string | undefined; result: string | undefined }>;
}

export interface RecordedSentMessage {
  message: {
    customType: string;
    content: string | unknown[];
    display: boolean;
    details?: unknown;
  };
  options?: {
    triggerTurn?: boolean;
    deliverAs?: "steer" | "followUp" | "nextTurn";
  };
}

export interface FakeSessionEntry {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  customType?: string;
  data?: unknown;
  content?: unknown;
  display?: boolean;
  details?: unknown;
}

export interface FakePiHarnessOptions {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  sessionId?: string;
  sessionFile?: string;
  idle?: boolean;
  confirmResult?: boolean;
  editorResult?: string | undefined;
  initialBranch?: FakeSessionEntry[];
}

type AnyHandler = (event: any, ctx: any) => any;

export function createFakePiHarness(options: FakePiHarnessOptions = {}) {
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const handlers = new Map<string, AnyHandler[]>();

  let branch: FakeSessionEntry[] = options.initialBranch ? [...options.initialBranch] : [];
  let idle = options.idle ?? true;
  let invalidated = false;
  let confirmResult = options.confirmResult ?? true;
  let editorResult = options.editorResult;
  let nextEntryId = 1;

  const uiCalls: RecordedUiCalls = {
    statuses: [],
    notifications: [],
    confirms: [],
    editors: [],
  };

  const sentMessages: RecordedSentMessage[] = [];
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];

  const assertLive = (surface: string) => {
    if (invalidated) {
      throw new Error(`Accessed invalidated ExtensionContext after session_shutdown (${surface})`);
    }
  };

  const mode = options.mode ?? "tui";
  const hasUI = options.hasUI ?? (mode === "tui" || mode === "rpc");
  const sessionId = options.sessionId ?? "sess-1";
  const sessionFile = options.sessionFile ?? "/tmp/sess-1.jsonl";

  const makeCtx = (): ExtensionContext => {
    const ui = {
      setStatus(key: string, text: string | undefined) {
        assertLive("ctx.ui.setStatus");
        uiCalls.statuses.push({ key, text });
      },
      notify(message: string, level?: "info" | "warning" | "error") {
        assertLive("ctx.ui.notify");
        uiCalls.notifications.push({ message, level });
      },
      async confirm(title: string, message: string) {
        assertLive("ctx.ui.confirm");
        uiCalls.confirms.push({ title, message, result: confirmResult });
        return confirmResult;
      },
      async editor(title: string, prefill?: string) {
        assertLive("ctx.ui.editor");
        uiCalls.editors.push({ title, prefill, result: editorResult });
        return editorResult;
      },
    };

    const sessionManager = {
      getSessionId() {
        assertLive("ctx.sessionManager.getSessionId");
        return sessionId;
      },
      getSessionFile() {
        assertLive("ctx.sessionManager.getSessionFile");
        return sessionFile;
      },
      getBranch() {
        assertLive("ctx.sessionManager.getBranch");
        return [...branch];
      },
    };

    return {
      get ui() {
        assertLive("ctx.ui");
        return ui as unknown as ExtensionContext["ui"];
      },
      get mode() {
        assertLive("ctx.mode");
        return mode;
      },
      get hasUI() {
        assertLive("ctx.hasUI");
        return hasUI;
      },
      get cwd() {
        assertLive("ctx.cwd");
        return "/repo";
      },
      get sessionManager() {
        assertLive("ctx.sessionManager");
        return sessionManager as unknown as ExtensionContext["sessionManager"];
      },
      isIdle() {
        assertLive("ctx.isIdle");
        return idle;
      },
    } as unknown as ExtensionContext;
  };

  const api = {
    on(event: string, handler: AnyHandler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event);
        if (!current) return;
        const idx = current.indexOf(handler);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    registerTool(tool: ToolDefinition<any, any, any>) {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, command: Omit<RegisteredCommand, "name" | "sourceInfo">) {
      commands.set(name, command);
    },
    appendEntry(customType: string, data?: unknown) {
      assertLive("pi.appendEntry");
      appendedEntries.push({ customType, data });
      branch.push({
        type: "custom",
        id: `entry-${nextEntryId++}`,
        parentId: branch.at(-1)?.id ?? null,
        timestamp: new Date(0).toISOString(),
        customType,
        data,
      });
    },
    sendMessage(message: RecordedSentMessage["message"], options?: RecordedSentMessage["options"]) {
      assertLive("pi.sendMessage");
      sentMessages.push({ message, options });
      branch.push({
        type: "custom_message",
        id: `entry-${nextEntryId++}`,
        parentId: branch.at(-1)?.id ?? null,
        timestamp: new Date(0).toISOString(),
        customType: message.customType,
        content: message.content,
        display: message.display,
        details: message.details,
      });
    },
  } as unknown as ExtensionAPI;

  async function emit<TResult = void>(eventName: string, event: any): Promise<TResult | undefined> {
    const list = handlers.get(eventName) ?? [];
    let lastResult: any;
    const ctx = makeCtx();
    for (const handler of list) {
      const res = await handler(event, ctx);
      if (res !== undefined) lastResult = res;
    }
    return lastResult;
  }

  return {
    api,
    tools,
    commands,
    handlers,
    uiCalls,
    sentMessages,
    appendedEntries,
    setIdle(value: boolean) {
      idle = value;
    },
    setConfirmResult(value: boolean) {
      confirmResult = value;
    },
    setEditorResult(value: string | undefined) {
      editorResult = value;
    },
    setBranch(next: FakeSessionEntry[]) {
      branch = [...next];
    },
    getBranch() {
      return [...branch];
    },
    async runCommand(name: string, args = "") {
      const command = commands.get(name);
      if (!command) throw new Error(`Command not registered: ${name}`);
      const ctx = makeCtx() as ExtensionCommandContext;
      await command.handler(args, ctx);
    },
    async executeTool(name: string, params: Record<string, unknown>) {
      const tool = tools.get(name);
      if (!tool) throw new Error(`Tool not registered: ${name}`);
      const ctx = makeCtx() as ExtensionToolContext;
      return await tool.execute("call-1", params, undefined, undefined, ctx);
    },
    async emitSessionStart(reason: SessionStartEvent["reason"] = "startup") {
      await emit("session_start", { type: "session_start", reason });
    },
    async emitSessionTree(newLeafId: string | null = null, oldLeafId: string | null = null) {
      await emit("session_tree", { type: "session_tree", newLeafId, oldLeafId } satisfies SessionTreeEvent);
    },
    async emitSessionShutdown(reason: SessionShutdownEvent["reason"] = "quit") {
      await emit("session_shutdown", { type: "session_shutdown", reason });
      invalidated = true;
    },
    async emitBeforeAgentStart(prompt = "hi") {
      const systemPromptOptions = {
        cwd: "/repo",
        selectedTools: [],
        hiddenTools: [],
        toolSnippets: {},
        toolGuidelines: {},
        promptGuidelines: [],
        appendSystemPrompt: "",
        sections: {} as Record<string, string>,
        contextFiles: [],
        skills: [],
      };
      const event: BeforeAgentStartEvent = {
        type: "before_agent_start",
        messageType: "user",
        prompt,
        systemPrompt: "",
        systemPromptOptions,
      };
      const result = await emit<BeforeAgentStartEventResult>("before_agent_start", event);
      return { event, result };
    },
    async emitTurnStart(turnIndex = 0, timestamp = 0) {
      await emit("turn_start", { type: "turn_start", turnIndex, timestamp } satisfies TurnStartEvent);
    },
    async emitToolExecutionEnd(toolName: string, isError = false, toolCallId = "tc-1") {
      await emit("tool_execution_end", {
        type: "tool_execution_end",
        toolCallId,
        toolName,
        result: {},
        isError,
      } satisfies ToolExecutionEndEvent);
    },
    async emitTurnEnd(input: {
      turnIndex?: number;
      outcome?: "completed" | "aborted" | "error";
      text?: string;
      thinking?: string;
      errorMessage?: string;
      usage?: {
        input: number;
        output: number;
        cacheRead?: number;
        cacheWrite?: number;
        totalTokens?: number;
      };
      toolResults?: any[];
    } = {}) {
      const content: any[] = [];
      if (input.thinking !== undefined) {
        content.push({ type: "thinking", thinking: input.thinking });
      }
      if (input.text !== undefined) {
        content.push({ type: "text", text: input.text });
      }
      const usage = input.usage
        ? {
            input: input.usage.input,
            output: input.usage.output,
            cacheRead: input.usage.cacheRead ?? 0,
            cacheWrite: input.usage.cacheWrite ?? 0,
            totalTokens:
              input.usage.totalTokens ??
              input.usage.input + input.usage.output + (input.usage.cacheRead ?? 0) + (input.usage.cacheWrite ?? 0),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          }
        : undefined;
      const outcome = input.outcome ?? "completed";
      const stopReason =
        outcome === "aborted" ? "aborted" : outcome === "error" ? "error" : "stop";
      const event = {
        type: "turn_end",
        turnIndex: input.turnIndex ?? 0,
        message: {
          role: "assistant",
          content,
          stopReason,
          ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
          ...(usage ? { usage } : {}),
        },
        toolResults: input.toolResults ?? [],
        messageEntryId: "msg-1",
        toolResultEntryIds: [],
        entries: [],
        continue: false,
        context: {
          contextEntries: [],
          contextMessages: [],
          llmMessages: [],
          pendingMessages: [],
          canContinue: true,
        },
        outcome,
      } as unknown as TurnEndEvent;
      return await emit<TurnEndEventResult>("turn_end", event);
    },
    async emitAgentBeforeSettle(outcome: "completed" | "aborted" | "error" = "completed") {
      const event: AgentBeforeSettleEvent = {
        type: "agent_before_settle",
        entries: [],
        continue: false,
        context: {
          contextEntries: [],
          contextMessages: [],
          llmMessages: [],
          pendingMessages: [],
          canContinue: true,
        },
        outcome,
      };
      return await emit<AgentBeforeSettleEventResult>("agent_before_settle", event);
    },
    async emitAgentSettled(aborted = false) {
      await emit("agent_settled", { type: "agent_settled", aborted } satisfies AgentSettledEvent);
    },
  };
}
