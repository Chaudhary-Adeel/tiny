// User commands, shared by the CLI (`tiny login x`) and the TUI (`/login x`).
import { MODES } from "./safety/permissions.js";
import { allProviders, clientFor, hasStoredKey, loadConfig, PRESETS, saveConfig, setKey, splitModel } from "./config.js";
// [section, [command, what it does][]]. Commands are written without a prefix; help() adds "/" or "tiny ".
const SECTIONS = [
    ["Models", [
            ["model [provider:model]", "Show or switch the active model"],
            ["models [provider]", "List a provider's models and test the connection"],
            ["providers", "Show every provider and its sign-in status"],
        ]],
    ["Accounts", [
            ["login <provider>", "Save an API key"],
            ["logout <provider>", "Remove a saved API key"],
            ["connect <name> <url> [--key]", "Add any OpenAI-compatible server"],
            ["disconnect <name>", "Remove a custom server"],
        ]],
    ["Agents", [["agents [on|off]", "Main agent may delegate big or parallel work to subagents, or always works alone"]]],
    ["Safety", [["mode [ask|auto|deny]", "How actions outside the project are handled"]], "ask: confirm each one   auto: allow without asking   deny: always refuse"],
];
const SESSION = {
    tui: [["/clear", "Start a new conversation"], ["/cd <folder>", "Work in another folder (new conversation)"], ["/help", "Show this list"], ["/quit", "Exit  (or Ctrl+C)"], ["Esc", "Stop the running agent"]],
    cli: [["tiny", "Open the interactive app"], ['tiny run "<task>" [--auto]', "Run one task without the app"], ["tiny help", "Show this list"]],
};
// Every command word the app understands, for catching typos like "help/" or "/hlep".
export const COMMAND_NAMES = [...new Set([...SECTIONS.flatMap(([, rows]) => rows.map(([c]) => c.split(" ")[0])), "help", "clear", "cd", "quit", "exit"])];
const distance = (a, b) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++)
        d[0][j] = j;
    for (let i = 1; i <= a.length; i++)
        for (let j = 1; j <= b.length; j++)
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[a.length][b.length];
};
/**
 * Is this input meant as an app command? Returns the command line to run, or null for a task.
 * "/help", "help/", "/help/", a bare "help" or "quit" are commands; "/hlep" is a command we cannot match
 * (returned as-is, so the user gets "unknown command" with a suggestion instead of a model call).
 */
export function asCommand(input) {
    const line = input.trim();
    const m = /^\/?([a-z]+)\/?(?:\s+(.*))?$/i.exec(line);
    if (!m)
        return line.startsWith("/") ? line.slice(1) : null;
    const [, word, rest] = m;
    const known = COMMAND_NAMES.includes(word.toLowerCase());
    const slashed = line.startsWith("/") || /^[a-z]+\//i.test(line);
    if (known && (slashed || !rest))
        return `${word.toLowerCase()}${rest ? " " + rest : ""}`;
    return line.startsWith("/") ? line.slice(1) : null;
}
export function completions(line, providers) {
    const m = /^\/(\S*)(?:\s+(\S*))?$/.exec(line);
    if (!m)
        return [];
    const [, word, arg] = m;
    if (arg === undefined) {
        const rows = [...SESSION.tui.filter(([c]) => c.startsWith("/")).map(([c, d]) => [c.slice(1), d]), ...SECTIONS.flatMap(([, r]) => r)];
        const found = rows.filter(([usage]) => usage.startsWith(word));
        const width = Math.max(0, ...found.map(([usage]) => usage.length)); // descriptions in one column
        return found
            .map(([usage, d]) => ({ value: `/${usage.split(" ")[0]}${usage.includes(" ") ? " " : ""}`, hint: `/${usage.padEnd(width)}   ${d}` }))
            .filter((c) => c.value.trim() !== line); // typed in full: nothing left to offer
    }
    const args = {
        model: providers.map((p) => `${p}:`), models: providers, login: providers, logout: providers, mode: MODES, agents: ["on", "off"],
    };
    return (args[word] ?? []).filter((a) => a.startsWith(arg) && a !== arg).map((a) => ({ value: `/${word} ${a}`, hint: a }));
}
export function suggest(word) {
    const best = COMMAND_NAMES.map((c) => [c, distance(word.toLowerCase(), c)]).sort((a, b) => a[1] - b[1])[0];
    return best && best[1] <= 2 ? best[0] : null;
}
export function help(where) {
    const prefix = where === "tui" ? "/" : "tiny ";
    const sections = [["Session", SESSION[where]], ...SECTIONS.map(([t, rows, note]) => [t, rows.map(([c, d]) => [prefix + c, d]), note])];
    const width = Math.max(...sections.flatMap(([, rows]) => rows.map(([c]) => c.length))) + 3;
    return sections
        .map(([title, rows, note]) => [title, ...rows.map(([c, d]) => `  ${c.padEnd(width)}${d}`), ...(note ? [`  ${" ".repeat(width)}${note}`] : [])].join("\n"))
        .join("\n\n");
}
async function ping(provider) {
    try {
        const list = await clientFor(loadConfig(), provider, { timeout: 10_000, maxRetries: 0 }).models.list(); // never hang the app
        const ids = list.data.map((m) => m.id);
        return `✓ ${provider} reachable, ${ids.length} model(s)${ids.length ? `: ${ids.slice(0, 8).join(", ")}${ids.length > 8 ? ", ..." : ""}` : ""}`;
    }
    catch (e) {
        return `✗ ${provider} not reachable at ${allProviders(loadConfig())[provider]?.baseURL}: ${e instanceof Error ? e.message : String(e)} (is the server running? is the key right?)`;
    }
}
// Bad input comes back as a message, never as a thrown error.
export async function runCommand(line, askSecret, where = "cli", root = process.env.TINY_ROOT ?? process.cwd()) {
    try {
        return await dispatch(line, askSecret, where, root);
    }
    catch (e) {
        return e instanceof Error ? e.message : String(e);
    }
}
async function dispatch(line, askSecret, where, root) {
    const [cmd = "help", ...args] = line.trim().split(/\s+/);
    const cfg = loadConfig();
    const providers = allProviders(cfg);
    switch (cmd) {
        case "help":
            return help(where);
        case "login": {
            const name = args[0];
            if (!name)
                return "Usage: login <provider>";
            if (!providers[name])
                return `Unknown provider "${name}". Known: ${Object.keys(providers).join(", ")}`;
            const key = (await askSecret(`API key for ${name}: `)).trim();
            if (!key)
                return "No key entered, nothing saved.";
            setKey(name, key);
            return `Key saved for ${name}.\n${await ping(name)}`;
        }
        case "logout": {
            const name = args[0];
            if (!name)
                return "Usage: logout <provider>";
            if (!hasStoredKey(name))
                return `No saved key for ${name}.`;
            setKey(name, null);
            return `Logged out of ${name}.`;
        }
        case "connect": {
            const [name, baseURL] = args;
            if (!name || !baseURL)
                return "Usage: connect <name> <baseURL> [--key]";
            if (PRESETS[name])
                return `"${name}" is a built-in provider; pick another name.`;
            try {
                if (!/^https?:$/.test(new URL(baseURL).protocol))
                    throw new Error();
            }
            catch {
                return `Not a valid http(s) URL: ${baseURL}`;
            }
            const needsKey = args.includes("--key");
            cfg.providers[name] = { baseURL: baseURL.replace(/\/+$/, ""), needsKey };
            saveConfig(cfg);
            if (needsKey) {
                const key = (await askSecret(`API key for ${name}: `)).trim();
                if (key)
                    setKey(name, key);
            }
            return `Added ${name} → ${baseURL}\n${await ping(name)}\nUse it with: model ${name}:<model-id>`;
        }
        case "disconnect": {
            const name = args[0];
            if (!name || !cfg.providers[name])
                return `No custom provider "${name ?? ""}".`;
            delete cfg.providers[name];
            saveConfig(cfg);
            if (hasStoredKey(name))
                setKey(name, null);
            return `Removed ${name}.`;
        }
        case "providers":
            return Object.entries(providers)
                .map(([n, p]) => {
                const key = !p.needsKey ? "no key needed" : hasStoredKey(n) ? "key saved" : p.keyEnv && process.env[p.keyEnv] ? `key from ${p.keyEnv}` : "not logged in";
                return `${n.padEnd(12)} ${p.baseURL.padEnd(34)} ${key}${PRESETS[n] ? "" : "  (custom)"}`;
            })
                .join("\n");
        case "models":
            return ping(args[0] ?? splitModel(cfg.model).provider);
        case "model": {
            if (!args[0])
                return `Current model: ${cfg.model}`;
            const { provider } = splitModel(args[0]);
            if (!providers[provider])
                return `Unknown provider "${provider}". Known: ${Object.keys(providers).join(", ")}`;
            cfg.model = args[0];
            saveConfig(cfg);
            return `Model set to ${cfg.model}`;
        }
        case "agents": {
            if (!args[0])
                return `Subagents: ${cfg.orchestrate ? "on (main agent plans, subagents do the work)" : "off (one agent does everything)"}`;
            if (!["on", "off"].includes(args[0]))
                return "Usage: agents on|off";
            cfg.orchestrate = args[0] === "on";
            saveConfig(cfg);
            return `Subagents ${args[0]}.`;
        }
        case "mode": {
            if (!args[0])
                return `Permission mode: ${cfg.permissionMode}`;
            if (!MODES.includes(args[0]))
                return `Mode must be one of: ${MODES.join(", ")}`;
            cfg.permissionMode = args[0];
            saveConfig(cfg);
            return `Permission mode set to ${cfg.permissionMode}.${cfg.permissionMode === "auto" ? " The agent can now act outside the project without asking." : ""}`;
        }
        default:
            const hint = suggest(cmd);
            return `Unknown command "${cmd}".${hint ? ` Did you mean ${where === "tui" ? "/" : "tiny "}${hint}?` : ""} ${where === "tui" ? "/help" : "tiny help"} lists them all.`;
    }
}
