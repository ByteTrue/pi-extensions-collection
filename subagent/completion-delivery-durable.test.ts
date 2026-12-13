import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerCompletionSource, type Completion } from "../shared/completion-delivery.js";

const key = Symbol.for("pi-extensions.completion-delivery");
type State = { sources: Map<string, unknown>; timers: Map<string, ReturnType<typeof setTimeout>> };
const globals = globalThis as unknown as Record<symbol, State>;
const originalState = globals[key]!;
const directories: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const state of new Set([globals[key]!, originalState])) {
    for (const timer of state.timers.values()) clearTimeout(timer);
    state.timers.clear();
    state.sources.clear();
  }
  globals[key] = originalState;
  vi.useRealTimers();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function directory(): string {
  const path = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "pi-completion-delivery-")));
  directories.push(path);
  return path;
}

function completion(...ids: string[]): Completion {
  return {
    ids,
    message: { customType: "task-exit", content: ids.join(","), display: true, details: { ids } },
    delivered: vi.fn(),
  };
}

function source(storageDir: string, sessionId: string | null = "parent", id = "shell", send = vi.fn()) {
  const pending: Completion[] = [];
  const runtime = { sessionId, pending, send };
  const delivery = registerCompletionSource(id, {
    storageDir,
    sessionId: () => runtime.sessionId,
    pending: () => pending.slice(),
    send,
  });
  const add = (...ids: string[]) => {
    const item = completion(...ids);
    item.delivered = vi.fn(() => { pending.splice(pending.indexOf(item), 1); });
    pending.push(item);
    return item;
  };
  return { ...runtime, runtime, delivery, add };
}

function recordFiles(storageDir: string): string[] {
  return fs.existsSync(storageDir)
    ? fs.readdirSync(storageDir).filter((name) => name.endsWith(".json")).map((name) => join(storageDir, name))
    : [];
}

describe("durable shared completion delivery", () => {
  it("retries the turn when the card that should carry it fails to send", async () => {
    // The turn rides on the last card. A send that throws would otherwise leave every card
    // delivered without asking for a turn, so the notice waits for the user to type.
    vi.useFakeTimers();
    const storageDir = directory();
    const send = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => {
      throw new Error("offline");
    });
    const shell = source(storageDir, "parent", "shell", send);
    const child = source(storageDir, "parent", "child", send);
    shell.delivery.persist("parent", shell.add("a"));
    child.delivery.persist("parent", child.add("b"));
    shell.delivery.flush();
    // The card that carried the turn is the one that threw, so no delivered card asked for one.
    expect(send.mock.calls.map(([, options]) => (options as { triggerTurn: boolean }).triggerTurn)).toEqual([false, true]);
    await vi.advanceTimersByTimeAsync(60);
    expect(send.mock.calls.map(([, options]) => (options as { triggerTurn: boolean }).triggerTurn)).toEqual([false, true, true]);
    expect(send.mock.calls[2]?.[0].content).toBe("b");
  });

  it("claims a notice by rename so a second process cannot deliver it too", () => {
    // Two Pi processes on one agentDir both see the file. Rename is atomic: the winner owns
    // delivery, the loser finds nothing to send. Here the claim is made by hand, because a
    // test cannot run two real processes against one global registry.
    const storageDir = directory();
    const shell = source(storageDir, "parent", "shell");
    shell.delivery.persist("parent", shell.add("x"));
    shell.pending.length = 0;
    const [stored] = recordFiles(storageDir);
    fs.renameSync(stored!, stored!.replace(/\.json$/, ".claim"));

    shell.delivery.flush();

    expect(shell.send).not.toHaveBeenCalled();
    // …and a claim its owner died holding is handed back, not stranded.
    const claim = fs.readdirSync(storageDir).find((name) => name.endsWith(".claim"))!;
    const earlier = new Date(Date.now() - 11 * 60 * 1000);
    fs.utimesSync(join(storageDir, claim), earlier, earlier);
    shell.delivery.flush();
    expect(shell.send).toHaveBeenCalledOnce();
    expect(fs.readdirSync(storageDir)).toEqual([]);
  });

  it("restores after losing process-global and source state", async () => {
    const storageDir = directory();
    const old = source(storageDir, null);
    const item = completion("one");
    old.delivery.persist("parent", item);
    expect(recordFiles(storageDir)).toHaveLength(1);
    delete globals[key];
    vi.resetModules();
    const freshModule = await import("../shared/completion-delivery.js");
    const send = vi.fn();
    const fresh = freshModule.registerCompletionSource("shell", { storageDir, sessionId: () => "parent", pending: () => [], send });
    old.delivery.persist("parent", completion("stale"));
    old.runtime.sessionId = "parent";
    old.delivery.flush();
    fresh.flush();
    expect(old.send).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual([[item.message, { deliverAs: "steer", triggerTurn: true }]]);
    expect(recordFiles(storageDir)).toHaveLength(0);
  });

  it("isolates original parent, source, and profile even when a record is copied", () => {
    const firstDir = directory();
    const secondDir = directory();
    const old = source(firstDir);
    old.delivery.persist("parent", completion("one"));
    const [file] = recordFiles(firstDir);
    fs.copyFileSync(file!, join(secondDir, basename(file!)));
    source(firstDir, "other-parent").delivery.flush();
    source(firstDir, "parent", "child").delivery.flush();
    source(secondDir).delivery.flush();
    expect(recordFiles(firstDir)).toHaveLength(1);
    const restored = source(firstDir);
    restored.delivery.flush();
    expect(restored.send).toHaveBeenCalledTimes(1);
    expect(recordFiles(firstDir)).toHaveLength(0);
  });

  it("does not throw when the notice store is read-only", () => {
    // A locked store must not take the extension down: the sweep cannot delete, restore cannot
    // claim, and the notice simply waits for a writable moment.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const storageDir = directory();
    const shell = source(storageDir, "parent", "shell");
    shell.delivery.persist("parent", shell.add("x"));
    shell.pending.length = 0;
    fs.writeFileSync(join(storageDir, "corrupt.json"), "{");
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const name of fs.readdirSync(storageDir)) fs.utimesSync(join(storageDir, name), old, old);

    fs.chmodSync(storageDir, 0o500);
    try {
      expect(() => shell.delivery.flush()).not.toThrow();
      expect(shell.send).not.toHaveBeenCalled();
    } finally {
      fs.chmodSync(storageDir, 0o700);
    }
  });

  it("hands a claim back when its entry is dropped, so the notice is not hidden for ten minutes", () => {
    const storageDir = directory();
    const victim = source(storageDir, "parent", "victim");
    victim.delivery.persist("parent", victim.add("kept"));
    victim.pending.length = 0;
    // A source whose pending() changes another source's session during the build. That is the one
    // way an entry passes restore and is then filtered out, which used to strand its claim.
    let interfere = true;
    registerCompletionSource("saboteur", {
      storageDir,
      sessionId: () => "parent",
      pending: () => {
        if (interfere) victim.runtime.sessionId = "elsewhere";
        return [];
      },
      send: vi.fn(),
    });

    victim.delivery.flush();

    expect(fs.readdirSync(storageDir).filter((name) => name.endsWith(".claim"))).toEqual([]);
    expect(fs.readdirSync(storageDir).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    expect(victim.send).not.toHaveBeenCalled();

    // The interference stops: the same notice is still there and is delivered exactly once.
    interfere = false;
    victim.runtime.sessionId = "parent";
    victim.delivery.flush();
    expect(victim.send).toHaveBeenCalledOnce();
    expect(fs.readdirSync(storageDir)).toEqual([]);
  });

  it("refreshes the claim's time so an old notice is not mistaken for a dead claimer", () => {
    const storageDir = directory();
    let claimAgeMs = -1;
    const shell = source(storageDir, "parent", "shell", vi.fn(() => {
      const claim = fs.readdirSync(storageDir).find((name) => name.endsWith(".claim"));
      claimAgeMs = claim ? Date.now() - fs.statSync(join(storageDir, claim)).mtimeMs : -1;
    }));
    shell.delivery.persist("parent", shell.add("old"));
    shell.pending.length = 0;
    // Older than CLAIM_STALE_MS: a rename would carry this mtime to the claim untouched, and the
    // next sweep would hand it back mid-delivery.
    const earlier = new Date(Date.now() - 11 * 60 * 1000);
    for (const name of recordFiles(storageDir)) fs.utimesSync(name, earlier, earlier);

    shell.delivery.flush();

    expect(shell.send).toHaveBeenCalledOnce();
    expect(claimAgeMs).toBeGreaterThanOrEqual(0);
    expect(claimAgeMs).toBeLessThan(60_000);
  });

  it("drops the claim when an in-memory copy wins, so the notice cannot be delivered twice", () => {
    const storageDir = directory();
    const shell = source(storageDir, "parent", "shell");
    const item = shell.add("same");
    shell.delivery.persist("parent", item);
    shell.delivery.flush();
    expect(shell.send).toHaveBeenCalledOnce();
    // Both the notice and its claim are gone: a leftover claim would be handed back after
    // CLAIM_STALE_MS and reported again.
    expect(fs.readdirSync(storageDir)).toEqual([]);
  });

  it("keeps every saved notice after a grouped send fails and memory is lost", () => {
    const storageDir = directory();
    const shell = source(storageDir, "parent", "shell", vi.fn(() => { throw new Error("offline"); }));
    for (const id of ["one", "two"]) shell.delivery.persist("parent", completion(id));
    const group = shell.add("one", "two");
    shell.delivery.flush();
    expect(group.delivered).not.toHaveBeenCalled();

    const restored = source(storageDir);
    restored.delivery.flush();
    restored.delivery.flush();
    expect(restored.send.mock.calls.map(([message]) => message.content).sort()).toEqual(["one", "two"]);
    expect(restored.send.mock.calls.map(([, options]) => options.triggerTurn)).toEqual([false, true]);
    expect(fs.readdirSync(storageDir)).toEqual([]);
  });

  it("deduplicates grouped memory, repeated IDs, and disk while batching all sources", () => {
    const storageDir = directory();
    const send = vi.fn();
    const shell = source(storageDir, "parent", "shell", send);
    const child = source(storageDir, "parent", "child", send);
    for (const id of ["one", "two", "three"]) shell.delivery.persist("parent", completion(id));
    child.delivery.persist("parent", completion("one"));
    const grouped = shell.add("one", "two", "one");
    grouped.message.content = "grouped memory card";
    const duplicate = shell.add("two");
    shell.delivery.flush();
    child.delivery.flush();
    expect(send.mock.calls.map(([message]) => message.content)).toEqual(["grouped memory card", "three", "one"]);
    expect(send.mock.calls.map(([, options]) => options.triggerTurn)).toEqual([false, false, true]);
    expect(grouped.delivered).toHaveBeenCalledOnce();
    expect(duplicate.delivered).toHaveBeenCalledOnce();
    expect(shell.pending).toHaveLength(0);
    expect(recordFiles(storageDir)).toHaveLength(0);
  });

  it("removes accepted IDs, retains failed sends, and retries with one continuation", () => {
    const storageDir = directory();
    const send = vi.fn().mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error("offline"); });
    const shell = source(storageDir, "parent", "shell", send);
    const child = source(storageDir, "parent", "child", send);
    const accepted = shell.add("accepted");
    const failed = child.add("failed");
    shell.delivery.persist("parent", accepted);
    child.delivery.persist("parent", failed);
    shell.delivery.flush();
    expect(accepted.delivered).toHaveBeenCalledOnce();
    expect(failed.delivered).not.toHaveBeenCalled();
    child.delivery.flush();
    expect(send.mock.calls.map(([message]) => message.content)).toEqual(["accepted", "failed", "failed"]);
    expect(send.mock.calls[2]?.[1]).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(failed.delivered).toHaveBeenCalledOnce();
    expect(recordFiles(storageDir)).toHaveLength(0);
  });

  const [major, minor] = process.versions.node.split(".").map(Number);
  it.skipIf(major! < 22 || (major === 22 && minor! < 18))("survives a real Node process restart", () => {
    const storageDir = directory();
    const helper = new URL("../shared/completion-delivery.ts", import.meta.url).href;
    const setup = "import { registerCompletionSource } from " + JSON.stringify(helper) + "; const delivery = registerCompletionSource('shell', { storageDir: " + JSON.stringify(storageDir) + ", sessionId: () => 'parent', pending: () => [], send: (message, options) => console.log(JSON.stringify({message, options})) });";
    execFileSync(process.execPath, ["--input-type=module", "-e", setup + "delivery.persist('parent', {ids:['restart'], message:{customType:'task-exit', content:'survived restart', display:true}, delivered:()=>{}});"], { encoding: "utf8" });
    expect(recordFiles(storageDir)).toHaveLength(1);
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", setup + "delivery.flush(); delivery.flush();"], { encoding: "utf8" }).trim();
    expect(JSON.parse(output)).toEqual({ message: { customType: "task-exit", content: "survived restart", display: true }, options: { deliverAs: "steer", triggerTurn: true } });
    expect(recordFiles(storageDir)).toHaveLength(0);
  });
});

describe("unreadable and failing notices", () => {
  it("rewrites a notice whose stored file is corrupt instead of trusting it", () => {
    const storageDir = directory();
    const shell = source(storageDir);
    const item = completion("task-a");
    shell.delivery.persist("parent", item);
    const [path] = recordFiles(storageDir);
    fs.writeFileSync(path!, "{ this is not json");
    // A corrupt leftover must not become a permanent tombstone for this task.
    shell.delivery.persist("parent", item);
    expect(JSON.parse(fs.readFileSync(path!, "utf8")).taskId).toBe("task-a");
  });

  it("drops an unreadable notice file during restore so the task can be written again", () => {
    const storageDir = directory();
    const shell = source(storageDir);
    shell.delivery.persist("parent", completion("task-b"));
    const [path] = recordFiles(storageDir);
    fs.writeFileSync(path!, "not json at all");
    shell.delivery.flush();
    expect(shell.send).not.toHaveBeenCalled();
    expect(recordFiles(storageDir)).toEqual([]);
  });

  it("delivers one source's notice when another source throws", () => {
    const storageDir = directory();
    const broken = source(storageDir, "parent", "shell", vi.fn(() => {
      throw new Error("stale runtime");
    }));
    const healthy = source(storageDir, "parent", "tasks", vi.fn());
    healthy.add("task-c");
    // The broken source is registered first, so a batch-level abort would swallow task-c.
    broken.add("task-d");
    broken.delivery.flush();
    expect(healthy.send).toHaveBeenCalledTimes(1);
    expect(healthy.send.mock.calls[0]![0].content).toBe("task-c");
    // The last entry that is actually delivered carries the turn request; recording it is what
    // keeps a skipped entry from silently dropping the one thing that wakes the model.
    expect(healthy.send.mock.calls[0]![1]).toEqual({ deliverAs: "steer", triggerTurn: true });
    expect(broken.send).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ triggerTurn: true }));
  });
});
