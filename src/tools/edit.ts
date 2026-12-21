// Exact string replace. Weak models get sed and heredocs wrong; this one call is hard to misuse.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { claim, record } from "../memory/board.ts";
import { outsideReasons, toNative } from "../safety/analyze.ts";
import { denialMessage } from "../safety/permissions.ts";
import type { Tool } from "./types.ts";

// "a\nb\n" is 2 lines, not 3.
const lineCount = (s: string) => (s === "" ? 0 : s.split("\n").length - (s.endsWith("\n") ? 1 : 0));

export const edit: Tool = {
  def: {
    type: "function",
    function: {
      name: "edit",
      description:
        "Edit a file by replacing an exact snippet. old_text must match the file exactly once (include nearby lines to make it unique). To create a new file, pass old_text as an empty string. Change only what the task needs.",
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
    if (!path) return "Error: path is empty.";

    const full = resolve(ctx.root, toNative(path)); // Git Bash /c/... paths too
    const req = { tool: "edit", action: `edit ${path}`, reasons: outsideReasons(ctx.root, [full]) };
    const decision = await ctx.gate.check(req);
    if (!decision.allowed) return denialMessage(req, decision);
    const shown = (relative(ctx.root, full) || path).replace(/\\/g, "/"); // same spelling on every OS
    // Another agent or session is changing this file right now: do not step on its work.
    const board = ctx.memoryRoot ?? ctx.root;
    const busy = ctx.who && claim(board, shown, ctx.who);
    if (busy) return `Blocked: ${busy}. Work on something else or wait; \`tiny who\` shows who is doing what.`;

    if (oldText === "") {
      if (existsSync(full)) return `Error: ${shown} already exists. To change it, pass the exact old_text to replace.`;
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, newText);
      ctx.recordChange?.(shown, lineCount(newText), 0);
      if (ctx.who) record(board, ctx.who, "edit", `${shown} (new file)`);
      return `Created ${shown} (${lineCount(newText)} lines).`;
    }
    if (!existsSync(full)) return `Error: ${shown} does not exist. To create it, pass old_text as "".`;

    const text = readFileSync(full, "utf8");
    const count = text.split(oldText).length - 1;
    if (count === 0) return `Error: old_text not found in ${shown}. Read the file again (cat -n) and copy the snippet exactly, including whitespace.`;
    if (count > 1) return `Error: old_text matches ${count} places in ${shown}. Include more surrounding lines so it matches once.`;

    writeFileSync(full, text.replace(oldText, () => newText)); // a function: no $& patterns in newText
    const [added, removed] = [lineCount(newText), lineCount(oldText)];
    ctx.recordChange?.(shown, added, removed);
    if (ctx.who) record(board, ctx.who, "edit", `${shown} +${added} −${removed}`);
    return `Edited ${shown} (+${added} −${removed} lines).`;
  },
};
