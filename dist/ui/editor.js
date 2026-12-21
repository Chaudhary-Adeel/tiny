// The input box: multi-line text with a cursor. ink-text-input is single-line and drops pasted newlines.
// Enter sends. A new line: Alt+Enter, Ctrl+J, Shift+Enter (terminals that report it) or "\" then Enter.
// Pasted text arrives whole (bracketed paste), newlines kept. Ctrl+V / Alt+V pastes an image from the clipboard.
import { execFile } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Text, useInput, usePaste } from "ink";
import { createElement as h, useEffect, useRef, useState } from "react";
const PASTE_MIN = 1000; // longer pastes show as a placeholder, like Claude Code; the full text is sent on Enter
const pastes = new Map(); // placeholder -> text; module level so it survives the input remounting
let pasteCount = 0;
const TOKEN = /\[Pasted text #\d+ \+\d+ lines\]/g;
const expandPastes = (v) => v.replace(TOKEN, (t) => pastes.get(t) ?? t);
const SHOWN_LINES = 8; // a long paste scrolls inside the box instead of filling the screen
const lineStart = (v, at) => v.slice(0, at).lastIndexOf("\n") + 1;
export const normalizeNewlines = (s) => s.replace(/\r\n?/g, "\n");
// Pure editing step so it can be tested: returns the next text and cursor.
export function insertAt(value, cursor, text) {
    const t = normalizeNewlines(text);
    return { value: value.slice(0, cursor) + t + value.slice(cursor), cursor: cursor + t.length };
}
// Move the cursor one line up or down, keeping its column. Returns null at the first/last line.
export function moveLine(value, cursor, dir) {
    const start = lineStart(value, cursor);
    const col = cursor - start;
    if (dir < 0) {
        if (start === 0)
            return null;
        const prevStart = lineStart(value, start - 1);
        return prevStart + Math.min(col, start - 1 - prevStart);
    }
    const end = value.indexOf("\n", cursor);
    if (end === -1)
        return null;
    const nextEnd = value.indexOf("\n", end + 1);
    const nextLen = (nextEnd === -1 ? value.length : nextEnd) - (end + 1);
    return end + 1 + Math.min(col, nextLen);
}
// Save the clipboard image as a PNG inside the project (the harness only sends images from there) and
// return its path relative to root, or an error text. The folder carries its own .gitignore.
// shortcut: macOS needs `pngpaste`, Linux needs wl-paste or xclip; install one, or drop the file path into the task.
export function clipboardImage(root) {
    const dir = join(root, ".tiny-paste");
    const file = join(dir, `paste-${Date.now()}.png`);
    try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, ".gitignore"), "*\n");
    }
    catch (e) {
        return Promise.resolve({ error: `Cannot write ${dir}: ${e instanceof Error ? e.message : String(e)}` });
    }
    const attempts = process.platform === "win32"
        ? [["powershell.exe", ["-NoProfile", "-STA", "-Command", "Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $i=[Windows.Forms.Clipboard]::GetImage(); if(-not $i){exit 3}; $i.Save($env:TINY_PASTE_FILE,[Drawing.Imaging.ImageFormat]::Png)"]]]
        : process.platform === "darwin"
            ? [["pngpaste", [file]]]
            : [["sh", ["-c", 'wl-paste --type image/png > "$TINY_PASTE_FILE"']], ["sh", ["-c", 'xclip -selection clipboard -t image/png -o > "$TINY_PASTE_FILE"']]];
    const env = { ...process.env, TINY_PASTE_FILE: file };
    const tryNext = (i) => new Promise((done) => {
        if (i >= attempts.length)
            return done({ error: `No image on the clipboard${process.platform === "win32" ? "" : " (or no tool to read it: pngpaste on macOS, wl-paste or xclip on Linux)"}.` });
        execFile(attempts[i][0], attempts[i][1], { env, timeout: 15_000, windowsHide: true }, (err) => {
            let size = 0;
            try {
                size = statSync(file).size;
            }
            catch { }
            if (!err && size > 0)
                return done({ path: relative(root, file).replaceAll("\\", "/") });
            tryNext(i + 1).then(done);
        });
    });
    return tryNext(0);
}
export function Editor({ value, onChange, onSubmit, placeholder = "", mask, root, onNotice }) {
    const [cursor, setCursor] = useState(value.length);
    const cur = Math.min(cursor, value.length);
    // The latest value, for events that arrive faster than React re-renders (a paste right after typing).
    const live = useRef({ value, cur });
    live.current = { value, cur };
    const mounted = useRef(true); // a clipboard read can outlive this input (submitted, remounted)
    useEffect(() => () => void (mounted.current = false), []);
    const edit = (next, at) => {
        live.current = { value: next, cur: at };
        setCursor(at);
        if (next !== value)
            onChange(next);
    };
    const insert = (text) => {
        const r = insertAt(live.current.value, live.current.cur, text);
        edit(r.value, r.cursor);
    };
    const paste = (raw) => {
        const text = normalizeNewlines(raw);
        if (text.length <= PASTE_MIN)
            return insert(text);
        const token = `[Pasted text #${++pasteCount} +${text.split("\n").length} lines]`;
        pastes.set(token, text);
        insert(token);
    };
    usePaste((text) => {
        if (text)
            paste(text);
        else
            void pasteImage(); // an image-only clipboard may arrive as an empty paste
    });
    async function pasteImage() {
        const r = await clipboardImage(root);
        if (!mounted.current)
            return;
        if ("error" in r)
            return onNotice?.(r.error);
        insert(`${r.path} `);
    }
    useInput((input, key) => {
        const { value: v, cur: c } = live.current;
        if (key.ctrl && input === "c")
            return;
        if ((key.ctrl && input === "v") || (key.meta && input === "v"))
            return void pasteImage();
        if (key.return) {
            if (key.meta || key.shift)
                return insert("\n");
            if (v[c - 1] === "\\")
                return edit(v.slice(0, c - 1) + "\n" + v.slice(c), c); // "\" then Enter
            const full = expandPastes(v);
            if ([...pastes.keys()].some((t) => !v.includes(t)))
                onNotice?.("A pasted block was edited out of your message: its text was not sent.");
            pastes.clear();
            return onSubmit(full);
        }
        if (input === "\n")
            return insert("\n"); // Ctrl+J
        if (key.meta && (/^[0-9]$/.test(input) || key.leftArrow || key.rightArrow))
            return; // Alt+1..9, Alt+←/→: the app switches tasks
        if (key.upArrow || key.downArrow) {
            const to = moveLine(v, c, key.upArrow ? -1 : 1);
            if (to !== null)
                edit(v, to);
            return; // at the first/last line the app uses ↑↓ for history
        }
        if (key.tab || key.escape || key.pageUp || key.pageDown || (key.ctrl && input !== "a" && input !== "e" && input !== "u"))
            return;
        if (key.leftArrow)
            return edit(v, Math.max(0, c - 1));
        if (key.rightArrow)
            return edit(v, Math.min(v.length, c + 1));
        if (key.home || (key.ctrl && input === "a"))
            return edit(v, lineStart(v, c));
        if (key.end || (key.ctrl && input === "e")) {
            const e = v.indexOf("\n", c);
            return edit(v, e === -1 ? v.length : e);
        }
        if (key.ctrl && input === "u") {
            const s = lineStart(v, c);
            return edit(v.slice(0, s) + v.slice(c), s);
        }
        // A paste placeholder goes as one piece: it only works whole.
        const token = key.backspace ? [...v.slice(0, c).matchAll(TOKEN)].find((m) => m.index + m[0].length === c)?.[0] : key.delete ? v.slice(c).match(/^\[Pasted text #\d+ \+\d+ lines\]/)?.[0] : undefined;
        if (token)
            pastes.delete(token); // removed on purpose: no warning at submit
        if (token)
            return key.backspace ? edit(v.slice(0, c - token.length) + v.slice(c), c - token.length) : edit(v.slice(0, c) + v.slice(c + token.length), c);
        if (key.backspace)
            return c > 0 ? edit(v.slice(0, c - 1) + v.slice(c), c - 1) : undefined;
        if (key.delete)
            return c < v.length ? edit(v.slice(0, c) + v.slice(c + 1), c) : undefined;
        if (input)
            paste(input); // also a paste in terminals without bracketed paste: whole text, newlines kept
    });
    if (!value) {
        return h(Text, null, h(Text, { inverse: true }, placeholder[0] ?? " "), h(Text, { dimColor: true }, placeholder.slice(1)));
    }
    const shown = mask ? mask.repeat(value.length) : value;
    const lines = shown.split("\n");
    const before = shown.slice(0, cur).split("\n").length - 1; // cursor's line
    const first = Math.max(0, Math.min(before - SHOWN_LINES + 1, lines.length - SHOWN_LINES));
    const window = lines.slice(first, first + SHOWN_LINES);
    const startOfLine = lineStart(shown, cur);
    const col = cur - startOfLine;
    const rendered = window.map((line, i) => {
        if (first + i !== before)
            return line;
        return [line.slice(0, col), line[col] ?? " ", line.slice(col + 1)];
    });
    const hidden = lines.length - window.length;
    return h(Text, null, ...rendered.flatMap((l, i) => {
        const nl = i < rendered.length - 1 ? "\n" : "";
        return typeof l === "string" ? [l + nl] : [l[0], h(Text, { key: i, inverse: true }, l[1]), l[2] + nl];
    }), hidden > 0 ? h(Text, { dimColor: true }, `\n(${lines.length} lines, ${hidden} not shown)`) : null);
}
