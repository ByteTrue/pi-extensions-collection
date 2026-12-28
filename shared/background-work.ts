// A fork can share its parent's ID. When the host provides a file, only that file matches.
export function ownsTask(
  owner: { parentSessionId?: unknown; parentSessionFile?: unknown },
  sessionId: string,
  sessionFile?: string,
): boolean {
  return sessionFile !== undefined
    ? owner.parentSessionFile === sessionFile
    : owner.parentSessionId === sessionId;
}

export function noticeKey(sessionId: string, sessionFile?: string): string {
  return sessionFile === undefined ? sessionId : JSON.stringify(["file", sessionFile]);
}

export interface BackgroundWorkItem {
  kind: "shell" | "subagent";
  id: string;
  label: string;
}

export interface BackgroundWorkProvider {
  running(sessionId: string, sessionFile?: string): BackgroundWorkItem[];
}

export interface BackgroundWorkRegistry extends BackgroundWorkProvider {
  register(id: string, running: BackgroundWorkProvider["running"]): () => void;
}

/** Creates an isolated registry for tests or a caller-provided global Map in production. */
export function createBackgroundWorkRegistry(
  providers: Map<string, BackgroundWorkProvider> = new Map(),
): BackgroundWorkRegistry {
  return {
    register(id, running) {
      const provider: BackgroundWorkProvider = { running };
      providers.set(id, provider);
      return () => {
        if (providers.get(id) === provider) providers.delete(id);
      };
    },
    running(sessionId, sessionFile) {
      const items: BackgroundWorkItem[] = [];
      for (const provider of providers.values()) {
        try {
          items.push(...provider.running(sessionId, sessionFile));
        } catch {
          // One failing provider must not block reporting other active work.
        }
      }
      return items;
    },
  };
}

// Process-global registry shared across background-terminal and subagent (reload-safe).
const WORK_REGISTRY_KEY = Symbol.for("pi-extensions.background-work");
const workGlobal = globalThis as unknown as Record<symbol, Map<string, BackgroundWorkProvider> | undefined>;
const defaultRegistry = createBackgroundWorkRegistry((workGlobal[WORK_REGISTRY_KEY] ??= new Map()));

export function registerBackgroundWork(
  id: string,
  running: BackgroundWorkProvider["running"],
): () => void {
  return defaultRegistry.register(id, running);
}

export function runningBackgroundWork(sessionId: string, sessionFile?: string): BackgroundWorkItem[] {
  return defaultRegistry.running(sessionId, sessionFile);
}
