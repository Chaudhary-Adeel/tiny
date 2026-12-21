import { spawn } from "node:child_process";
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extract } from "../codemap/index.js";
import { off, outDir } from "../paths.js";
import { analyzeCommand, stripComments, toNative } from "../safety/analyze.js";
import { denialMessage } from "../safety/permissions.js";
import { SHELL } from "./shell.js";
import { truncate } from "./types.js";
const sq = (p) => `'${p.replace(/'/g, SHELL.name === "bash" ? `'\\''` : "''")}'`; // quote for the shell, even o'neil
const CLI = sq(fileURLToPath(new URL(`../cli.${import.meta.url.endsWith(".ts") ? "ts" : "js"}`, import.meta.url))); // src/ when run from source, dist/ when installed
const NODE = sq(process.execPath);
// A few `tiny` commands inside the agent's shell, with no extra tool schema. Only these:
// the agent must not be able to run `tiny mode auto` or `tiny login` on itself.
const AGENT_COMMANDS = "map|find|note|notes|browse|who|msg";
const SHIM = SHELL.name === "bash"
    ? `tiny() { case "$1" in ${AGENT_COMMANDS}) ${NODE} ${CLI} "$@";; *) echo "only: tiny ${AGENT_COMMANDS.replace(/\|/g, " | ")}" >&2; return 2;; esac; }; `
    : `function tiny { if ($args[0] -in ${AGENT_COMMANDS.split("|").map((c) => `'${c}'`).join(",")}) { & ${NODE} ${CLI} @args } else { Write-Error 'only: tiny ${AGENT_COMMANDS.replace(/\|/g, " | ")}' } }; `;
const DEDUP_MIN = 200; // shorter outputs are cheaper to repeat than to explain
export const bash = {
    def: {
        type: "function",
        function: {
            name: "bash",
            description: `Run a ${SHELL.name} command in the project folder; returns stdout+stderr and the exit code. Also: tiny map [path], tiny find <name>, tiny notes [name], tiny note "<title>" <text>, tiny browse <url> [--fill sel=value] [--click sel] [--wait ms|sel] [--shot file.png]. Do not edit files with it: use edit. Servers, watchers and builds that may outlast the timeout: background true.`,
            parameters: {
                type: "object",
                properties: {
                    command: { type: "string", description: "The command to run" },
                    timeout_sec: { type: "number", description: "Default 60, max 600" },
                    background: { type: "boolean", description: "Start it and return at once with a log file to check later" },
                },
                required: ["command"],
            },
        },
    },
    async run(args, ctx) {
        const command = String(args.command ?? "").trim();
        if (!command)
            return "Error: command is empty.";
        const req = { tool: "bash", action: command, reasons: analyzeCommand(ctx.root, command) };
        const decision = await ctx.gate.check(req);
        if (!decision.allowed)
            return denialMessage(req, decision);
        if (args.background === true || args.background === "true")
            return startJob(command, ctx);
        const timeout = Math.min(Math.max(1, Number(args.timeout_sec) || 60), 600) * 1000;
        const { out, status } = await exec(SHIM + command, ctx.root, timeout, ctx.signal, envFor(ctx));
        // Same command, same output, still in context? Send a one-line note instead of the text again.
        if (out.length >= DEDUP_MIN && ctx.seen) {
            if (ctx.seen.get(command) === out)
                return `Same output as your last run of this command; it is already in your context above.\n${status}`;
            ctx.seen.set(command, out);
        }
        const save = off("outfile") ? undefined : () => saveOutput(ctx.root, out);
        return `${tooBig(ctx.root, command, out, save) ?? truncate(out || "(no output)")}\n${status}`;
    },
};
const envFor = (ctx) => ({
    ...process.env, TINY_ROOT: ctx.root, TINY_WHO: ctx.who ? JSON.stringify(ctx.who) : "", ...(ctx.memoryRoot && { TINY_MEMORY_ROOT: ctx.memoryRoot }),
});
const KEEP_FILES = 20; // saved outputs per project; older ones go
// The whole output, for grep and sed -n, so a slow command never has to run twice to see its middle.
function saveOutput(root, out) {
    const dir = outDir(root);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${Date.now()}.txt`);
    writeFileSync(file, out);
    const old = readdirSync(dir).filter((f) => /^\d+\.txt$/.test(f)).sort().slice(0, -KEEP_FILES);
    for (const f of old)
        rmSync(join(dir, f), { force: true });
    return file;
}
// Background jobs: output goes to a log, the call returns at once. They end with tiny (exit, Ctrl+C): a dev server
// started for a check should not outlive the session.
const jobs = new Set();
process.once("exit", () => jobs.forEach((pid) => killTree(pid)));
function startJob(command, ctx) {
    const dir = outDir(ctx.root);
    mkdirSync(dir, { recursive: true });
    const log = join(dir, `job-${Date.now()}.log`);
    const fd = openSync(log, "a");
    const child = spawn(SHELL.file, SHELL.args(SHIM + command), {
        cwd: ctx.root, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", fd, fd], env: envFor(ctx),
    });
    closeSync(fd);
    const end = (s) => {
        if (child.pid)
            jobs.delete(child.pid);
        appendFileSync(log, `\n[${s}]\n`);
    };
    child.on("error", (e) => end(`failed to start: ${e.message}`));
    child.on("exit", (code, sig) => end(sig ? `killed: ${sig}` : `exit ${code}`));
    if (!child.pid)
        return `Error: could not start the command.`;
    jobs.add(child.pid);
    child.unref();
    const stop = process.platform === "win32" ? `taskkill /pid ${child.pid} /T /F` : `kill -- -${child.pid}`;
    return `Started in the background (pid ${child.pid}). Log: ${log}\nCheck it when you need the result: tail -n 20 ${sq(log)} (it ends with [exit N] when done). Do not poll with sleep. Stop it: ${stop}`;
}
const LIMIT = 8000; // chars of output the model gets (truncate's default)
const unquote = (s) => s.replace(/^["']|["']$/g, "");
/**
 * The model asked for more than fits. Rather than cut it blind, give the cheapest useful view: a whole big source file
 * becomes its outline (where everything is, by line), anything else keeps head and tail plus how to narrow it.
 * Whatever the model chose to run, it ends up on the cheap path.
 */
export function tooBig(root, command, out, save) {
    if (out.length <= LIMIT)
        return null;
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
                const numbered = (l, i) => `${String(i + 1).padStart(5)}  ${l}`;
                return truncate([
                    `${name} has ${lines.length} lines, too long to read whole. Where everything is (line, kind, name):`,
                    ...syms.map((s) => `${String(s.l).padStart(5)}  ${s.k} ${s.n}`),
                    "First lines:",
                    ...lines.slice(0, 25).map(numbered),
                    `Read the part you need: sed -n 'START,ENDp' ${name}`,
                ].join("\n"), LIMIT);
            }
        }
        catch { } // not a readable file: fall through to the plain cut
    }
    const head = /^(?:cd\s+\S+\s*&&\s*)?(\S+)/.exec(c)?.[1] ?? "";
    const searching = /\b(grep|rg|findstr|Select-String)\b/.test(head) || (head === "git" && /\bgrep\b/.test(c));
    const hint = searching
        ? "Too many matches: list the files with grep -l, narrow with --include=*.ext or a more exact pattern, or use tiny find <name> for a definition."
        : /^(find|ls|tree|dir|Get-ChildItem)$/.test(head)
            ? "Listing too long: tiny map [path] shows the code with line numbers; or narrow the listing."
            : "The middle was cut: narrow the output (grep, head, tail, sed -n 'a,bp') rather than running it again.";
    const file = save?.();
    return `${truncate(out, LIMIT)}\n[${hint}${file ? ` Full output: ${file} (grep or sed -n it; no need to run the command again).` : ""}]`;
}
const KEEP = 200_000; // chars of output held in memory: the first and the last KEEP, the middle is dropped
// Runs the command and always comes back: on timeout or Esc the whole process tree is killed and we return
// at once, without waiting for grandchildren (`find /`, dev servers) that may still hold the output pipes.
function exec(script, cwd, timeout, signal, env) {
    return new Promise((done) => {
        // stdin closed: a command that waits for input (an editor, "Ok to proceed?") fails fast instead of hanging.
        const child = spawn(SHELL.file, SHELL.args(script), {
            cwd, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"],
            env,
        });
        child.stdout.setEncoding("utf8"); // decode across chunk boundaries: no split multi-byte characters
        child.stderr.setEncoding("utf8");
        let head = "";
        let tail = "";
        let dropped = 0;
        const collect = (d) => {
            let s = d;
            if (head.length < KEEP) {
                const room = KEEP - head.length;
                head += s.slice(0, room);
                s = s.slice(room);
            }
            if (!s)
                return;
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
        const finish = (status) => {
            if (finished)
                return;
            finished = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            done({ out: output(), status });
        };
        const stop = (status) => {
            killTree(child.pid);
            finish(status);
        };
        const onAbort = () => stop("[stopped by user]");
        const timer = setTimeout(() => stop(`[killed: timeout ${timeout / 1000}s]`), timeout);
        if (signal?.aborted)
            return onAbort();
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
export function killTree(pid) {
    if (!pid)
        return;
    if (process.platform === "win32")
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => { });
    else {
        try {
            process.kill(-pid, "SIGKILL"); // the whole process group (spawned detached)
        }
        catch { }
    }
}
