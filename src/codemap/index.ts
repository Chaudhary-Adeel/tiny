// A small symbol index (functions, classes, types) for the project, cached on disk per file by mtime+size.
// Lets the agent see the shape of the code without reading whole files: the biggest token saver for coding.
// shortcut: line regexes, not a parser; nested or multi-line declarations can be missed. Upgrade to tree-sitter if needed.
import { execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { projectDir } from "../paths.ts";

export type Sym = { n: string; k: string; l: number }; // name, kind, 1-based line
type Entry = { mtime: number; size: number; lines: number; syms: Sym[] };
type Index = Record<string, Entry>;

const SOURCE = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".cs", ".rb", ".php", ".swift", ".c", ".h", ".cpp", ".hpp", ".vue", ".svelte"]);
export const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "out", "bin", "obj", "target", ".next", "vendor", "__pycache__", ".venv", "venv", "coverage"]);
const MAX_BYTES = 1_000_000;

// [pattern, kind]. Each pattern captures the name in group "n".
const RULES: [RegExp, string][] = [
  [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+(?<n>[\w$]+)/, "fn"],
  [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(?<n>[\w$]+)/, "class"],
  [/^\s*(?:export\s+)?(?:declare\s+)?(?:interface|type|enum)\s+(?<n>[\w$]+)/, "type"],
  [/^\s*(?:export\s+)?const\s+(?<n>[\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>/, "fn"],
  [/^\s*export\s+(?:const|let)\s+(?<n>[\w$]+)/, "const"],
  [/^\s*(?:async\s+)?def\s+(?<n>\w+)/, "fn"],
  [/^\s*class\s+(?<n>\w+)\s*[(:]/, "class"],
  [/^func\s+(?:\([^)]*\)\s*)?(?<n>\w+)/, "fn"],
  [/^type\s+(?<n>\w+)\s+(?:struct|interface)/, "type"],
  [/^\s*(?:pub(?:\([\w:]+\))?\s+)?(?:async\s+)?fn\s+(?<n>\w+)/, "fn"],
  [/^\s*(?:pub(?:\([\w:]+\))?\s+)?(?:struct|enum|trait)\s+(?<n>\w+)/, "type"],
  [/^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|final)\s+)*(?:class|interface|record|struct|enum)\s+(?<n>\w+)/, "type"],
  [/^\s*(?:(?:public|private|protected|internal|static|virtual|override|async|final)\s+)+[\w<>\[\],.? ]+\s+(?<n>\w+)\s*\(/, "method"],
];

export function extract(text: string): Sym[] {
  const syms: Sym[] = [];
  text.split("\n").forEach((line, i) => {
    if (line.length > 300) return;
    for (const [re, k] of RULES) {
      const n = re.exec(line)?.groups?.n;
      if (n) {
        syms.push({ n, k, l: i + 1 });
        break;
      }
    }
  });
  return syms;
}

// git knows what is ignored; without git, walk and skip the usual build folders.
export function listFiles(root: string): string[] {
  const git = spawnSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 });
  // Skip build folders even when git lists them: plenty of repos have no .gitignore for node_modules.
  if (git.status === 0) return git.stdout.split("\n").filter((f) => f && !f.split("/").some((seg) => SKIP_DIRS.has(seg)));
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") && e.name !== ".github") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) !SKIP_DIRS.has(e.name) && walk(full);
      else out.push(relative(root, full).replace(/\\/g, "/"));
      if (out.length > 20_000) return; // shortcut: huge non-git trees are cut off; use git
    }
  };
  walk(root);
  return out;
}

const cache = new Map<string, Index>(); // in-memory copy per project root

// Refresh only files whose mtime or size changed; save if anything did. With a prefix (tiny map src/api) only the
// files under it are checked: on a big project the rest is taken from the cache as it is.
export function loadIndex(root: string, prefix = ""): Index {
  const file = join(projectDir(root), "codemap.json");
  let index: Index = cache.get(root) ?? (existsSync(file) ? safeParse(readFileSync(file, "utf8")) : {});
  const next: Index = {};
  let dirty = false;
  const under = (rel: string) => !prefix || rel === prefix || rel.startsWith(prefix + "/");
  for (const rel of listFiles(root)) {
    if (!SOURCE.has(extname(rel).toLowerCase())) continue;
    if (!under(rel)) {
      if (index[rel]) next[rel] = index[rel];
      continue;
    }
    let st;
    try {
      st = statSync(join(root, rel));
    } catch {
      continue; // listed by git but deleted
    }
    if (st.size > MAX_BYTES) continue;
    const old = index[rel];
    if (old && old.mtime === st.mtimeMs && old.size === st.size) {
      next[rel] = old;
      continue;
    }
    const text = readFileSync(join(root, rel), "utf8");
    next[rel] = { mtime: st.mtimeMs, size: st.size, lines: text.split("\n").length, syms: extract(text) };
    dirty = true;
  }
  if (dirty || Object.keys(index).length !== Object.keys(next).length) save(file, next);
  cache.set(root, next);
  return next;
}

// Several agents run tiny map at the same time. Written in place, a reader could catch half a file, take it for broken
// and index the whole project again. A rename swaps the whole file at once.
function save(file: string, index: Index): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(index));
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true }); // shortcut: a cache that is not saved is rebuilt next time, never fatal
  }
}

function safeParse(s: string): Index {
  try {
    return JSON.parse(s) as Index;
  } catch {
    return {}; // a broken cache is rebuilt, never fatal
  }
}

// Files that differ from the last commit: modified, deleted, staged or new (not ignored). Paths relative to root.
// null without git. git keeps a cache of file states, so this costs about the same on 100 files as on 100,000.
export function changedFilesAsync(root: string): Promise<string[] | null> {
  const run = (args: string[]) =>
    new Promise<string[] | null>((done) =>
      execFile("git", args, { cwd: root, maxBuffer: 64 << 20, windowsHide: true }, (err, stdout) => done(err ? null : String(stdout).split("\0").filter(Boolean))),
    );
  return Promise.all([
    run(["ls-files", "-z", "-m", "-o", "--exclude-standard"]), // changed in the work tree, and untracked
    run(["diff", "-z", "--cached", "--name-only", "--relative"]), // staged (a command ran git add)
  ]).then(([work, staged]) =>
    work === null ? null : [...new Set([...work, ...(staged ?? [])])].filter((f) => !f.split("/").some((seg) => SKIP_DIRS.has(seg))),
  );
}

// Same list without blocking the event loop (used while the app is on screen).
export function listFilesAsync(root: string): Promise<string[]> {
  return new Promise((done) =>
    execFile("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, maxBuffer: 64 << 20 }, (err, stdout) =>
      done(err ? listFiles(root) : stdout.split("\n").filter((f) => f && !f.split("/").some((seg) => SKIP_DIRS.has(seg)))),
    ),
  );
}
