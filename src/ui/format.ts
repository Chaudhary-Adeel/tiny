// Turn a tool call and its result into one display line: what ran, whether it worked, and a short fact about it.
import { stripComments } from "../safety/analyze.ts";

export type ToolLine = { ok: boolean; name: string; target: string; meta: string; detail?: string };

export function summarizeTool(name: string, rawArgs: string, result: string): ToolLine {
  let args: Record<string, unknown> = {};
  try {
    args = JSON.parse(rawArgs || "{}");
  } catch {}
  // Shown without shell comments: "# check the build\nnpm test" displays as "npm test".
  const target = String((name === "bash" ? stripComments(String(args.command ?? "")) : name === "edit" ? args.path : rawArgs) ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 90);

  if (result.startsWith("Permission denied")) return { ok: false, name, target, meta: "not allowed" };
  if (name === "run_plan") {
    const steps = Array.isArray(args.steps) ? args.steps.length : 0;
    if (/^Started plan (p\d+) in the background/.test(result)) return { ok: true, name: "plan", target: `${steps} step${steps === 1 ? "" : "s"}`, meta: `${/p\d+/.exec(result)![0]} · running in the background` };
    const head = /^(\d+)\/(\d+) steps done/.exec(result);
    return { ok: !!head && head[1] === head[2], name: "plan", target: `${steps} step${steps === 1 ? "" : "s"}`, meta: head ? `${head[1]}/${head[2]} done` : firstLine(result) };
  }
  const failed = /^(Error|Blocked)/.test(result);
  if (name === "edit") {
    return failed
      ? { ok: false, name, target, meta: "", detail: firstLine(result) }
      : { ok: true, name, target, meta: /\(([^)]*)\)/.exec(result)?.[1]?.replace(" lines", "") ?? "" };
  }

  const exit = /\[exit (\d+)\]\s*$/.exec(result)?.[1];
  const body = result.replace(/\n?\[(exit \d+|killed[^\]]*|failed to start)\]\s*$/, "");
  const lines = body ? body.split("\n").length : 0;
  if (failed || (exit && exit !== "0") || /\[killed/.test(result)) {
    const tail = body.trim().split("\n").filter(Boolean).slice(-3).join("\n");
    return { ok: false, name, target, meta: exit ? `exit ${exit}` : "", detail: tail.slice(0, 400) };
  }
  if (/Same output as your last run/.test(result)) return { ok: true, name, target, meta: "same output as before" };
  return { ok: true, name, target, meta: lines ? `${lines} line${lines === 1 ? "" : "s"}` : "" };
}

const firstLine = (s: string) => s.split("\n")[0].slice(0, 200);
