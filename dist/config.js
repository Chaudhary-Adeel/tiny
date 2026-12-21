// Config, credentials and model resolution. Everything lives in ~/.tiny-harness, never in the project.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import OpenAI from "openai";
import { HOME } from "./paths.js";
const CONFIG = join(HOME, "config.json");
const AUTH = join(HOME, "auth.json");
// Every preset speaks the OpenAI chat-completions protocol, which is what makes the harness model agnostic.
export const PRESETS = {
    ollama: { baseURL: "http://localhost:11434/v1", needsKey: false },
    lmstudio: { baseURL: "http://localhost:1234/v1", needsKey: false },
    openrouter: { baseURL: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", needsKey: true },
    openai: { baseURL: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", needsKey: true },
    anthropic: { baseURL: "https://api.anthropic.com/v1/", keyEnv: "ANTHROPIC_API_KEY", needsKey: true },
    deepseek: { baseURL: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY", needsKey: true },
};
const DEFAULTS = { model: "ollama:qwen2.5-coder:14b", maxIterations: 0, permissionMode: "ask", compactAt: 90_000, orchestrate: true, providers: {} };
function readJson(file, fallback) {
    if (!existsSync(file))
        return fallback;
    try {
        return JSON.parse(readFileSync(file, "utf8"));
    }
    catch {
        throw new Error(`${file} is not valid JSON. Fix or delete it.`);
    }
}
function writeJson(file, data, secret = false) {
    mkdirSync(HOME, { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: secret ? 0o600 : 0o644 });
    if (secret)
        chmodSync(file, 0o600); // no-op on Windows, where the home folder is already private to the user
}
// saveConfig writes every field, so older config files carry the former default limit of 25 steps.
// shortcut: a deliberate limit of exactly 25 reads as 0 (none); set 26 or any other number to keep one.
export const loadConfig = () => {
    const c = { ...DEFAULTS, ...readJson(CONFIG, {}) };
    return c.maxIterations === 25 ? { ...c, maxIterations: 0 } : c;
};
export const saveConfig = (c) => writeJson(CONFIG, c);
const loadAuth = () => readJson(AUTH, {});
export function setKey(provider, key) {
    const auth = loadAuth();
    if (key)
        auth[provider] = key;
    else
        delete auth[provider];
    writeJson(AUTH, auth, true);
}
export const hasStoredKey = (provider) => provider in loadAuth();
export function allProviders(c) {
    return { ...PRESETS, ...c.providers };
}
// "ollama:qwen2.5-coder:14b" -> provider "ollama", model "qwen2.5-coder:14b" (model names may contain ':')
export function splitModel(spec) {
    const i = spec.indexOf(":");
    if (i <= 0 || i === spec.length - 1)
        throw new Error(`Model must look like provider:model, got "${spec}"`);
    return { provider: spec.slice(0, i), model: spec.slice(i + 1) };
}
export function clientFor(c, providerName, opts = {}) {
    const p = allProviders(c)[providerName];
    if (!p)
        throw new Error(`Unknown provider "${providerName}". Add it with: tiny connect ${providerName} <baseURL>`);
    const key = loadAuth()[providerName] ?? (p.keyEnv ? process.env[p.keyEnv] : undefined);
    if (p.needsKey && !key)
        throw new Error(`No API key for ${providerName}. Run: tiny login ${providerName}`);
    return new OpenAI({ baseURL: p.baseURL, apiKey: key ?? "not-needed", ...opts });
}
export function resolveModel(c, spec = c.model) {
    const { provider, model } = splitModel(spec);
    return { client: clientFor(c, provider), model, provider };
}
