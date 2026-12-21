#!/usr/bin/env node
// Entry point. Each path loads only what it needs: `tiny map` runs inside the agent's shell many times,
// so it must not pay for the model SDK or the UI.
//   tiny                 interactive app
//   tiny run "<task>"    one task, no app
//   tiny <command>       account, model and code commands (tiny help)
//   map|find|note|notes|browse|who|msg are internal: only the agent's shell (TINY_ROOT set) may run them
import { createInterface } from "node:readline";
// Read a secret without echoing it (falls back to a plain line when stdin is piped).
function askSecret(prompt) {
    return new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
        let muted = false;
        const r = rl;
        r._writeToOutput = (s) => r.output.write(muted ? (s.includes("\n") ? "\n" : "") : s);
        rl.question(prompt, (answer) => {
            rl.close();
            resolve(answer);
        });
        muted = true;
    });
}
// Nobody can answer a prompt here, so the mode is deny unless --auto says otherwise.
async function headless(task, auto) {
    const [{ loadConfig, resolveModel }, { namedRepo, runTurn, sessionFor }, { createGate }] = await Promise.all([
        import("./config.js"), import("./core/run.js"), import("./safety/permissions.js"),
    ]);
    const cfg = loadConfig();
    const session = sessionFor(process.cwd(), cfg);
    const repo = namedRepo(process.cwd(), task);
    if (repo)
        process.stderr.write(`Note: this task is about ${repo}, outside the current folder. Run tiny from there so permissions and memory cover it.\n`);
    const ac = new AbortController();
    process.on("SIGINT", () => ac.abort());
    const gate = createGate({
        mode: () => (auto ? "auto" : "deny"),
        ask: async () => "deny",
        onAutoAllow: (req) => process.stderr.write(`[auto-allowed] ${req.reasons.map((r) => r.detail).join("; ")}: ${req.action}\n`),
    });
    const said = new Map(); // last line printed per subagent, to skip repeats
    let code = 0;
    await runTurn({
        ...resolveModel(cfg),
        cfg, session, task, gate, signal: ac.signal,
        onEvent: (e) => {
            if (e.type === "text")
                process.stdout.write(e.delta);
            else if (e.type === "tool_start")
                process.stderr.write(`\n→ ${e.name} ${e.args.slice(0, 400)}\n`);
            else if (e.type === "tool_end")
                process.stderr.write(e.result.split("\n").slice(-3).join("\n") + "\n");
            else if (e.type === "notice")
                process.stderr.write(`\n[${e.text}]\n`);
            else if (e.type === "agent") {
                const line = `  [${e.id} ${e.status}] ${e.activity ?? e.label.slice(0, 80)}`;
                if (said.get(e.id) !== line)
                    process.stderr.write(line + "\n");
                said.set(e.id, line);
            }
            else if (e.type === "done") {
                if (e.stoppedBy !== "model")
                    process.stderr.write(`\n${e.text}\n`);
                const changed = e.changes.map((c) => (c.via ? `${c.path} (via bash)` : `${c.path} +${c.added} −${c.removed}`)).join(", ");
                const u = session.usage;
                process.stderr.write(`\n[${e.stoppedBy} · ${e.iterations} step(s) · ${u.input} in (${u.cached} cached) / ${u.output} out${changed ? ` · changed: ${changed}` : ""}]\n`);
                code = e.stoppedBy === "model" ? 0 : 1;
            }
        },
    });
    return code;
}
// Commands the agent also runs from its shell (see tools/bash.ts). Fast path: no model SDK, no UI.
async function agentCommand(cmd, args, root, memoryRoot) {
    if (cmd === "map" || cmd === "find") {
        const { renderMap, renderFind } = await import("./codemap/query.js");
        return cmd === "map" ? renderMap(root, args[0]) : renderFind(root, args.join(" "));
    }
    if (cmd === "browse")
        return (await import("./browser/browse.js")).browse(root, args);
    if (cmd === "who" || cmd === "msg") {
        const board = await import("./memory/board.js");
        if (cmd === "who")
            return board.boardSummary(memoryRoot) || "Nobody else is working in this project right now.";
        const who = process.env.TINY_WHO ? JSON.parse(process.env.TINY_WHO) : { pid: process.ppid, agent: "agent" };
        if (!args.length)
            return 'Usage: tiny msg "<text>"';
        board.record(memoryRoot, who, "msg", args.join(" "));
        return "Sent to the other agents in this project.";
    }
    const notes = await import("./memory/notes.js");
    if (cmd === "notes")
        return args[0] ? notes.readNote(memoryRoot, args[0]) : notes.memoryContext(memoryRoot) || "No notes yet.";
    const [title, ...body] = args;
    if (!title || !body.length)
        return 'Usage: tiny note "<title>" <text>';
    return `Saved note: ${notes.addNote(memoryRoot, title, body.join(" "))}`;
}
const argv = process.argv.slice(2);
const AGENT_ONLY = ["map", "find", "note", "notes", "browse", "who", "msg"];
try {
    // Inside the agent's shell (TINY_ROOT is set there) only the agent commands work: an agent must not be able to
    // log in, switch models or widen its own permission mode.
    if (process.env.TINY_ROOT && !AGENT_ONLY.includes(argv[0] ?? ""))
        throw new Error(`Not available to the agent: tiny ${argv.join(" ")}`);
    if (argv[0] === "--version" || argv[0] === "-v") {
        const { readFileSync } = await import("node:fs");
        console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    }
    else if (argv[0] === "--help" || argv[0] === "-h") {
        const { runCommand } = await import("./commands.js");
        console.log(await runCommand("help", askSecret));
    }
    else if (argv.length === 0) {
        if (!process.stdin.isTTY || !process.stdout.isTTY)
            throw new Error('The app needs an interactive terminal. For scripts use: tiny run "<task>" [--auto]');
        const { startTui } = await import("./ui/tui.js");
        startTui(process.cwd());
    }
    else if (argv[0] === "run") {
        const auto = argv.includes("--auto");
        const task = argv.slice(1).filter((a) => a !== "--auto").join(" ").trim();
        if (!task)
            throw new Error('Usage: tiny run "<task>" [--auto]   (--auto: allow actions outside the project without asking)');
        process.exitCode = await headless(task, auto);
    }
    else if (AGENT_ONLY.includes(argv[0])) {
        // Internal: the bash tool sets TINY_ROOT for the agent's shell. Users never need these.
        if (!process.env.TINY_ROOT)
            throw new Error(`"${argv[0]}" is used by the agent internally. tiny help lists your commands.`);
        console.log(await agentCommand(argv[0], argv.slice(1), process.env.TINY_ROOT, process.env.TINY_MEMORY_ROOT || process.env.TINY_ROOT));
    }
    else {
        const { runCommand } = await import("./commands.js");
        console.log(await runCommand(argv.join(" "), askSecret));
    }
}
catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
}
