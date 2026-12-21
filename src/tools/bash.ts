import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extract } from "../codemap/index.ts";
import { analyzeCommand, stripComments, toNative } from "../safety/analyze.ts";
import { denialMessage } from "../safety/permissions.ts";
import { SHELL } from "./shell.ts";
import { truncate, type Tool } from "./types.ts";

const sq = (p: string) => `'${p.replace(/'/g, SHELL.name === "bash" ? `'\\''` : "''")}'`; // quote for the shell, even o'neil
const CLI = sq(fileURLToPath(new URL("../cli.ts", import.meta.url)));
const NODE = sq(process.execPath);

// A few `tiny` commands inside the agent's shell, with no extra tool schema. Only these:
// the agent must not be able to run `tiny mode auto` or `tiny login` on itself.
const AGENT_COMMANDS = "map|find|note|notes|browse|who|msg";
const SHIM =
  SHELL.name === "bash"
    ? `tiny() { case "$1" in ${AGENT_COMMANDS}) ${NODE} ${CLI} "$@";; *) echo "only: tiny ${AGENT_COMMANDS.replace(/\|/g, " | ")}" >&2; return 2;; esac; }; `
    : `function tiny { if ($args[0] -in ${AGENT_COMMANDS.split("|").map((c) => `'${c}'`).join(",")}) { & ${NODE} ${CLI} @args } else { Write-Error 'only: tiny ${AGENT_COMMANDS.replace(/\|/g, " | ")}' } }; `;

const DEDUP_MIN = 200; // shorter outputs are cheaper to repeat than to explain

export const bash: Tool = {
  def: {
    type: "function",
    function: {
      name: "bash",
      description: `Run a ${SHELL.name} command in the project folder; returns stdout+stderr and the exit code. Also: tiny map [path], tiny find <name>, tiny notes [name], tiny note "<title>" <text>, tiny browse <url> [--fill sel=value] [--click sel] [--wait ms|sel] [--shot file.png]. Do not edit files with it: use edit.`,
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "The command to run" },
          timeout_sec: { type: "number", description: "Default 60, max 600" },
        },
        required: ["command"],
      },
    },
  },
  async run(args, ctx) {
    const command = String(args.command ?? "").trim();
    if (!command) return "Error: command is empty.";

    const req = { tool: "bash", action: command, reasons: analyzeCommand(ctx.root, command) };
    const decision = await ctx.gate.check(req);
    if (!decision.allowed) return denialMessage(req, decision);

    const timeout = Math.min(Math.max(1, Number(args.timeout_sec) || 60), 600) * 1000;
    const { out, status } = await exec(SHIM + command, ctx.root, timeout, ctx.signal, ctx.who, ctx.memoryRoot);

    // Same command, same output, still in context? Send a one-line note instead of the text again.
    if (out.length >= DEDUP_MIN && ctx.seen) {
      if (ctx.seen.get(command) === out) return `Same output as your last run of this command; it is already in your context above.\n${status}`;
      ctx.seen.set(command, out);
    }
    return `${tooBig(ctx.root, command, out) ?? truncate(out || "(no output)")}\n${status}`;
  },
};

const LIMIT = 8000; // chars of output the model gets (truncate's default)
const unquote = (s: string) => s.replace(/^["']|["']$/g, "");

/**
 * The model asked for more than fits. Rather than cut it blind, give the cheapest useful view: a whole big source file
 * becomes its outline (where everything is, by line), anything else keeps head and tail plus how to narrow it.
 * Whatever the model chose to run, it ends up on the cheap path.
 */
export function tooBig(root: string, command: string, out: string): string | null {
  if (out.length <= LIMIT) return null;
  const c = stripComments(command).trim();
  const read = /^(?:cd\s+("[^"]+"|'[^']+'|\S+)\s*&&\s*)?(?:cat(?:\s+-n)?|type|Get-Content)\s+("[^"]+"|'[^']+'|[^\s|;&<>]+)$/.exec(c);
  if (read) {
    const file = resolve(read[1] ? resolve(root, toNative(unquote(read[1]))) : root, toNative(unquote(read[2])));
    try {
      const text = readFileSync(file, "utf8");
      const syms = extract(text);
      if (syms.length >= 3) {
        const lines = text.split("\n");
        const name = relative(root, file).replace(/\\/g, "/");
        const numbered = (l: string, i: number) => `${String(i + 1).padStart(5)}  ${l}`;
        return truncate([
          `${name} has ${lines.length} lines, too long to read whole. Where everything is (line, kind, name):`,
          ...syms.map((s) => `${String(s.l).padStart(5)}  ${s.k} ${s.n}`),
          "First lines:",
          ...lines.slice(0, 25).map(numbered),
          `Read the part you need: sed -n 'START,ENDp' ${name}`,
        ].join("\n"), LIMIT);
      }
    } catch {} // not a readable file: fall through to the plain cut
  }
  const head = /^(?:cd\s+\S+\s*&&\s*)?(\S+)/.exec(c)?.[1] ?? "";
  const searching = /\b(grep|rg|findstr|Select-String)\b/.test(head) || (head === "git" && /\bgrep\b/.test(c));
  const hint = searching
    ? "Too many matches: list the files with grep -l, narrow with --include=*.ext or a more exact pattern, or use tiny find <name> for a definition."
    : /^(find|ls|tree|dir|Get-ChildItem)$/.test(head)
      ? "Listing too long: tiny map [path] shows the code with line numbers; or narrow the listing."
      : "The middle was cut: narrow the output (grep, head, tail, sed -n 'a,bp') rather than running it again.";
  return `${truncate(out, LIMIT)}\n[${hint}]`;
}

const KEEP = 200_000; // chars of output held in memory: the first and the last KEEP, the middle is dropped

// Runs the command and always comes back: on timeout or Esc the whole process tree is killed and we return
// at once, without waiting for grandchildren (`find /`, dev servers) that may still hold the output pipes.
function exec(script: string, cwd: string, timeout: number, signal?: AbortSignal, who?: unknown, memoryRoot?: string): Promise<{ out: string; status: string }> {
  return new Promise((done) => {
    // stdin closed: a command that waits for input (an editor, "Ok to proceed?") fails fast instead of hanging.
    const child = spawn(SHELL.file, SHELL.args(script), {
      cwd, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TINY_ROOT: cwd, TINY_WHO: who ? JSON.stringify(who) : "", ...(memoryRoot && { TINY_MEMORY_ROOT: memoryRoot }) },
    });
    child.stdout.setEncoding("utf8"); // decode across chunk boundaries: no split multi-byte characters
    child.stderr.setEncoding("utf8");
    let head = "";
    let tail = "";
    let dropped = 0;
    const collect = (d: string) => {
      let s = d;
      if (head.length < KEEP) {
        const room = KEEP - head.length;
        head += s.slice(0, room);
        s = s.slice(room);
      }
      if (!s) return;
      tail += s;
      if (tail.length > KEEP) {
        dropped += tail.length - KEEP;
        tail = tail.slice(-KEEP);
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const output = () => (head + (dropped ? `\n... [${dropped} chars dropped] ...\n` : "") + tail).trim();

    let finished = false;
    const finish = (status: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      done({ out: output(), status });
    };
    const stop = (status: string) => {
      killTree(child.pid);
      finish(status);
    };
    const onAbort = () => stop("[stopped by user]");
    const timer = setTimeout(() => stop(`[killed: timeout ${timeout / 1000}s]`), timeout);
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });

    child.on("error", (e) => {
      head = `Error: ${e.message}`;
      finish("[failed to start]");
    });
    // "exit" fires when the shell ends; give its pipes a moment to drain, but never wait on lingering children.
    child.on("exit", (code, sig) => setTimeout(() => finish(sig ? `[killed: ${sig}]` : `[exit ${code}]`), 50));
    child.on("close", (code, sig) => finish(sig ? `[killed: ${sig}]` : `[exit ${code}]`));
  });
}

export function killTree(pid?: number): void {
  if (!pid) return;
  if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
  else {
    try {
      process.kill(-pid, "SIGKILL"); // the whole process group (spawned detached)
    } catch {}
  }
}
