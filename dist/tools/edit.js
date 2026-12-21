// Exact string replace. Weak models get sed and heredocs wrong; this one call is hard to misuse.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { claim, record } from "../memory/board.js";
import { outsideReasons, toNative } from "../safety/analyze.js";
import { off } from "../paths.js";
import { denialMessage } from "../safety/permissions.js";
import { syntaxError } from "./syntax.js";
// "a\nb\n" is 2 lines, not 3.
const lineCount = (s) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));
export const edit = {
    def: {
        type: "function",
        function: {
            name: "edit",
            description: "Edit a file by replacing an exact snippet. old_text must match the file exactly once (include nearby lines to make it unique). To create a new file, pass old_text as an empty string. Change only what the task needs.",
            parameters: {
                type: "object",
                properties: {
                    path: { type: "string", description: "File path, relative to the project folder" },
                    old_text: { type: "string", description: "Exact text to replace; empty string creates a new file" },
                    new_text: { type: "string", description: "Replacement text" },
                },
                required: ["path", "old_text", "new_text"],
            },
        },
    },
    async run(args, ctx) {
        const path = String(args.path ?? "").trim();
        const oldText = String(args.old_text ?? "");
        const newText = String(args.new_text ?? "");
        if (!path)
            return "Error: path is empty.";
        const full = resolve(ctx.root, toNative(path)); // Git Bash /c/... paths too
        const req = { tool: "edit", action: `edit ${path}`, reasons: outsideReasons(ctx.root, [full]) };
        const decision = await ctx.gate.check(req);
        if (!decision.allowed)
            return denialMessage(req, decision);
        const shown = (relative(ctx.root, full) || path).replace(/\\/g, "/"); // same spelling on every OS
        // Another agent or session is changing this file right now: do not step on its work.
        const board = ctx.memoryRoot ?? ctx.root;
        const busy = ctx.who && claim(board, shown, ctx.who);
        if (busy)
            return `Blocked: ${busy}. Work on something else or wait; \`tiny who\` shows who is doing what.`;
        if (oldText === "") {
            if (existsSync(full))
                return `Error: ${shown} already exists. To change it, pass the exact old_text to replace.`;
            const broken = off("syntax") ? null : await syntaxError(newText, full);
            if (broken)
                return `Error: ${shown} was not created: its content has a syntax error.\n${broken}\nFix new_text and try again.`;
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, newText);
            ctx.recordChange?.(shown, lineCount(newText), 0);
            if (ctx.who)
                record(board, ctx.who, "edit", `${shown} (new file)`);
            return `Created ${shown} (${lineCount(newText)} lines).`;
        }
        if (!existsSync(full))
            return `Error: ${shown} does not exist. To create it, pass old_text as "".`;
        const text = readFileSync(full, "utf8");
        const count = text.split(oldText).length - 1;
        if (count > 1)
            return `Error: old_text matches ${count} places in ${shown}. Include more surrounding lines so it matches once.`;
        let next;
        let note = "";
        if (count === 1)
            next = text.replace(oldText, () => newText); // a function: no $& patterns in newText
        else {
            const loose = off("fuzzy") ? null : looseMatch(text, oldText, newText);
            if (loose && "places" in loose)
                return `Error: old_text matches ${loose.places} places in ${shown} when whitespace is ignored. Include more surrounding lines so it matches once.`;
            if (!loose)
                return `Error: old_text not found in ${shown}.${closest(text, oldText)} Copy the snippet exactly from the file.`;
            next = loose.text;
            note = " Matched ignoring whitespace; indentation follows the file.";
        }
        const broken = off("syntax") ? null : await syntaxError(next, full);
        if (broken && !(await syntaxError(text, full)))
            return `Error: not applied: this edit would break the syntax of ${shown}.\n${broken}\nFix new_text and try again.`;
        writeFileSync(full, next);
        const [added, removed] = [lineCount(newText), lineCount(oldText)];
        ctx.recordChange?.(shown, added, removed);
        if (ctx.who)
            record(board, ctx.who, "edit", `${shown} +${added} −${removed}`);
        return `Edited ${shown} (+${added} −${removed} lines).${note}`;
    },
};
const indentOf = (l) => /^\s*/.exec(l)[0];
// Weak models copy a snippet with the wrong indentation or trailing spaces. Match whole lines, first ignoring
// trailing whitespace, then all surrounding whitespace; apply only a single match, re-indented to the file.
// CRLF files (Windows) match a snippet sent with plain newlines, and keep their CRLF.
export function looseMatch(text, oldText, newText) {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    const want = oldText.replace(/\r?\n$/, "").split(/\r?\n/);
    if (want.every((l) => !l.trim()))
        return null;
    for (const norm of [(l) => l.trimEnd(), (l) => l.trim()]) {
        const hits = [];
        for (let i = 0; i + want.length <= lines.length; i++)
            if (want.every((w, j) => norm(w) === norm(lines[i + j])))
                hits.push(i);
        if (hits.length > 1)
            return { places: hits.length };
        if (!hits.length)
            continue;
        const i = hits[0];
        const first = want.findIndex((l) => l.trim());
        const [from, to] = [indentOf(want[first]), indentOf(lines[i + first])];
        const repl = (oldText.endsWith("\n") ? newText.replace(/\r?\n$/, "") : newText).split(/\r?\n/) // the window has no final newline
            .map((l) => (from !== to && l.trim() && l.startsWith(from) ? to + l.slice(from.length) : l)).join(eol);
        return { text: [...lines.slice(0, i), repl, ...lines.slice(i + want.length)].join(eol) };
    }
    return null;
}
// On a miss, show where the snippet most likely is, so the model fixes it without reading the file again.
function closest(text, oldText) {
    const target = oldText.split("\n").find((l) => l.trim())?.trim() ?? "";
    if (target.length < 4)
        return "";
    const grams = (s) => new Set(Array.from({ length: Math.max(0, s.length - 1) }, (_, i) => s.slice(i, i + 2)));
    const t = grams(target);
    const lines = text.split("\n");
    let best = -1;
    let score = 0;
    lines.forEach((l, i) => {
        const g = grams(l.trim());
        if (!g.size)
            return;
        let shared = 0;
        for (const x of g)
            if (t.has(x))
                shared++;
        const s = (2 * shared) / (g.size + t.size); // Dice coefficient on character pairs
        if (s > score)
            [score, best] = [s, i];
    });
    if (score < 0.5)
        return " Read the file again (cat -n or sed -n).";
    const span = lines.slice(best, best + Math.min(oldText.split("\n").length, 8));
    return ` Closest lines in the file:\n${span.map((l, j) => `${String(best + j + 1).padStart(5)}  ${l}`).join("\n")}\n`;
}
