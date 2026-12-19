import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { RpcProcessAdapter, RpcProcessHandle, RpcSpawnSpec } from "../rpc-runner.js";

export interface InMemoryRpcProcess {
  readonly spec: RpcSpawnSpec;
  readonly handle: RpcProcessHandle;
  readonly stdin: PassThrough;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly commands: Record<string, unknown>[];
  readonly killCalls: Array<NodeJS.Signals | number | undefined>;
  stdinEnded: boolean;
  setExitCode(code: number | null): void;
  setSignalCode(signal: NodeJS.Signals | null): void;
  setKillResult(ok: boolean): void;
  writeEvent(event: Record<string, unknown>): void;
  writeRaw(chunk: string | Buffer): void;
  writeStderr(chunk: string | Buffer): void;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
  emitClose(code: number | null, signal?: NodeJS.Signals | null): void;
  emitError(error: Error): void;
  failStdinWrite(error: Error): void;
}

export interface InMemoryRpcAdapter {
  readonly adapter: RpcProcessAdapter;
  readonly spawns: InMemoryRpcProcess[];
  latest(): InMemoryRpcProcess;
}

export function createInMemoryRpcAdapter(options: { pid?: number } = {}): InMemoryRpcAdapter {
  const spawns: InMemoryRpcProcess[] = [];
  let nextPid = options.pid ?? 2_147_483_646;

  const adapter: RpcProcessAdapter = {
    spawn(spec) {
      const emitter = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const commands: Record<string, unknown>[] = [];
      const killCalls: Array<NodeJS.Signals | number | undefined> = [];
      let exitCode: number | null = null;
      let signalCode: NodeJS.Signals | null = null;
      let killResult = true;
      let stdinEnded = false;
      let stdinBuf = "";
      let injectedWriteError: Error | undefined;
      const pid = nextPid--;

      stdin.on("data", (chunk: Buffer) => {
        stdinBuf += chunk.toString("utf8");
        let nl = stdinBuf.indexOf("\n");
        while (nl >= 0) {
          const line = stdinBuf.slice(0, nl);
          stdinBuf = stdinBuf.slice(nl + 1);
          if (line.trim()) {
            try {
              commands.push(JSON.parse(line) as Record<string, unknown>);
            } catch {
              // Ignore non-JSON writes in the fake peer.
            }
          }
          nl = stdinBuf.indexOf("\n");
        }
      });
      stdin.on("end", () => {
        stdinEnded = true;
      });

      const originalWrite = stdin.write.bind(stdin);
      Object.defineProperty(stdin, "write", {
        configurable: true,
        value: (
          chunk: string | Buffer,
          encodingOrCb?: BufferEncoding | ((error?: Error | null) => void),
          cb?: (error?: Error | null) => void,
        ) => {
          if (injectedWriteError) {
            const err = injectedWriteError;
            injectedWriteError = undefined;
            const callback = typeof encodingOrCb === "function" ? encodingOrCb : cb;
            queueMicrotask(() => callback?.(err));
            return true;
          }
          if (typeof encodingOrCb === "function") return originalWrite(chunk, encodingOrCb);
          if (encodingOrCb !== undefined) return originalWrite(chunk, encodingOrCb, cb);
          return originalWrite(chunk);
        },
      });

      const handle = Object.assign(emitter, {
        pid,
        get exitCode() {
          return exitCode;
        },
        get signalCode() {
          return signalCode;
        },
        stdin,
        stdout,
        stderr,
        kill(signal?: NodeJS.Signals | number) {
          killCalls.push(signal);
          return killResult;
        },
      }) as unknown as RpcProcessHandle;

      const proc: InMemoryRpcProcess = {
        spec,
        handle,
        stdin,
        stdout,
        stderr,
        commands,
        killCalls,
        get stdinEnded() {
          return stdinEnded;
        },
        setExitCode(code) {
          exitCode = code;
        },
        setSignalCode(signal) {
          signalCode = signal;
        },
        setKillResult(ok) {
          killResult = ok;
        },
        writeEvent(event) {
          stdout.write(Buffer.from(`${JSON.stringify(event)}\n`));
        },
        writeRaw(chunk) {
          stdout.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        },
        writeStderr(chunk) {
          stderr.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        },
        emitExit(code, signal = null) {
          exitCode = code;
          signalCode = signal;
          emitter.emit("exit", code, signal);
        },
        emitClose(code, signal = null) {
          exitCode = code;
          signalCode = signal;
          emitter.emit("close", code, signal);
        },
        emitError(error) {
          emitter.emit("error", error);
        },
        failStdinWrite(error) {
          injectedWriteError = error;
        },
      };
      spawns.push(proc);
      return handle;
    },
  };

  return {
    adapter,
    spawns,
    latest() {
      const proc = spawns.at(-1);
      if (!proc) throw new Error("No RPC process has been spawned yet.");
      return proc;
    },
  };
}
