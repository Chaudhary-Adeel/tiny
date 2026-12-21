// Markdown to Ink elements, covering what models actually write: headings, bold/italic/code, fenced code,
// lists, quotes, links, rules and pipe tables. No dependency; unclosed markers (mid-stream) render as plain text.
import { Box, Text } from "ink";
import { createElement as h } from "react";
const ACCENT = "cyan";
const CODE = "yellow";
const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*|__[^_\n]+__)|(\*[^*\s][^*\n]*\*|(?<![\w])_[^_\s][^_\n]*_(?![\w]))|(\[[^\]\n]+\]\([^)\s]+\))/g;
// Text without markdown markers: used to measure table cells.
export const plain = (s) => s.replace(INLINE, (m) => (m.startsWith("[") ? m.slice(1, m.indexOf("]")) : m.startsWith("**") || m.startsWith("__") ? m.slice(2, -2) : m.slice(1, -1)));
export function inline(s, key = "i") {
    const out = [];
    let last = 0;
    let n = 0;
    for (const m of s.matchAll(INLINE)) {
        if (m.index > last)
            out.push(s.slice(last, m.index));
        const t = m[0];
        const k = `${key}-${n++}`;
        if (m[1])
            out.push(h(Text, { key: k, color: CODE }, t.slice(1, -1)));
        else if (m[2])
            out.push(h(Text, { key: k, bold: true }, inline(t.slice(2, -2), k)));
        else if (m[3])
            out.push(h(Text, { key: k, italic: true }, inline(t.slice(1, -1), k)));
        else {
            const label = t.slice(1, t.indexOf("]"));
            const url = t.slice(t.indexOf("(") + 1, -1);
            out.push(h(Text, { key: k }, h(Text, { underline: true, color: ACCENT }, label), h(Text, { dimColor: true }, ` (${url})`)));
        }
        last = m.index + t.length;
    }
    if (last < s.length)
        out.push(s.slice(last));
    return out;
}
function table(rows, key) {
    const cells = rows
        .filter((r) => !/^\s*\|?\s*:?-{2,}/.test(r)) // drop the |---|---| separator
        .map((r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
    const cols = Math.max(...cells.map((r) => r.length));
    const width = Array.from({ length: cols }, (_, i) => Math.max(...cells.map((r) => plain(r[i] ?? "").length)));
    return h(Box, { key, flexDirection: "column" }, ...cells.map((r, ri) => h(Text, { key: `${key}-${ri}`, bold: ri === 0 }, ...Array.from({ length: cols }, (_, i) => {
        const c = r[i] ?? "";
        return h(Text, { key: i }, inline(c, `${key}-${ri}-${i}`), " ".repeat(width[i] - plain(c).length), i < cols - 1 ? h(Text, { dimColor: true }, "  │ ") : "");
    }))));
}
export function markdown(src) {
    const lines = src.replace(/\r/g, "").split("\n");
    const blocks = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const key = `b${i}`;
        if (/^\s*```/.test(line)) {
            const lang = line.trim().slice(3).trim();
            const code = [];
            while (++i < lines.length && !/^\s*```\s*$/.test(lines[i]))
                code.push(lines[i]);
            blocks.push(h(Box, { key, flexDirection: "column", borderStyle: "single", borderTop: false, borderRight: false, borderBottom: false, borderColor: "gray", paddingLeft: 1, marginY: 0 }, lang ? h(Text, { dimColor: true }, lang) : null, ...code.map((c, j) => h(Text, { key: j, color: CODE }, c || " "))));
            continue;
        }
        if (/^\s*\|.*\|\s*$/.test(line)) {
            const rows = [line];
            while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1]))
                rows.push(lines[++i]);
            blocks.push(table(rows, key));
            continue;
        }
        const heading = /^(#{1,6})\s+(.*)$/.exec(line);
        if (heading) {
            blocks.push(h(Text, { key, bold: true, color: heading[1].length <= 2 ? ACCENT : undefined }, inline(heading[2], key)));
            continue;
        }
        const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
        if (item) {
            const bullet = /\d/.test(item[2]) ? item[2] : "•";
            const task = /^\[( |x)\]\s+/i.exec(item[3]);
            blocks.push(h(Box, { key, paddingLeft: Math.floor(item[1].length / 2) * 2 }, h(Text, { color: ACCENT }, `${task ? (task[1] === " " ? "☐" : "☑") : bullet} `), h(Text, null, inline(task ? item[3].slice(task[0].length) : item[3], key))));
            continue;
        }
        if (/^\s*>/.test(line)) {
            blocks.push(h(Text, { key, dimColor: true, italic: true }, "│ ", inline(line.replace(/^\s*>\s?/, ""), key)));
            continue;
        }
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
            blocks.push(h(Text, { key, dimColor: true }, "─".repeat(40)));
            continue;
        }
        blocks.push(h(Text, { key }, line ? inline(line, key) : " "));
    }
    return h(Box, { flexDirection: "column" }, ...blocks);
}
