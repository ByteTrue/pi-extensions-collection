#!/usr/bin/env node
// Distribution gate.
//
// npm runs only the install scripts that the root package.json policy
// decides on; every other one is blocked, and the only report is a warning
// printed after the install has already finished. Pi installs this package with a
// plain `npm install`, so a dependency that grows a postinstall lands that
// warning on every user's update. Every install script in the dependency tree
// therefore gets an explicit yes or no in package.json#allowScripts.
//
// Only production dependencies count: the extension install is prod-only, and
// script carried by a dev- or optional-only package (fsevents on macOS, reached
// through vitest's chokidar) runs nowhere on a user's machine. A `false` entry
// is a decision too: it says the script is reviewed and must not run, instead of
// being blocked by omission.
//
// Runs in CI (ci.yml) and locally: node scripts/check-allow-scripts.mjs
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** The package a lockfile entry path installs: `node_modules/a/node_modules/@s/b` is `@s/b`. */
export function entryName(path) {
  const marker = path.lastIndexOf("node_modules/");
  return marker === -1 ? null : path.slice(marker + "node_modules/".length);
}

/**
 * Whether an allowScripts entry decides on this package. An entry is a package
 * name (`canvas`), an exact version (`canvas@2.11.2`) or several of those joined
 * by `||`; either value decides, because `false` is a reviewed denial.
 */
function decided(allowScripts, name, version) {
  for (const [entry, value] of Object.entries(allowScripts ?? {})) {
    if (typeof value !== "boolean") continue;
    for (const alternative of entry.split("||")) {
      const spec = alternative.trim();
      if (spec === name || spec === `${name}@${version}`) return true;
    }
  }
  return false;
}

/**
 * Lockfile entries that carry an install script no policy entry decides on.
 * Each entry path maps to its installed package's metadata; the root and the
 * workspace symlinks have no `node_modules/` in their path, so they never match.
 */
export function uncoveredScripts(lock, allowScripts) {
  const uncovered = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const name = entryName(path);
    if (!name || entry.link || entry.dev || !entry.hasInstallScript) continue;
    if (decided(allowScripts, name, entry.version)) continue;
    uncovered.push(
      `${name}@${entry.version} has an install script; add it to allowScripts in package.json (true to allow it, false to deny it)`,
    );
  }
  return uncovered;
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf8"));
  const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  const scripted = Object.entries(lock.packages ?? {}).filter(([path, entry]) =>
    entryName(path) && !entry.link && !entry.dev && entry.hasInstallScript);
  const uncovered = uncoveredScripts(lock, rootPackage.allowScripts);
  if (uncovered.length > 0) {
    console.error("install scripts no allowScripts entry decides on:");
    for (const violation of uncovered) console.error(`  - ${violation}`);
    console.error("Update allowScripts in the root package.json.");
    process.exit(1);
  }
  console.log(`allowScripts OK (${scripted.length} install scripts decided)`);
}
