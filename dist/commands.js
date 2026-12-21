// User commands, shared by the CLI (`tiny login x`) and the TUI (`/login x`).
import { MODES } from "./safety/permissions.js";
import { allProviders, cachedModels, cacheModels, clientFor, hasStoredKey, loadConfig, PRESETS, providerReady, rememberModel, saveConfig, savedModels, setKey, splitModel } from "./config.js";
// [section, [command, what it does][]]. Commands are written without a prefix; help() adds "/" or "tiny ".
const SECTIONS = [
    ["Models", [
            ["model [provider:model]", "Show or switch the model (saved models first in the completions)"],
            ["models [provider]", "Your saved models and every signed-in provider's models; one provider: its full list"],
            ["providers", "Show every provider and its sign-in status"],
        ]],
    ["Accounts", [
            ["login <provider>", "Save an API key"],
            ["logout <provider>", "Remove a saved API key"],
            ["connect <name> <url> [--key]", "Add any OpenAI-compatible server"],
            ["disconnect <name>", "Remove a custom server"],
        ]],
    ["Agents", [
            ["agents [on|off]", "Main agent may delegate big or parallel work to subagents, or always works alone"],
            ["agents max <n|off>", "Limit subagents working at the same time (default: no limit); the rest wait their turn"],
        ]],
    ["Safety", [["mode [ask|auto|deny]", "How actions outside the project are handled"]], "ask: confirm each one   auto: allow without asking   deny: always refuse"],
];
const SESSION = {
    tui: [
        ["/new [task]", "Open a new task tab (and start the task)   Ctrl+N"],
        ["/tasks", "Every task: status, folder, model; open, stop or close   Ctrl+O"],
        ["/tab <n>", "Switch to task n   Alt+1..9, Alt+←/→"],
        ["/close [n]", "Close a task tab (stops it if it runs)"],
        ["/clear", "Start a new conversation in this tab"],
        ["/cd <folder>", "Work in another folder (new conversation in this tab)"],
        ["/help", "Show this list"],
        ["/quit", "Exit  (or Ctrl+C)"],
        ["Esc", "Stop this tab's agent (other tabs keep running)"],
    ],
    cli: [["tiny", "Open the interactive app"], ['tiny run "<task>" [--auto]', "Run one task without the app"], ["tiny help", "Show this list"]],
};
// Every command word the app understands, for catching typos like "help/" or "/hlep".
export const COMMAND_NAMES = [...new Set([...SECTIONS.flatMap(([, rows]) => rows.map(([c]) => c.split(" ")[0])), "help", "clear", "cd", "quit", "exit", "new", "tasks", "tab", "close"])];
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
export function completions(line, providers, saved = [], cached = () => []) {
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
    if (word === "model") {
        const provider = /^([^:]+):/.exec(arg)?.[1];
        const ids = provider && providers.includes(provider) ? cached(provider).map((id) => `${provider}:${id}`) : [];
        const options = [...new Set([...saved, ...(provider ? ids : providers.map((p) => `${p}:`))])];
        return options
            .filter((a) => a.toLowerCase().startsWith(arg.toLowerCase()) && a !== arg)
            .map((a) => ({ value: `/model ${a}`, hint: saved.includes(a) ? `${a}${a === saved[0] ? "   (active)" : "   (saved)"}` : a }));
    }
    const args = { models: providers, login: providers, logout: providers, mode: MODES, agents: ["on", "off", "max "], tab: [] };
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
// A provider's model ids, or why it could not be asked. Never hangs the app; a success refreshes the completion cache.
async function listModels(provider, timeout = 10_000) {
    try {
        const list = await clientFor(loadConfig(), provider, { timeout, maxRetries: 0 }).models.list();
        const ids = list.data.map((m) => m.id).sort((a, b) => a.localeCompare(b));
        cacheModels(provider, ids);
        return { ids };
    }
    catch (e) {
        return { error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
    }
}
async function ping(provider) {
    const r = await listModels(provider);
    if ("error" in r)
        return `✗ ${provider} not reachable at ${allProviders(loadConfig())[provider]?.baseURL}: ${r.error} (is the server running? is the key right?)`;
    return `✓ ${provider} reachable, ${r.ids.length} model(s)${r.ids.length ? `. See them: models ${provider}` : ""}`;
}
const mark = (spec, saved) => (spec === saved[0] ? "● " : saved.includes(spec) ? "◦ " : "  ");
function savedBlock(cfg) {
    const saved = savedModels(cfg);
    return ["Saved models   (● active  ◦ saved; switch with: model <provider:model>)", ...saved.map((m) => {
            let provider = "";
            try {
                provider = splitModel(m).provider;
            }
            catch { }
            const state = !allProviders(cfg)[provider] ? "  (provider removed)" : providerReady(cfg, provider) ? "" : "  (not logged in)";
            return `  ${mark(m, saved)}${m}${state}`;
        })].join("\n");
}
// One provider, every model it serves. Long lists in columns, so a hundred ids still fit on a screen.
async function providerModels(cfg, provider, width) {
    const r = await listModels(provider);
    if ("error" in r)
        return `✗ ${provider} not reachable at ${allProviders(cfg)[provider]?.baseURL}: ${r.error}`;
    const saved = savedModels(cfg);
    const cells = r.ids.map((id) => `${mark(`${provider}:${id}`, saved)}${id}`);
    const col = Math.min(48, Math.max(...cells.map((c) => c.length), 10) + 2);
    const per = Math.max(1, Math.floor((width - 2) / col));
    const rows = [];
    for (let i = 0; i < cells.length; i += per)
        rows.push(`  ${cells.slice(i, i + per).map((c) => (c.length >= col ? c.slice(0, col - 2) + "… " : c.padEnd(col))).join("").trimEnd()}`);
    return [`✓ ${provider}: ${r.ids.length} model(s)   (use one: model ${provider}:<id>)`, ...rows].join("\n");
}
// Every provider you can use right now, asked at the same time; the others in one line.
async function allModels(cfg) {
    const providers = Object.keys(allProviders(cfg));
    const ready = providers.filter((p) => providerReady(cfg, p));
    const saved = savedModels(cfg);
    const results = await Promise.all(ready.map(async (p) => [p, await listModels(p, 6_000)]));
    const SHOW = 12;
    const blocks = results.map(([p, r]) => {
        if ("error" in r)
            return /connection error|ECONNREFUSED|fetch failed/i.test(r.error) ? `✗ ${p}   not running at ${allProviders(cfg)[p].baseURL}` : `✗ ${p}   not reachable: ${r.error.slice(0, 100)}`;
        if (!r.ids.length)
            return `✓ ${p}   reachable, no models (pull or load one first)`;
        // The ones you use first, then the rest alphabetically.
        const ids = [...r.ids.filter((id) => saved.includes(`${p}:${id}`)), ...r.ids.filter((id) => !saved.includes(`${p}:${id}`))];
        return [`✓ ${p}   ${r.ids.length} model(s)`, ...ids.slice(0, SHOW).map((id) => `    ${mark(`${p}:${id}`, saved)}${p}:${id}`), ...(ids.length > SHOW ? [`    … ${ids.length - SHOW} more: models ${p}`] : [])].join("\n");
    });
    const rest = providers.filter((p) => !ready.includes(p));
    return [savedBlock(cfg), ...blocks, rest.length ? `Not signed in: ${rest.join(", ")}   (login <provider>)` : ""].filter(Boolean).join("\n\n");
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
        case "models": {
            if (!args[0])
                return allModels(cfg);
            if (!providers[args[0]])
                return `Unknown provider "${args[0]}". Known: ${Object.keys(providers).join(", ")}`;
            return providerModels(cfg, args[0], process.stdout.columns || 100);
        }
        case "model": {
            if (!args[0])
                return `Current model: ${cfg.model}\n\n${savedBlock(cfg)}`;
            const { provider } = splitModel(args[0]);
            if (!providers[provider])
                return `Unknown provider "${provider}". Known: ${Object.keys(providers).join(", ")}`;
            cfg.model = args[0];
            rememberModel(cfg, cfg.model);
            saveConfig(cfg);
            const known = cachedModels(provider);
            const hint = known.length && !known.includes(splitModel(args[0]).model) ? `\nNote: ${provider} did not list "${splitModel(args[0]).model}" last time (models ${provider} shows its list).` : "";
            return `Model set to ${cfg.model}${hint}`;
        }
        case "agents": {
            if (!args[0])
                return `Subagents: ${cfg.orchestrate ? "on (main agent plans, subagents do the work)" : "off (one agent does everything)"}, ${cfg.maxAgents > 0 ? `at most ${cfg.maxAgents} at the same time` : "no limit on how many at once"}.`;
            if (args[0] === "max") {
                if (args[1] === "off" || args[1] === "0") {
                    cfg.maxAgents = 0;
                    saveConfig(cfg);
                    return "No limit: every subagent starts at once.";
                }
                const n = Number(args[1]);
                if (!Number.isInteger(n) || n < 1 || n > 64)
                    return "Usage: agents max <1-64|off>. Useful for a local model server that runs only a few requests at once.";
                cfg.maxAgents = n;
                saveConfig(cfg);
                return `At most ${n} subagents at the same time; the rest wait their turn (plans started from now). agents max off removes the limit.`;
            }
            if (!["on", "off"].includes(args[0]))
                return "Usage: agents on|off|max <n>";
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
