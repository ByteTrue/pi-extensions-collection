#!/usr/bin/env node
// Rejects commit messages that begin with a UTF-8 BOM (for example files written
// by Windows PowerShell 5.1's `Set-Content -Encoding utf8`).
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const UTF8_BOM = [0xef, 0xbb, 0xbf];

export function hasUtf8Bom(buffer) {
  return buffer.length >= 3 && UTF8_BOM.every((byte, index) => buffer[index] === byte);
}

export function checkCommitMessage(filePath, { readFile = readFileSync, error = console.error } = {}) {
  if (!filePath) {
    error("commit-msg: missing commit message file path");
    return 1;
  }
  const bytes = readFile(filePath);
  if (hasUtf8Bom(bytes)) {
    error("commit-msg: commit message starts with a UTF-8 BOM; write it without BOM (e.g. UTF8Encoding($false))");
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(checkCommitMessage(process.argv[2]));
}
