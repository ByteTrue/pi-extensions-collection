import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// The glossary's _Avoid_ lists bind the terms this repository coins, including in
// file names (CODING_STANDARDS.md). A path is checkable; prose is left to review.
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function words(text) {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** The _Avoid_ terms in a glossary, each as lowercase words. */
export function avoidTerms(glossary) {
  const terms = [];
  // A Windows checkout ends its lines with \r\n.
  for (const line of glossary.split(/\r?\n/)) {
    const match = line.trim().match(/^_Avoid_:\s*(.*)$/);
    if (!match) continue;
    // A trailing sentence explains a kept name; it is not a term.
    for (const term of match[1].split(/\.\s/)[0].split(",")) {
      const tokens = words(term);
      if (tokens.length > 0) terms.push(tokens);
    }
  }
  return terms;
}

/** Paths whose words hold a term's words in order: `subagent/worktree-isolation.test.ts` holds "worktree isolation". */
export function violations(paths, terms) {
  const hits = [];
  for (const path of paths) {
    const pathWords = words(path);
    for (const term of terms) {
      for (let start = 0; start + term.length <= pathWords.length; start++) {
        if (term.every((word, i) => pathWords[start + i] === word)) {
          hits.push(`${path}: coins "${term.join(" ")}"`);
          break;
        }
      }
    }
  }
  return hits;
}

function collectPaths(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectPaths(full));
    else out.push(relative(repoRoot, full).replaceAll("\\", "/"));
  }
  return out;
}

test("no path in the repository coins a term the glossary lists as one to avoid", () => {
  const terms = avoidTerms(readFileSync(join(repoRoot, "GLOSSARY.md"), "utf8"));
  assert.notEqual(terms.length, 0, "GLOSSARY.md lists no _Avoid_ terms");
  assert.deepEqual(violations(collectPaths(repoRoot), terms), []);
});

test("flags a path that coins an avoided term", () => {
  const terms = avoidTerms("**X**:\n_Avoid_: Sandbox, clone, worktree isolation\n");
  assert.deepEqual(
    violations(
      ["subagent/worktree-isolation.test.ts", "docs/adr/0005-subagent-worktree-isolation.md"],
      terms,
    ),
    [
      'subagent/worktree-isolation.test.ts: coins "worktree isolation"',
      'docs/adr/0005-subagent-worktree-isolation.md: coins "worktree isolation"',
    ],
  );
});

test("reads a glossary checked out with CRLF line endings", () => {
  const terms = avoidTerms("**X**:\r\n_Avoid_: Sandbox, clone, worktree isolation\r\n");
  assert.deepEqual(terms, [["sandbox"], ["clone"], ["worktree", "isolation"]]);
});

test("accepts a path that uses the defined term, and a word that merely starts with an avoided one", () => {
  const terms = avoidTerms("**Isolated Worktree**:\n_Avoid_: Sandbox, clone, worktree isolation\n");
  assert.deepEqual(
    violations(
      ["subagent/isolated-worktree.test.ts", "docs/adr/0005-subagent-isolated-worktree.md", "src/cloned.ts"],
      terms,
    ),
    [],
  );
});
