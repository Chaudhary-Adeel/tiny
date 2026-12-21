// One conversation: its messages, what the agent has already read, and what it cost.
import { readFileSync, statSync } from "node:fs";
import { extname, resolve } from "node:path";
import { isInside, toNative } from "../safety/analyze.js";
import { systemPrompt } from "./prompt.js";
export function newSession(root, system = systemPrompt(root)) {
    return { root, messages: [{ role: "system", content: system }], seen: new Map(), usage: { input: 0, cached: 0, output: 0 } };
}
// The first task of a session carries the project memory. Not in the system prompt: that must stay
// byte-identical for prompt caching, and some chat templates allow only one system message.
export function addTask(s, task, memory) {
    const first = !s.messages.some((m) => m.role === "user");
    // Later turns still get the board (others may have started work), but not the notes again.
    const text = memory && (first || /other agents/i.test(memory)) ? `${memory}\n\n---\nTask: ${task}` : task;
    s.messages.push({ role: "user", content: withImages(s, text, task) });
}
const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const MAX_IMAGE = 5 << 20;
// Image files that `names` mentions (inside the project, at most 5 MB) go to the model with the text.
export function withImages(s, text, names = text) {
    if (s.noVision)
        return text;
    const files = [...new Set(names.match(/[^\s"'`()<>]+\.(png|jpe?g|gif|webp)\b/gi) ?? [])]
        .map((f) => resolve(s.root, toNative(f)))
        .filter((f) => {
        try {
            const st = statSync(f);
            return isInside(s.root, f) && st.isFile() && st.size <= MAX_IMAGE;
        }
        catch {
            return false;
        }
    });
    if (!files.length)
        return text;
    const data = (f) => `data:${MIME[extname(f).toLowerCase()]};base64,${readFileSync(f).toString("base64")}`;
    return [{ type: "text", text }, ...files.map((f) => ({ type: "image_url", image_url: { url: data(f) } }))];
}
// Replace image parts with a line of text. Returns how many were replaced.
export function dropImages(messages, note) {
    let n = 0;
    for (const m of messages) {
        const c = m.content;
        if (Array.isArray(c))
            m.content = c.map((p) => (p.type === "image_url" ? (n++, { type: "text", text: note }) : p));
    }
    return n;
}
const KEEP_RECENT = 6; // tool results that are never compacted
const fullReasoning = new WeakMap(); // message -> its reasoning before compaction
// The provider refused shortened reasoning: put every original back and stop shortening it. Returns how many.
export function restoreReasoning(s) {
    let n = 0;
    for (const m of s.messages) {
        const full = fullReasoning.get(m);
        if (full !== undefined) {
            m.reasoning_content = full;
            fullReasoning.delete(m);
            n++;
        }
    }
    s.keepReasoning = true;
    return n;
}
const IMAGE_CHARS = 4000; // an image costs roughly 1k tokens
const size = (m) => {
    const c = m.content;
    const body = typeof c === "string" ? c.length : Array.isArray(c) ? c.reduce((n, p) => n + (p.type === "text" ? p.text.length : IMAGE_CHARS), 0) : 0;
    return body + JSON.stringify(m.tool_calls ?? "").length + (m.reasoning_content?.length ?? 0);
};
export const estimate = (s) => s.messages.reduce((n, m) => n + size(m), 0) / 4; // ~4 chars per token
/**
 * Past compactAt tokens (or the limit a server showed by cutting a prompt)? Shrink everything older than the last
 * KEEP_RECENT tool results: old tool output, long arguments of old calls (an edit's snippets), long old replies and
 * reasoning, old images. The words of a task and every message stay in place (call/result pairs intact), so this
 * costs one prompt-cache miss, then the new prefix is stable again. Returns tokens saved (estimate).
 */
export function compact(s, compactAt) {
    if ((s.lastPromptTokens ?? estimate(s)) <= Math.min(compactAt, s.limit ?? Infinity))
        return 0;
    const tools = s.messages.filter((m) => m.role === "tool");
    const old = tools.slice(0, Math.max(0, tools.length - KEEP_RECENT));
    const head = old.length ? s.messages.slice(0, s.messages.indexOf(old.at(-1)) + 1) : [];
    let saved = 0;
    // Replace a long string, keeping its first `keep` chars; returns the new value.
    const shrink = (text, min, keep = 0, what = "chars") => {
        if (text.length < min || text.includes("[compacted"))
            return text;
        const out = `${text.slice(0, keep)}[compacted: ${text.length - keep} ${what}${keep ? " more" : ""}]`;
        saved += text.length - out.length;
        return out;
    };
    for (const m of head) {
        if (m.role === "tool" && typeof m.content === "string") {
            m.content = shrink(m.content, 200, 0, "chars of old output removed. Run or read again if you still need it.");
        }
        else if (m.role === "user") {
            saved += dropImages([m], "[image compacted]") * IMAGE_CHARS; // images only: the words of a task always stay
        }
        else if (m.role === "assistant") {
            if (typeof m.content === "string")
                m.content = shrink(m.content, 2000, 500);
            // Providers that want old reasoning back (DeepSeek) may or may not accept it shortened: the original stays in
            // memory, and restoreReasoning() puts it back if the provider refuses.
            const r = m;
            if (r.reasoning_content && !s.keepReasoning) {
                const before = r.reasoning_content;
                r.reasoning_content = shrink(before, 200);
                if (r.reasoning_content !== before && !fullReasoning.has(r))
                    fullReasoning.set(r, before);
            }
            for (const c of m.tool_calls ?? []) {
                if (c.type !== "function" || c.function.arguments.length < 400)
                    continue;
                try {
                    const args = JSON.parse(c.function.arguments);
                    for (const [k, v] of Object.entries(args))
                        if (typeof v === "string")
                            args[k] = shrink(v, 200);
                    c.function.arguments = JSON.stringify(args); // still valid JSON, the path still readable
                }
                catch { } // unparseable: leave it, the provider already accepted it
            }
        }
    }
    if (saved) {
        s.seen.clear(); // the agent can no longer see that output
        s.lastPromptTokens = undefined; // stale until the next request reports again
    }
    return Math.round(saved / 4);
}
/**
 * Compaction leaves a stub per old step; over days those add up. Drop the oldest messages (never the system prompt
 * or the first task) until the estimate is at most `target` tokens, cutting only where no call is left without its
 * result, and leave a note saying so. Returns how many messages went.
 */
export function trimOldest(s, target) {
    const m = s.messages;
    const from = m.findIndex((x) => x.role === "user") + 1; // keep the system prompt and the first task
    if (from <= 0)
        return 0;
    let tail = 0; // tokens from index i to the end
    let cut = -1;
    for (let i = m.length - 1; i > from; i--) {
        tail += size(m[i]) / 4;
        if (tail > target)
            break;
        if (m[i].role !== "tool")
            cut = i; // a tool message needs the assistant call before it
    }
    if (cut <= from)
        return 0;
    const dropped = cut - from;
    m.splice(from, dropped, { role: "user", content: `[${dropped} older messages were dropped to fit the context window. Files, git history and notes hold the earlier work: check them (git status, git log, tiny notes) instead of assuming.]` });
    s.seen.clear();
    s.lastPromptTokens = undefined;
    return dropped;
}
