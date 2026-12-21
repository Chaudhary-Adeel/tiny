// What you typed in the app, per project, so ↑/↓ bring it back after a restart (like a shell or Claude Code).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDir } from "../paths.ts";

const MAX = 500;
const file = (root: string) => join(projectDir(root), "history.txt");

// Oldest first, one entry per line (the input box is single-line).
export function loadHistory(root: string): string[] {
  if (!existsSync(file(root))) return [];
  const lines = readFileSync(file(root), "utf8").split("\n").filter(Boolean);
  if (lines.length > MAX * 2) writeFileSync(file(root), lines.slice(-MAX).join("\n") + "\n"); // keep the file small
  return lines.slice(-MAX);
}

export function addHistory(root: string, history: string[], line: string): string[] {
  if (!line.trim() || history.at(-1) === line) return history; // no blanks, no immediate repeats
  appendFileSync(file(root), line.replace(/\r?\n/g, " ") + "\n");
  return [...history.slice(-(MAX - 1)), line];
}
