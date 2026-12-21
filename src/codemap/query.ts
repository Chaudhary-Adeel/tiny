// `tiny map` and `tiny find`: see the shape of the code before reading it (graft-style).
// The agent runs them through bash, so they cost no extra tool schema. Backed by the cached symbol index.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { truncate } from "../tools/types.ts";
import { loadIndex, SKIP_DIRS } from "./index.ts";

const MAP_LIMIT = 6000; // chars; bigger maps fall back to a folder summary

export function renderMap(root: string, path = ""): string {
  const prefix = path.replace(/\\/g, "/").replace(/^\.\/?|\/+$/g, "");
  const files = Object.entries(loadIndex(root, prefix)).filter(([f]) => !prefix || f === prefix || f.startsWith(prefix + "/"));
  if (!files.length) return `No source files under "${prefix || "."}". Use ls to look around.`;

  const full = files
    .map(([f, e]) => `${f} (${e.lines} lines)\n  ` + (e.syms.length ? e.syms.map((s) => `${s.k} ${s.n}:${s.l}`).join("  ") : "(no symbols)"))
    .join("\n");
  if (full.length <= MAP_LIMIT) return full;

  // Too big: summarise per folder, so the agent can zoom in.
  const dirs = new Map<string, { files: number; syms: number }>();
  for (const [f, e] of files) {
    const rest = f.slice(prefix ? prefix.length + 1 : 0).split("/");
    const d = (prefix ? prefix + "/" : "") + (rest.length > 1 ? rest[0] + "/" : rest[0]);
    const v = dirs.get(d) ?? { files: 0, syms: 0 };
    dirs.set(d, { files: v.files + 1, syms: v.syms + e.syms.length });
  }
  const list = [...dirs].map(([d, v]) => `${d}  ${v.files} file(s), ${v.syms} symbol(s)`).join("\n");
  return `${files.length} files, too many to list. Zoom in with: tiny map <path>\n${truncate(list, MAP_LIMIT)}`;
}

export function renderFind(root: string, name: string): string {
  if (!name) return "Usage: tiny find <name>";
  const index = loadIndex(root);
  const lower = name.toLowerCase();
  const defs = Object.entries(index).flatMap(([f, e]) => e.syms.filter((s) => s.n.toLowerCase().includes(lower)).map((s) => ({ f, s })));
  defs.sort((a, b) => Number(b.s.n === name) - Number(a.s.n === name)); // exact matches first

  const text = new Map<string, string>();
  const read = (f: string) => text.get(f) ?? (text.set(f, readFileSync(join(root, f), "utf8")), text.get(f)!);
  const out = defs.slice(0, 15).map(({ f, s }) => `${f}:${s.l}  ${s.k} ${s.n}\n    ${read(f).split("\n")[s.l - 1]?.trim().slice(0, 160)}`);
  if (!defs.length) out.push(`No definition matching "${name}".`);

  const users = mentions(root, name, Object.keys(index), read);
  out.push(users.length ? `Mentioned in ${users.length} file(s): ${users.slice(0, 20).join(", ")}${users.length > 20 ? ", ..." : ""}` : "Not mentioned in any source file.");
  return out.join("\n");
}

// Files that mention name as a whole word. git grep is native and fast; without git, scan the indexed files.
function mentions(root: string, name: string, files: string[], read: (f: string) => string): string[] {
  const git = spawnSync("git", ["grep", "-l", "-w", "-F", "--untracked", "-e", name, "--", ".", ...[...SKIP_DIRS].map((d) => `:(exclude,glob)**/${d}/**`)], { cwd: root, encoding: "utf8" });
  if (git.status === 0 || git.status === 1) {
    const indexed = new Set(files);
    return git.stdout.split("\n").filter((f) => indexed.has(f));
  }
  const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  return files.filter((f) => word.test(read(f)));
}
