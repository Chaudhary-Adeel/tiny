// Shared project memory, outside the project folder: ~/.tiny-harness/projects/<name-hash>/
//   STATUS.md      written by the harness (plan progress); agents only read it
//   notes/*.md     one fact per file; agents add them with `tiny note`, the harness adds step handoffs
//   notes/INDEX.md one line per note, rebuilt by the harness (no write conflicts between parallel agents)
// Agents see STATUS + INDEX (small); they read a full note with `tiny notes <name>` only when needed.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { off, projectDir } from "../paths.js";
const MAX_CONTEXT = 3000; // chars of STATUS + INDEX given to an agent
const notesDir = (root) => {
    const d = join(projectDir(root), "notes");
    mkdirSync(d, { recursive: true });
    return d;
};
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "note";
export function addNote(root, rawTitle, body) {
    const title = rawTitle.replace(/\s+/g, " ").trim(); // one line: the file's line 2 is the date
    const name = slug(title);
    const date = new Date().toLocaleDateString("en-CA"); // local yyyy-mm-dd
    writeFileSync(join(notesDir(root), `${name}.md`), `# ${title}\n${date}\n\n${body.trim()}\n`);
    rebuildIndex(root);
    return name;
}
function rebuildIndex(root) {
    const dir = notesDir(root);
    const lines = readdirSync(dir)
        .filter((f) => f.endsWith(".md") && f !== "INDEX.md")
        .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
        .sort((a, b) => b.t - a.t) // newest first: when the index is cut to fit the context, the old notes go
        .map(({ f }) => {
        const [title = f, date = "", , ...body] = readFileSync(join(dir, f), "utf8").split("\n");
        const first = body.find((l) => l.trim())?.trim().slice(0, 100) ?? "";
        return `- ${f.slice(0, -3)} (${date}): ${title.replace(/^# /, "")}${first ? ` — ${first}` : ""}`;
    });
    writeFileSync(join(dir, "INDEX.md"), lines.join("\n") + "\n");
}
export function readNote(root, name) {
    const file = join(notesDir(root), `${slug(name)}.md`);
    return existsSync(file) ? readFileSync(file, "utf8") : `No note "${name}". Run tiny notes to list them.`;
}
export function noteIndex(root) {
    const file = join(notesDir(root), "INDEX.md");
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}
export function writeStatus(root, text) {
    writeFileSync(join(projectDir(root), "STATUS.md"), text.trim() + "\n");
}
// What an agent is told about the project's memory, kept small.
export function memoryContext(root) {
    const status = existsSync(join(projectDir(root), "STATUS.md")) ? readFileSync(join(projectDir(root), "STATUS.md"), "utf8").trim() : "";
    const index = noteIndex(root);
    if (!status && !index)
        return "";
    const text = [status && `Last plan status:\n${status}`, index && `Project notes (read one with: tiny notes <name>):\n${index}`].filter(Boolean).join("\n\n");
    return text.length > MAX_CONTEXT ? text.slice(0, MAX_CONTEXT) + "\n…" : text;
}
const MAX_RULES = 4000; // chars of AGENTS.md: project rules matter, but a huge file must not eat a small context
// The project's own instructions for agents (AGENTS.md, the cross-tool convention; CLAUDE.md as a fallback): the nearest
// file from the project folder up to its git root. Goes into the first task message, not the system prompt, so the
// cached prefix stays the same for every project.
export function projectRules(root) {
    if (off("rules"))
        return "";
    for (let dir = root;; dir = dirname(dir)) {
        for (const name of ["AGENTS.md", "CLAUDE.md"]) {
            const file = join(dir, name);
            if (!existsSync(file))
                continue;
            const text = readFileSync(file, "utf8").trim();
            if (!text)
                continue;
            return `Project instructions (${dir === root ? name : file}):\n${text.length > MAX_RULES ? text.slice(0, MAX_RULES) + "\n…" : text}`;
        }
        if (existsSync(join(dir, ".git")) || dirname(dir) === dir)
            return "";
    }
}
