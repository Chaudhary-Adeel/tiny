// Syntax check after an edit (SWE-agent's lint-on-edit): a broken file is refused at once, instead of the agent
// finding out through a failing build three calls later. Only parse errors count; types and lint are the
// project's own business. No checker for the file type (or none installed): no opinion.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
export function syntaxError(text, file) {
    const ext = extname(file).toLowerCase();
    if (ext === ".json") {
        try {
            JSON.parse(text);
            return null;
        }
        catch (e) {
            return e.message;
        }
    }
    if ([".ts", ".mts", ".cts"].includes(ext))
        return typescript(text);
    if ([".js", ".mjs", ".cjs"].includes(ext))
        return external(text, ext, process.execPath, ["--check"]);
    if (ext === ".py")
        return external(text, ext, "python3", ["-c", "import ast,sys;ast.parse(open(sys.argv[1],encoding='utf-8').read(),sys.argv[1])"]);
    return null;
}
// In process, no spawn: Node's own TypeScript parser. Unsupported syntax is not a syntax error.
function typescript(text) {
    const warn = process.emitWarning;
    process.emitWarning = () => { }; // "stripTypeScriptTypes is experimental" would land in the TUI
    try {
        stripTypeScriptTypes(text, { mode: "transform" });
        return null;
    }
    catch (e) {
        return e.code === "ERR_INVALID_TYPESCRIPT_SYNTAX" ? e.message.split("\n").slice(0, 6).join("\n") : null;
    }
    finally {
        process.emitWarning = warn;
    }
}
function external(text, ext, cmd, args) {
    const dir = mkdtempSync(join(tmpdir(), "tiny-syntax-"));
    const file = join(dir, `check${ext}`);
    try {
        writeFileSync(file, text);
        const r = spawnSync(cmd, [...args, file], { encoding: "utf8", timeout: 10_000, windowsHide: true });
        if (r.error || r.status === null || r.status === 0)
            return null; // missing checker or timeout: no opinion
        return (r.stderr || r.stdout).replaceAll(file, "line").split("\n").filter((l) => l.trim() && !/^\s+at |^Node\.js v/.test(l)).slice(0, 6).join("\n");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
