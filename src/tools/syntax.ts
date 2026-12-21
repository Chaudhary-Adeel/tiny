// Syntax check after an edit (SWE-agent's lint-on-edit): a broken file is refused at once, instead of the agent
// finding out through a failing build three calls later. Only parse errors count; types and lint are the
// project's own business. No checker for the file type (or none installed): no opinion.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

// Async: the checker is a separate process (node --check, python), and the app with every other agent keeps running
// while it starts. A blocking spawn froze them all for each .js or .py edit.
export async function syntaxError(text: string, file: string): Promise<string | null> {
  const ext = extname(file).toLowerCase();
  if (ext === ".json") {
    try {
      JSON.parse(text);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }
  if ([".ts", ".mts", ".cts"].includes(ext)) return typescript(text);
  if ([".js", ".mjs", ".cjs"].includes(ext)) return external(text, ext, process.execPath, ["--check"]);
  if (ext === ".py") return external(text, ext, "python3", ["-c", "import ast,sys;ast.parse(open(sys.argv[1],encoding='utf-8').read(),sys.argv[1])"]);
  return null;
}

// In process, no spawn: Node's own TypeScript parser. Unsupported syntax is not a syntax error.
function typescript(text: string): string | null {
  const warn = process.emitWarning;
  process.emitWarning = () => {}; // "stripTypeScriptTypes is experimental" would land in the TUI
  try {
    stripTypeScriptTypes(text, { mode: "transform" });
    return null;
  } catch (e) {
    return (e as { code?: string }).code === "ERR_INVALID_TYPESCRIPT_SYNTAX" ? (e as Error).message.split("\n").slice(0, 6).join("\n") : null;
  } finally {
    process.emitWarning = warn;
  }
}

async function external(text: string, ext: string, cmd: string, args: string[]): Promise<string | null> {
  const dir = await mkdtemp(join(tmpdir(), "tiny-syntax-"));
  const file = join(dir, `check${ext}`);
  try {
    await writeFile(file, text);
    const r = await new Promise<{ failed: boolean; out: string }>((done) =>
      execFile(cmd, [...args, file], { encoding: "utf8", timeout: 10_000, windowsHide: true, maxBuffer: 1 << 20 }, (e, stdout, stderr) => {
        // Missing checker or timeout: no opinion. Only a checker that ran and said no counts.
        const ran = !e || typeof (e as { code?: unknown }).code === "number";
        done({ failed: !!e && ran && !(e as { killed?: boolean }).killed, out: String(stderr || stdout) });
      }),
    );
    if (!r.failed) return null;
    return r.out.replaceAll(file, "line").split("\n").filter((l) => l.trim() && !/^\s+at |^Node\.js v/.test(l)).slice(0, 6).join("\n");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
