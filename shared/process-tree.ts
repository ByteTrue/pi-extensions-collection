import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const WINDOWS_SYSTEM_DIR = join(process.env.SystemRoot || "C:\\Windows", "System32");
const KILL_VERIFY_MS = 400;
const KILL_POLL_MS = 20;

/** True while the OS still has a process with this pid (including a not-yet-reaped zombie). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function execFileAsync(file: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function waitForDeath(pid: number, ms: number, checkGroup: boolean): Promise<boolean> {
  const deadline = Date.now() + ms;
  const dead = () => !isProcessAlive(pid) && !(checkGroup && isProcessGroupAlive(pid));
  while (!dead()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, KILL_POLL_MS));
  }
  return true;
}

/**
 * Kills a process and, where the platform provides process groups / a tree command, its descendants.
 * Resolves true only when the target pid (and, on POSIX, the whole process group when one was
 * signalled) is confirmed gone. A failed kill is never reported as success: callers must keep the
 * journal/task for a retry instead of forgetting a live process.
 */
export async function killProcessTree(pid: number, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  if (platform === "win32") {
    let attempted = false;
    try {
      await execFileAsync(join(WINDOWS_SYSTEM_DIR, "taskkill.exe"), ["/PID", String(pid), "/T", "/F"]);
      attempted = true;
    } catch {
      // Fall through to the single-process kill below.
    }
    if (!isProcessAlive(pid)) return true;
    try {
      process.kill(pid, "SIGKILL");
      attempted = true;
    } catch {
      // The liveness check decides.
    }
    if (!isProcessAlive(pid)) return true;
    if (!attempted) return false;
    // Give the OS a short moment to finish termination (and for our own direct child, to be
    // reaped) before deciding whether the journal must stay for a retry.
    return waitForDeath(pid, KILL_VERIFY_MS, false);
  }

  if (platform === "darwin") {
    try {
      process.kill(-pid, "SIGSTOP");
    } catch {}
  }
  let groupSignalled = false;
  try {
    process.kill(-pid, "SIGKILL");
    groupSignalled = true;
  } catch {}
  if (groupSignalled) {
    return waitForDeath(pid, KILL_VERIFY_MS, true);
  }
  let directSignalled = false;
  try {
    process.kill(pid, "SIGKILL");
    directSignalled = true;
  } catch {}
  if (!directSignalled) return !isProcessAlive(pid);
  return waitForDeath(pid, KILL_VERIFY_MS, false);
}

/** Synchronous POSIX best-effort tree signal for process `exit` hooks. Windows returns false. */
export function killProcessTreeSync(pid: number, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, "SIGKILL");
    return true;
  } catch {
    try {
      process.kill(pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  }
}

function parseLinuxStartTicks(stat: string): number | undefined {
  // The comm field is parenthesised and may itself contain spaces or ')'. Fields after the last
  // ')' start at field 3 (state); starttime is field 22, i.e. index 19 in this remainder.
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const rest = stat.slice(close + 2).trim().split(/\s+/);
  const startTime = rest[19];
  return startTime && /^\d+$/.test(startTime) ? Number(startTime) : undefined;
}

function parseLinuxBootTimeMs(): number | undefined {
  try {
    const match = /^btime\s+(\d+)/m.exec(readFileSync("/proc/stat", "utf8"));
    return match ? Number(match[1]) * 1000 : undefined;
  } catch {
    return undefined;
  }
}

function linuxProcessStartMs(pid: number): number | undefined {
  try {
    const ticks = parseLinuxStartTicks(readFileSync(`/proc/${pid}/stat`, "utf8"));
    const boot = parseLinuxBootTimeMs();
    if (ticks === undefined || boot === undefined) return undefined;
    // USER_HZ is 100 on Linux; the tolerance covers btime's 1-second granularity.
    return boot + ticks * 10;
  } catch {
    return undefined;
  }
}

/** The current process's own start time, derived from its uptime (no OS query needed). */
export function approximateProcessStartMs(): number {
  return Math.round(Date.now() - process.uptime() * 1000);
}

export const PROCESS_START_TOLERANCE_MS = 5000;

/**
 * Queries when `pid` started (Unix epoch ms). Returns undefined when the platform cannot report
 * it; callers use liveness as the fallback so an unverifiable orphan is not lost forever.
 */
export async function processStartTimeMs(pid: number, platform: NodeJS.Platform = process.platform): Promise<number | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (platform === "linux") return linuxProcessStartMs(pid);
  if (platform === "darwin") {
    try {
      const out = (await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)])).trim();
      const parsed = out ? Date.parse(out) : Number.NaN;
      return Number.isFinite(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  if (platform === "win32") {
    try {
      const out = (await execFileAsync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `try { [DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds() } catch { exit 1 }`,
      ])).trim();
      const parsed = Number(out);
      return Number.isFinite(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * True when `pid` still looks like the process recorded with `expectedMs`; false when the pid
 * was reused by a different process; undefined when identity could not be determined.
 */
export async function processStartMatches(
  pid: number,
  expectedMs: number,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean | undefined> {
  const actual = await processStartTimeMs(pid, platform);
  if (actual === undefined) return undefined;
  return Math.abs(actual - expectedMs) <= PROCESS_START_TOLERANCE_MS;
}

/** Synchronous check where the platform supports it (Linux only); undefined otherwise. */
export function processStartMatchesSync(pid: number, expectedMs: number, platform: NodeJS.Platform = process.platform): boolean | undefined {
  if (platform !== "linux") return undefined;
  const actual = linuxProcessStartMs(pid);
  if (actual === undefined) return undefined;
  return Math.abs(actual - expectedMs) <= PROCESS_START_TOLERANCE_MS;
}

/**
 * One per-reaper start-time matcher. Repeated queries for the same pid/start pair are memoised
 * within the pass, and the current process is compared locally instead of spawning a probe.
 */
export function createProcessStartMatcher(
  platform: NodeJS.Platform = process.platform,
): (pid: number, expectedMs: number) => Promise<boolean | undefined> {
  const checks = new Map<string, Promise<boolean | undefined>>();
  return (pid, expectedMs) => {
    if (platform === process.platform && pid === process.pid) {
      return Promise.resolve(Math.abs(approximateProcessStartMs() - expectedMs) <= PROCESS_START_TOLERANCE_MS);
    }
    const key = `${pid}:${expectedMs}`;
    let check = checks.get(key);
    if (!check) {
      check = processStartMatches(pid, expectedMs, platform);
      checks.set(key, check);
    }
    return check;
  };
}

/** Exposed for unit tests: parses the Linux /proc/<pid>/stat starttime (field 22, clock ticks). */
export function parseLinuxStartTime(stat: string): number | undefined {
  return parseLinuxStartTicks(stat);
}
