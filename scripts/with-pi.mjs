#!/usr/bin/env node
// Runs a command against another Pi release, then restores the locked install.
// Usage: node scripts/with-pi.mjs <version> -- <command> [args...]
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const PI_PACKAGES = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"];

/**
 * Installs `version` of the Pi packages, runs `command`, and restores the locked install. Returns the exit status.
 * `run` takes (command, args) and returns { status }; pass a double in tests.
 */
export function runWithPi(version, command, run = defaultRun) {
  const install = run("npm", ["install", "--no-save", "--package-lock=false", ...PI_PACKAGES.map((name) => `${name}@${version}`)]);
  if (install.status !== 0) {
    // A failed install can leave node_modules half-updated, so the lockfile is restored either way.
    const restored = restore(run);
    return restored !== 0 ? restored : (install.status ?? 1);
  }
  const result = run(command[0], command.slice(1));
  const restored = restore(run);
  // A failed restore wins: node_modules no longer matches the lockfile, so the command's own status means nothing.
  return restored !== 0 ? restored : (result.status ?? 1);
}

function restore(run) {
  const result = run("npm", ["ci"]);
  if (result.status !== 0) {
    console.error("with-pi: npm ci failed; node_modules does not match package-lock.json");
    return result.status ?? 1;
  }
  return 0;
}

function defaultRun(command, args) {
  // npm is a .cmd file on Windows, which Node refuses to spawn without a shell. cmd.exe parses the whole command
  // line itself and does not quote arguments, so anything it would read as syntax is quoted here.
  const windows = process.platform === "win32";
  const result = spawnSync(command, windows ? quoteForCmd(args) : args, { stdio: "inherit", shell: windows });
  if (result.error) {
    console.error(`with-pi: ${command} failed to start: ${result.error.message}`);
    return { status: 1 };
  }
  return { status: result.status };
}

/**
 * Wraps every argument that holds whitespace, a quote, or a cmd.exe metacharacter (`&|<>^()`) in double quotes.
 * cmd.exe still expands `%VAR%` inside them.
 */
export function quoteForCmd(args) {
  return args.map((arg) => (/^[\w@+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replaceAll('"', '""')}"`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [version, separator, ...command] = process.argv.slice(2);
  if (!version || separator !== "--" || command.length === 0) {
    console.error("usage: node scripts/with-pi.mjs <version> -- <command> [args...]");
    process.exit(2);
  }
  process.exit(runWithPi(version, command));
}
