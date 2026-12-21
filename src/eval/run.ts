// The eval suite: fixed tasks with a machine check, run against the current model, compared with the last run.
// evals/<name>/task.json  { "prompt": "...", "check": "<shell command, exit 0 = pass>" }
// evals/<name>/files/     the starting project. The agent's final reply is saved as ANSWER.txt before the check.
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, resolveModel } from "../config.ts";
import { runTurn, sessionFor } from "../core/run.ts";
import { HOME } from "../paths.ts";
import { createGate } from "../safety/permissions.ts";
import { SHELL } from "../tools/shell.ts";

export const EVALS_DIR = fileURLToPath(new URL("../../evals", import.meta.url));

export type EvalResult = { name: string; pass: boolean; steps: number; tokens: number; seconds: number; stop: string; note: string };
// prompts: several sessions in a row, each fresh (a restart): only the project memory carries over.
type Task = { prompt?: string; prompts?: string[]; check: string };

export function listTasks(filter = ""): { name: string; dir: string; task: Task }[] {
  return readdirSync(EVALS_DIR)
    .filter((n) => existsSync(join(EVALS_DIR, n, "task.json")) && n.includes(filter))
    .map((name) => ({ name, dir: join(EVALS_DIR, name), task: JSON.parse(readFileSync(join(EVALS_DIR, name, "task.json"), "utf8")) as Task }));
}

// A fresh git repo with the task's files: worktrees (vote) need git, and the agent cannot touch the originals.
export function prepare(dir: string): string {
  const work = mkdtempSync(join(tmpdir(), "tiny-eval-"));
  cpSync(join(dir, "files"), work, { recursive: true });
  const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=tiny-harness", "-c", "user.email=tiny-by-adeel@local", ...a], { cwd: work });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  return work;
}

export function runCheck(work: string, check: string): { pass: boolean; output: string } {
  const r = spawnSync(SHELL.file, SHELL.args(check), { cwd: work, encoding: "utf8", timeout: 120_000 });
  return { pass: r.status === 0, output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-3).join(" | ") };
}

export async function runEvals(opts: { filter?: string; solo?: boolean; onResult?: (r: EvalResult) => void }): Promise<string> {
  const base = loadConfig();
  const cfg = { ...base, orchestrate: base.orchestrate && !opts.solo, permissionMode: "deny" as const };
  const model = resolveModel(cfg);
  const mode = cfg.orchestrate ? "agents" : "solo";
  const results: EvalResult[] = [];

  for (const { name, dir, task } of listTasks(opts.filter)) {
    const work = prepare(dir);
    let tokens = 0;
    const gate = createGate({ mode: () => "deny", ask: async () => "deny" }); // nobody to ask: stay inside
    const started = Date.now();
    let steps = 0;
    let answer = "";
    let stop = "";
    try {
      for (const prompt of task.prompts ?? [task.prompt ?? ""]) {
        const session = sessionFor(work, cfg);
        await runTurn({
          ...model, cfg, session, task: prompt, gate,
          onEvent: (e) => {
            if (e.type === "tool_end") steps++;
            if (e.type === "done") {
              answer = e.text;
              stop = e.stoppedBy;
            }
          },
        });
        tokens += session.usage.input + session.usage.output;
      }
    } catch (e) {
      stop = `crash: ${e instanceof Error ? e.message : String(e)}`;
    }
    writeFileSync(join(work, "ANSWER.txt"), answer);
    const check = runCheck(work, task.check);
    const r: EvalResult = {
      name, pass: check.pass, steps, stop,
      tokens,
      seconds: Math.round((Date.now() - started) / 1000),
      note: check.pass ? "" : check.output.slice(0, 120) || answer.split("\n").at(-1)?.slice(0, 120) || "",
    };
    results.push(r);
    opts.onResult?.(r);
  }

  // History per model and mode, so each harness change can be compared with the last run.
  mkdirSync(join(HOME, "evals"), { recursive: true });
  const history = join(HOME, "evals", "history.jsonl");
  const previous = existsSync(history)
    ? readFileSync(history, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((h) => h.model === cfg.model && h.mode === mode && h.filter === (opts.filter ?? "")).at(-1)
    : undefined;
  appendFileSync(history, JSON.stringify({ date: new Date().toISOString(), model: cfg.model, mode, filter: opts.filter ?? "", results }) + "\n");
  return summary(results, cfg.model, mode, previous?.results);
}

function summary(results: EvalResult[], model: string, mode: string, prev?: EvalResult[]): string {
  const passed = results.filter((r) => r.pass).length;
  const tokens = results.reduce((n, r) => n + r.tokens, 0);
  const rows = results.map((r) => {
    const before = prev?.find((p) => p.name === r.name);
    const change = before ? (before.pass === r.pass ? "" : r.pass ? "  (was ✗)" : "  (was ✓)") : "";
    return `${r.pass ? "✓" : "✗"} ${r.name.padEnd(14)} ${String(r.steps).padStart(3)} steps ${String(r.tokens).padStart(7)} tok ${String(r.seconds).padStart(4)}s${change}${r.pass ? "" : `  ${r.note}`}`;
  });
  const prevPassed = prev?.filter((r) => r.pass).length;
  const prevTokens = prev?.reduce((n, r) => n + r.tokens, 0);
  const delta = prev ? `   last run: ${prevPassed}/${prev.length}, ${prevTokens} tokens` : "";
  // Tokens per pass is the number to beat: cheaper runs that fail more are not cheaper.
  const perPass = (ok: number, tok: number) => (ok ? ` · ${Math.round(tok / ok)} tokens/pass` : "");
  const prevPer = prev && prevPassed ? `, ${Math.round(prevTokens! / prevPassed)} tokens/pass` : "";
  return [`${model} · ${mode}`, ...rows, `${passed}/${results.length} passed · ${tokens} tokens${perPass(passed, tokens)}${delta}${prevPer}`].join("\n");
}
