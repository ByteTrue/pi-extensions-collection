import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { uncoveredScripts } from "./check-allow-scripts.mjs";

// Pi installs this package with a plain `npm install`, and npm blocks any install
// script the root package.json does not decide on, warning only once the install
// has finished. A dependency that grows a postinstall therefore lands a warning on
// every user's update. This gate keeps each decision explicit in package.json.
const check = fileURLToPath(new URL("./check-allow-scripts.mjs", import.meta.url));

/** A lockfile as npm writes it: entry path -> installed package metadata. */
const lock = (entries) => ({ lockfileVersion: 3, packages: { "": { name: "fixture" }, ...entries } });

test("every install script the dependency tree carries is decided in package.json", () => {
  const output = execFileSync(process.execPath, [check], { stdio: "pipe" }).toString();
  assert.match(output, /allowScripts OK/);
});

test("reports a production dependency whose install script no entry decides on", () => {
  const tree = lock({ "node_modules/onnxruntime-node": { version: "1.30.0", hasInstallScript: true } });
  assert.deepEqual(uncoveredScripts(tree, {}), [
    "onnxruntime-node@1.30.0 has an install script; add it to allowScripts in package.json (true to allow it, false to deny it)",
  ]);
});

test("treats an allow and a reviewed denial alike as a decision", () => {
  const tree = lock({
    "node_modules/onnxruntime-node": { version: "1.30.0", hasInstallScript: true },
    "node_modules/protobufjs": { version: "7.6.6", hasInstallScript: true },
  });
  assert.deepEqual(uncoveredScripts(tree, { "onnxruntime-node": true, protobufjs: false }), []);
});

test("matches an entry pinned to the installed version, and not to another version", () => {
  const tree = lock({ "node_modules/protobufjs": { version: "7.6.6", hasInstallScript: true } });
  assert.deepEqual(uncoveredScripts(tree, { "protobufjs@7.6.6 || protobufjs@7.7.0": true }), []);
  assert.equal(uncoveredScripts(tree, { "protobufjs@7.5.0": true }).length, 1);
});

test("ignores an install script that only a dev or optional install reaches", () => {
  const tree = lock({ "node_modules/fsevents": { version: "2.3.3", hasInstallScript: true, dev: true, optional: true } });
  assert.deepEqual(uncoveredScripts(tree, {}), []);
});

test("reads the root and the workspace entry as no installed package", () => {
  const tree = lock({ "compacted-history": { version: "0.0.0", hasInstallScript: true, link: true } });
  assert.deepEqual(uncoveredScripts(tree, {}), []);
});
