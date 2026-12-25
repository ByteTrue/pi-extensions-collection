import type {
  AgentSettledEvent,
  AgentStartEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ExtensionUIDialogOptions,
  RegisteredCommand,
  SessionShutdownEvent,
  SessionStartEvent,
  SessionTreeEvent,
  ToolDefinition,
  UIPromptEndEvent,
  UIPromptStartEvent,
} from "@earendil-works/pi-coding-agent";

export interface RecordedUiCalls {
  statuses: Array<{ key: string; text: string | undefined }>;
  notifications: Array<{ message: string; level: string | undefined }>;
  selects: Array<{
    title: string;
    options: string[];
    opts: ExtensionUIDialogOptions | undefined;
    result: string | undefined;
  }>;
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

export interface FakeTimerHandle {
  id: number;
  intervalMs: number;
  callback: () => void;
  unreffed: boolean;
  cleared: boolean;
  unref(): FakeTimerHandle;
}

export interface FakePiHarnessOptions {
  mode?: "tui" | "rpc" | "json" | "print";
  hasUI?: boolean;
  sessionId?: string;
  sessionFile?: string;
  idle?: boolean;
  pendingMessages?: boolean;
  startTimeMs?: number;
  selectResult?: string | undefined;
  initialBranch?: FakeSessionEntry[];
}

type AnyHandler = (event: any, ctx: any) => any;

export function createFakePiHarness(options: FakePiHarnessOptions = {}) {
  const tools = new Map<string, ToolDefinition<any, any, any>>();
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const handlers = new Map<string, AnyHandler[]>();

  let branch: FakeSessionEntry[] = options.initialBranch ? [...options.initialBranch] : [];
  let idle = options.idle ?? true;
  let pendingMessages = options.pendingMessages ?? false;
  let nowMs = options.startTimeMs ?? new Date(2026, 11, 25, 10, 0, 0, 0).getTime();
  let invalidated = false;
  let selectResult = options.selectResult;
  let nextEntryId = 1;
  let nextTimerId = 1;

  const activeTimers = new Map<number, FakeTimerHandle>();
  const allCreatedTimers: FakeTimerHandle[] = [];

  let selectHandler:
    | ((title: string, options: string[], opts?: ExtensionUIDialogOptions) => Promise<string | undefined>)
    | null = null;

  const uiCalls: RecordedUiCalls = {
    statuses: [],
    notifications: [],
    selects: [],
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
      async select(title: string, choices: string[], opts?: ExtensionUIDialogOptions) {
        assertLive("ctx.ui.select");
        await emit("ui_prompt_start", {
          type: "ui_prompt_start",
          reason: "ui_prompt",
          kind: "select",
          title,
        } satisfies UIPromptStartEvent);
        try {
          const result = selectHandler ? await selectHandler(title, choices, opts) : selectResult;
          uiCalls.selects.push({ title, options: [...choices], opts, result });
          return result;
        } finally {
          if (!invalidated) {
            await emit("ui_prompt_end", {
              type: "ui_prompt_end",
              reason: "ui_prompt",
              kind: "select",
              title,
            } satisfies UIPromptEndEvent);
          }
        }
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
      hasPendingMessages() {
        assertLive("ctx.hasPendingMessages");
        return pendingMessages;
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
        timestamp: new Date(nowMs).toISOString(),
        customType,
        data,
      });
    },
    sendMessage(message: RecordedSentMessage["message"], options?: RecordedSentMessage["options"]) {
      assertLive("pi.sendMessage");
      sentMessages.push({ message, options });
      if (options?.triggerTurn) {
        // Matches Pi's real AgentSession.sendCustomMessage(), which synchronously enters an active run.
        idle = false;
      }
      branch.push({
        type: "custom_message",
        id: `entry-${nextEntryId++}`,
        parentId: branch.at(-1)?.id ?? null,
        timestamp: new Date(nowMs).toISOString(),
        customType: message.customType,
        content: message.content,
        display: message.display,
        details: message.details,
      });
    },
  } as unknown as ExtensionAPI;

  const fakeSetInterval = (cb: () => void, intervalMs: number): FakeTimerHandle => {
    const handle: FakeTimerHandle = {
      id: nextTimerId++,
      intervalMs,
      callback: cb,
      unreffed: false,
      cleared: false,
      unref() {
        handle.unreffed = true;
        return handle;
      },
    };
    activeTimers.set(handle.id, handle);
    allCreatedTimers.push(handle);
    return handle;
  };

  const fakeClearInterval = (handle: FakeTimerHandle) => {
    handle.cleared = true;
    activeTimers.delete(handle.id);
  };

  return {
    api,
    tools,
    commands,
    handlers,
    uiCalls,
    sentMessages,
    appendedEntries,
    clock: () => nowMs,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    get activeTimerCount() {
      return activeTimers.size;
    },
    get createdTimers() {
      return [...allCreatedTimers];
    },
    setNow(ms: number) {
      nowMs = ms;
    },
    advanceMs(ms: number) {
      nowMs += ms;
    },
    tick() {
      for (const timer of [...activeTimers.values()]) {
        if (!timer.cleared) timer.callback();
      }
    },
    setIdle(value: boolean) {
      idle = value;
    },
    setPendingMessages(value: boolean) {
      pendingMessages = value;
    },
    setSelectResult(value: string | undefined) {
      selectHandler = null;
      selectResult = value;
    },
    setSelectHandler(
      fn:
        | ((title: string, options: string[], opts?: ExtensionUIDialogOptions) => Promise<string | undefined>)
        | null,
    ) {
      selectHandler = fn;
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
    async emitUiPromptStart(kind: UIPromptStartEvent["kind"] = "confirm", title?: string) {
      await emit("ui_prompt_start", {
        type: "ui_prompt_start",
        reason: "ui_prompt",
        kind,
        title,
      } satisfies UIPromptStartEvent);
    },
    async emitUiPromptEnd(kind: UIPromptEndEvent["kind"] = "confirm", title?: string) {
      await emit("ui_prompt_end", {
        type: "ui_prompt_end",
        reason: "ui_prompt",
        kind,
        title,
      } satisfies UIPromptEndEvent);
    },
    async emitAgentStart() {
      idle = false;
      await emit("agent_start", { type: "agent_start" } satisfies AgentStartEvent);
    },
    async emitAgentSettled(aborted = false) {
      idle = true;
      await emit("agent_settled", { type: "agent_settled", aborted } satisfies AgentSettledEvent);
    },
  };
}
