// The orchestrator's one extra tool: run_plan. The main agent explores, then hands a plan of steps to
// fresh subagents. The harness, not the model, runs the plan: dependency order, parallelism, checks,
// retries, review, voting, status and handoff notes. A weak model only has to write the plan.
//   solo  one worker, then the step's check; on failure one retry with the failure as feedback
//   pair  coder, then a reviewer that sees the diff and the check result; up to 3 rounds until APPROVE + check
//   vote  3 workers in separate git worktrees at once; the passing attempt with the smallest diff is applied
import { execFile } from "node:child_process";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type OpenAI from "openai";
import { boardSummary, release, type Who } from "../memory/board.ts";
import { analyzeCommand, stripComments } from "../safety/analyze.ts";
import type { Gate } from "../safety/permissions.ts";
import { addNote, memoryContext, projectRules, writeStatus } from "../memory/notes.ts";
import { projectDir, projectDirPath } from "../paths.ts";
import { bash } from "../tools/bash.ts";
import { WORKER_TOOLS, type Tool, type ToolCtx } from "../tools/index.ts";
import { runAgent, type AgentEvent, type Change } from "./agent.ts";
import { systemPrompt } from "./prompt.ts";
import { newSession, withImages, type Session } from "./session.ts";

export type Strategy = "solo" | "pair" | "vote";
export type Step = { id: string; goal: string; strategy: Strategy; deps: string[]; check?: string; key?: string }; // key: id unique across plans
export type AgentStatus = "waiting" | "running" | "done" | "failed" | "skipped";

export type OrchestratorDeps = {
  client: OpenAI;
  model: string;
  main: Session; // subagent token usage is added here, so the footer shows the whole bill
  maxIterations: number;
  compactAt: number;
  emit: (e: AgentEvent) => void;
  inbox?: (id: string) => string[]; // messages the user typed to a step while it runs
  background?: Background; // set: run_plan returns at once and the plan reports when it is done
  team?: string; // the app task that owns this plan: its subagents are its team on the board
  maxAgents?: number; // subagents at once in this process (all plans, all tasks); 0 or unset: no limit
};

// Optional agent slots for the whole process (agents max <n>). Off by default: every agent starts at once. Worth
// turning on for a server that runs only a few requests at a time (Ollama: 1-4), where agents beyond that would
// only wait on the server anyway; then the rest wait for a slot, in order, and say so.
const slots = { busy: 0, queue: [] as Array<() => void> };
async function takeSlot(limit: number, signal: AbortSignal | undefined, waiting: (ahead: number) => void): Promise<boolean> {
  if (slots.busy < limit && !slots.queue.length) return (slots.busy++, true);
  waiting(slots.queue.length + 1);
  return new Promise((done) => {
    const go = () => {
      signal?.removeEventListener("abort", stop);
      slots.busy++;
      done(true);
    };
    const stop = () => {
      slots.queue = slots.queue.filter((f) => f !== go);
      done(false);
    };
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    slots.queue.push(go);
  });
}
function giveSlot(limit: number): void {
  slots.busy--;
  while (slots.busy < limit && slots.queue.length) slots.queue.shift()!();
}
export const agentSlots = () => ({ busy: slots.busy, waiting: slots.queue.length });

// Plans that run while the main agent stays free (the app). Without it (tiny run, evals) run_plan waits.
export type Background = { next: () => string; signal: AbortSignal; start: (id: string, steps: Step[], result: Promise<string>) => void };

const SOLO_ATTEMPTS = 2;
const PAIR_ROUNDS = 3;
const VOTERS = 3;

// The main agent: the worker's prompt and tools, plus run_plan. Static, like the worker prompt, for prompt caching.
export function orchestratorPrompt(root: string): string {
  return `${systemPrompt(root)}

Delegating (you are also the orchestrator of a team of subagents):
Do the work yourself when it is small or one sequence of steps (a fix, a version bump, a release, a feature in a few
files): a subagent would only read the project again. Use run_plan only when the work splits into independent parts
that can run at the same time, or is large enough that fresh agents with small contexts do it better. Then call it ONCE
with every step you can plan now:
- Each step runs in a fresh agent that sees only its goal: write goals self-contained (files, names, expected behaviour).
  One coherent change is one step, even across many files (a rename, the same edit in every module).
- strategy "solo": clear changes. "pair": non-trivial code that benefits from a reviewer. "vote": hard fixes with a
  reliable check; three agents try in separate copies and the best passing one wins. Never vote on a step that pushes,
  publishes or deploys.
- check: a shell command that exits 0 only when the step is done (a test, the build script, a grep). It runs after the
  step ends, so it must hold for the finished state: after a push the branch is up to date with its remote, not ahead.
  Never node -e, python -c or bash -c in a check: they need the user's permission and would not run.
- deps: ids of steps that must finish first. Steps without dependencies run in parallel, in the same folder: give each
  a check that covers only its own part, and run the whole test suite in a last step that depends on them.
If run_plan says the plan started in the background, tell the user in one line what is running and stop: do not wait,
sleep or poll. Its results arrive later as "[Plan p1 finished]": then report them, or plan what is left.`;
}

export function createRunPlan(deps: OrchestratorDeps): Tool {
  return {
    def: {
      type: "function",
      function: {
        name: "run_plan",
        description: "Hand the work to subagents as a plan of steps. Returns each step's outcome.",
        parameters: {
          type: "object",
          properties: {
            steps: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Short id, e.g. s1" },
                  goal: { type: "string", description: "Self-contained instructions for a fresh agent" },
                  strategy: { type: "string", enum: ["solo", "pair", "vote"] },
                  deps: { type: "array", items: { type: "string" } },
                  check: { type: "string", description: "Shell command that exits 0 when the step is done" },
                },
                required: ["id", "goal", "strategy"],
              },
            },
          },
          required: ["steps"],
        },
      },
    },
    run: async (args, ctx) => {
      const steps = parseSteps(args.steps);
      if (typeof steps === "string") return steps;
      if (ctx.who) release(ctx.memoryRoot ?? ctx.root, ctx.who); // files the main agent edited are free for its subagents
      const bg = deps.background;
      if (!bg) return runPlan(steps, ctx, deps, "");
      // In the background: own stop signal (Esc), and no change ledger of a main turn that has already ended.
      const id = bg.next();
      bg.start(id, steps, runPlan(steps, { ...ctx, signal: bg.signal, recordChange: undefined }, deps, id));
      return `Started plan ${id} in the background: ${steps.map((s) => s.id).join(", ")}. Its results arrive as a message when it finishes. Tell the user what is running; do not wait or poll.`;
    },
  };
}

export function parseSteps(raw: unknown): Step[] | string {
  if (!Array.isArray(raw) || !raw.length) return "Error: steps must be a non-empty array.";
  const steps: Step[] = [];
  for (const [i, s] of raw.entries()) {
    const o = (s ?? {}) as Record<string, unknown>;
    const id = String(o.id ?? `s${i + 1}`).trim();
    const strategy = (["solo", "pair", "vote"].includes(String(o.strategy)) ? o.strategy : "solo") as Strategy;
    if (!String(o.goal ?? "").trim()) return `Error: step ${id} has no goal.`;
    if (steps.some((x) => x.id === id)) return `Error: duplicate step id ${id}.`;
    steps.push({ id, goal: String(o.goal).trim(), strategy, deps: Array.isArray(o.deps) ? o.deps.map(String) : [], check: o.check ? String(o.check).trim() : undefined });
  }
  const unknown = steps.flatMap((s) => s.deps.filter((d) => !steps.some((x) => x.id === d)).map((d) => `${s.id} -> ${d}`));
  return unknown.length ? `Error: unknown dependencies: ${unknown.join(", ")}.` : steps;
}

type Outcome = { status: AgentStatus; summary: string; changes: Change[] };

async function runPlan(steps: Step[], ctx: ToolCtx, deps: OrchestratorDeps, planId: string): Promise<string> {
  const key = (s: Step) => [deps.team, planId, s.id].filter(Boolean).join("/"); // unique across plans and tasks running at once
  const out = new Map<string, Outcome>(steps.map((s) => [s.id, { status: "waiting", summary: "", changes: [] }]));
  const tree = (s: Step, status: AgentStatus, activity?: string) => {
    out.get(s.id)!.status = status;
    deps.emit({ type: "agent", id: key(s), name: s.id, label: `${s.strategy} · ${s.goal}`, status, activity, strategy: s.strategy, goal: s.goal, deps: s.deps });
    writeStatus(ctx.root, steps.map((x) => `${icon(out.get(x.id)!.status)} ${x.id} [${x.strategy}] ${x.goal.slice(0, 80)}`).join("\n"));
  };
  steps.forEach((s) => tree(s, "waiting"));

  // Waves: everything whose dependencies are done runs together.
  // shortcut: parallel steps share the working tree; the orchestrator is told to make them independent. Worktrees per step if that bites.
  for (;;) {
    if (ctx.signal?.aborted) break;
    const waiting = steps.filter((s) => out.get(s.id)!.status === "waiting");
    if (!waiting.length) break;
    for (const s of waiting) if (s.deps.some((d) => ["failed", "skipped"].includes(out.get(d)!.status))) tree(s, "skipped", "a dependency failed");
    const ready = waiting.filter((s) => out.get(s.id)!.status === "waiting" && s.deps.every((d) => out.get(d)!.status === "done"));
    if (!ready.length) {
      waiting.filter((s) => out.get(s.id)!.status === "waiting").forEach((s) => tree(s, "skipped", "dependency cycle"));
      break;
    }
    await Promise.all(ready.map(async (s) => {
      tree(s, "running");
      const r = await runStep({ ...s, key: key(s) }, ctx, deps, (activity) => tree(s, "running", activity));
      Object.assign(out.get(s.id)!, r);
      for (const c of r.changes) ctx.recordChange?.(c.path, c.added, c.removed, true);
      if (r.status === "done") addNote(ctx.root, `${key(s)}: ${s.goal.slice(0, 60)}`, r.summary);
      tree(s, r.status, r.status === "done" ? "done" : r.summary.split("\n")[0].slice(0, 100));
    }));
  }

  const done = steps.filter((s) => out.get(s.id)!.status === "done").length;
  return [`${done}/${steps.length} steps done.`, ...steps.map((s) => {
    const o = out.get(s.id)!;
    const files = o.changes.map((c) => c.path).join(", ");
    return `${icon(o.status)} ${s.id} [${s.strategy}] ${o.status}${files ? ` · files: ${files}` : ""}\n  ${o.summary.replace(/\n/g, "\n  ").slice(0, 600)}`;
  })].join("\n");
}

const icon = (s: AgentStatus) => ({ waiting: "·", running: "…", done: "✓", failed: "✗", skipped: "-" })[s];

function runStep(s: Step, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void): Promise<Outcome> {
  if (s.strategy === "pair") return pair(s, ctx, deps, activity);
  if (s.strategy === "vote") return voteOrSolo(s, ctx, deps, activity);
  return solo(s, ctx, deps, activity);
}

type WorkerOpts = { id: string; role: string; root?: string; tools?: Tool[]; who?: Who; memoryRoot?: string; gate?: Gate };

// One fresh agent. It sees its goal, the check, earlier feedback and the project memory, nothing else.
// Its events are forwarded (as "subagent") so the app can show its transcript when you switch to it.
async function worker(task: string, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void, w: WorkerOpts) {
  const limit = deps.maxAgents ?? 0;
  if (limit <= 0) return workerRun(task, ctx, deps, activity, w); // no limit: start at once
  if (!(await takeSlot(limit, ctx.signal, (ahead) => activity(`waiting for a free agent (${limit} working, ${ahead} in line)`))))
    return { text: "Stopped before it started.", ok: false, changes: [] as Change[], once: "" };
  try {
    return await workerRun(task, ctx, deps, activity, w);
  } finally {
    giveSlot(limit);
  }
}

async function workerRun(task: string, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void, w: WorkerOpts) {
  const session = newSession(w.root ?? ctx.root);
  session.messages.push({ role: "user", content: withImages(session, task) }); // images the goal names
  let result: { text: string; ok: boolean; changes: Change[] } = { text: "", ok: false, changes: [] };
  let once = ""; // a command that pushes, publishes or deletes: the step must not run again after it
  deps.emit({ type: "subagent", id: w.id, role: w.role, event: { type: "notice", text: `${w.role} started` } });
  await runAgent({
    client: deps.client, model: deps.model, session, tools: w.tools ?? WORKER_TOOLS, gate: w.gate ?? ctx.gate, signal: ctx.signal,
    who: w.who, memoryRoot: w.memoryRoot ?? ctx.root, inbox: () => deps.inbox?.(w.id) ?? [],
    maxIterations: deps.maxIterations, compactAt: deps.compactAt,
    onEvent: (e) => {
      if (e.type !== "usage") deps.emit({ type: "subagent", id: w.id, role: w.role, event: e });
      if (e.type === "tool_start") activity(describe(e.name, e.args));
      if (e.type === "tool_end" && e.name === "bash" && !once && !e.result.startsWith("Permission denied")) {
        const command = commandOf(e.args); // it ran: a refused push never happened and is safe to retry
        if (analyzeCommand(w.root ?? ctx.root, command).some((r) => r.kind === "danger")) once = command;
      }
      else if (e.type === "done") result = { text: e.text.trim(), ok: e.stoppedBy === "model", changes: e.changes };
    },
  });
  for (const k of ["input", "cached", "output"] as const) deps.main.usage[k] += session.usage[k];
  deps.emit({ type: "usage", turn: session.usage, total: { ...deps.main.usage } });
  return { ...result, once };
}

const whoFor = (s: Step, team?: string): Who => ({ pid: process.pid, agent: s.key ?? s.id, goal: s.goal, ...(team && { team }) });

function taskFor(s: Step, root: string, feedback = "", team?: string): string {
  const memory = [projectRules(root), memoryContext(root), boardSummary(root, whoFor(s, team))].filter(Boolean).join("\n\n");
  return [
    `Task (step ${s.id}): ${s.goal}`,
    s.check ? `Done when this command exits 0: ${s.check}` : "Done when the goal is met; verify it yourself with a command.",
    feedback && `A previous attempt was not accepted:\n${feedback}`,
    memory,
    "Other agents may be changing other files at the same time. If a check fails only because of their unfinished work, do not touch their files: say so and stop.",
    "When finished, reply in 2-4 lines: what you changed and how you verified it. Other agents read that reply.",
  ].filter(Boolean).join("\n\n");
}

async function check(s: Step, ctx: ToolCtx, root = ctx.root): Promise<{ ok: boolean; output: string }> {
  if (!s.check) return { ok: true, output: "(no check command)" };
  const output = await bash.run({ command: s.check, timeout_sec: 300 }, { ...ctx, root, seen: undefined });
  if (output.startsWith("Permission denied"))
    return { ok: false, output: `The check command was not allowed to run (${output.slice(19, 140)}). The code may be fine: use a check that needs no permission (a test file, the test or build script, grep).` };
  return { ok: /\[exit 0\]\s*$/.test(output), output: output.split("\n").slice(-25).join("\n") };
}

async function solo(s: Step, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void): Promise<Outcome> {
  let feedback = "";
  const changes: Change[] = [];
  for (let attempt = 1; attempt <= SOLO_ATTEMPTS; attempt++) {
    const w = await worker(taskFor(s, ctx.root, feedback, deps.team), ctx, deps, activity, { id: s.key ?? s.id, role: attempt > 1 ? `worker · attempt ${attempt}` : "worker", who: whoFor(s, deps.team) });
    changes.push(...w.changes);
    const c = await check(s, ctx);
    if (w.ok && c.ok) return { status: "done", summary: w.text, changes };
    feedback = !w.ok ? `The agent stopped without finishing: ${w.text.slice(-500)}` : `Check \`${s.check}\` failed:\n${c.output}`;
    if (w.once) return { status: "failed", summary: notAgain(w, feedback), changes };
    activity(`attempt ${attempt} failed, retrying`);
  }
  return { status: "failed", summary: feedback, changes };
}

async function pair(s: Step, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void): Promise<Outcome> {
  let feedback = "";
  const changes: Change[] = [];
  for (let round = 1; round <= PAIR_ROUNDS; round++) {
    const w = await worker(taskFor(s, ctx.root, feedback, deps.team), ctx, deps, (a) => activity(`coder · ${a}`), { id: s.key ?? s.id, role: `coder · round ${round}`, who: whoFor(s, deps.team) });
    changes.push(...w.changes);
    const c = await check(s, ctx);
    const files = [...new Set(changes.map((x) => x.path))];
    const review = await worker(reviewTask(s, w.text, files, c), ctx, deps, (a) => activity(`reviewer · ${a}`), { id: s.key ?? s.id, role: `reviewer · round ${round}`, tools: [bash] });
    const verdict = /VERDICT:\s*(APPROVE|CHANGES)[\s:-]*(.*)$/im.exec(review.text);
    const approved = verdict ? verdict[1].toUpperCase() === "APPROVE" : c.ok; // no verdict line: trust the check
    if (approved && c.ok) return { status: "done", summary: `${w.text}\n(review: approved in round ${round})`, changes };
    feedback = [!c.ok && `Check \`${s.check}\` failed:\n${c.output}`, verdict?.[2] && `Reviewer: ${verdict[2]}`, !verdict && review.text.slice(-800)].filter(Boolean).join("\n");
    if (w.once) return { status: "failed", summary: notAgain(w, feedback), changes };
    activity(`round ${round}: changes requested`);
  }
  return { status: "failed", summary: feedback, changes };
}

// A retry would push, publish or delete a second time: report instead, with what the attempt said it did.
const notAgain = (w: { text: string; once: string }, feedback: string) =>
  `Not retried: the attempt ran \`${w.once.slice(0, 120)}\`, which must not run twice. Check the result yourself.\n${feedback}\nThe agent reported: ${w.text.slice(-500)}`;

// Vote attempts are thrown away except the winner: none of them may push, publish or delete.
const noDanger = (g: Gate): Gate => ({ ...g, check: async (r) => (r.reasons.some((x) => x.kind === "danger") ? { allowed: false, by: "mode" } : g.check(r)) });

function reviewTask(s: Step, coderReply: string, files: string[], c: { ok: boolean; output: string }): string {
  return `You review another agent's change. Do not edit files.
Goal of the change: ${s.goal}
Coder's report: ${coderReply || "(none)"}
Files changed: ${files.join(", ") || "(none recorded)"}
${s.check ? `Check \`${s.check}\` ${c.ok ? "passed" : "FAILED"}:\n${c.output}` : "There is no check command."}

Inspect the actual change (git diff, or cat the files). Judge only: does it meet the goal, is it correct, is it minimal?
End your reply with exactly one line:
VERDICT: APPROVE
or
VERDICT: CHANGES: <the specific fixes needed>`;
}

// --- vote: N workers in isolated git worktrees, the best passing patch is applied to the real tree ---
// All git calls are async: on a big repo a worktree takes seconds, and the app must keep drawing and hear Esc.

type Git = { ok: boolean; out: string; err: string };
const git = (cwd: string, args: string[], input?: string): Promise<Git> =>
  new Promise((done) => {
    const p = execFile("git", ["-c", "user.name=tiny", "-c", "user.email=tiny@local", ...args], { cwd, maxBuffer: 256 << 20 }, (e, out, err) =>
      done({ ok: !e, out: String(out), err: String(err) }),
    );
    if (input !== undefined) p.stdin?.end(input);
  });

async function voteOrSolo(s: Step, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void): Promise<Outcome> {
  const top = await git(ctx.root, ["rev-parse", "--show-toplevel"]);
  const head = await git(ctx.root, ["rev-parse", "--verify", "HEAD"]);
  if (!top.ok || !head.ok) {
    activity("not a git repo with commits: running solo");
    return solo(s, ctx, deps, activity);
  }
  return vote(s, ctx, deps, activity, top.out.trim());
}

async function vote(s: Step, ctx: ToolCtx, deps: OrchestratorDeps, activity: (a: string) => void, top: string): Promise<Outcome> {
  const prefix = (await git(ctx.root, ["rev-parse", "--show-prefix"])).out.trim(); // project may be a subfolder of the repo
  await git(top, ["worktree", "prune"]); // leftovers from a crashed run
  const base = (await git(top, ["diff", "HEAD", "--binary"])).out; // uncommitted work from earlier steps
  const untracked = (await git(ctx.root, ["ls-files", "--others", "--exclude-standard"])).out.split("\n").filter(Boolean);

  const results = await Promise.all(
    Array.from({ length: VOTERS }, async (_, i) => {
      const wt = join(projectDir(ctx.root), "worktrees", `${s.id}-${i + 1}-${Date.now()}`);
      const work = join(wt, prefix); // the project folder inside the worktree
      try {
        if (!(await git(top, ["worktree", "add", "--detach", wt, "HEAD"])).ok) return null;
        if (base) await git(wt, ["apply", "--whitespace=nowarn", "-"], base);
        for (const f of untracked) {
          await mkdir(dirname(join(work, f)), { recursive: true });
          await copyFile(join(ctx.root, f), join(work, f));
        }
        await git(wt, ["add", "-A"]);
        await git(wt, ["commit", "-q", "--no-verify", "--allow-empty", "-m", "tiny vote base"]);
        const w = await worker(taskFor(s, ctx.root, "", deps.team), ctx, deps, (a) => activity(`#${i + 1} · ${a}`), { id: s.key ?? s.id, role: `attempt #${i + 1}`, root: work, memoryRoot: ctx.root, gate: noDanger(ctx.gate) });
        const c = await check(s, ctx, work);
        await git(wt, ["add", "-A"]);
        const patch = (await git(wt, ["diff", "--cached", "--binary", "HEAD"])).out;
        return { ok: w.ok && c.ok, patch, text: w.text, output: c.output };
      } finally {
        await git(top, ["worktree", "remove", "--force", wt]);
        await rm(projectDirPath(work), { recursive: true, force: true }); // the worktree's own cache folder
      }
    }),
  );
  // Smallest passing diff wins, but an attempt that left the tests alone beats one that changed them to pass.
  const testsTouched = (patch: string) => patchChanges(patch).some((c) => TEST_FILE.test(c.path));
  const winners = results
    .filter((r): r is NonNullable<typeof r> => !!r && r.ok && !!r.patch)
    .sort((a, b) => Number(testsTouched(a.patch)) - Number(testsTouched(b.patch)) || a.patch.length - b.patch.length);
  if (!winners.length) return { status: "failed", summary: `No attempt passed (${VOTERS} tried).\n${results.find(Boolean)?.output ?? ""}`, changes: [] };
  const applied = await git(top, ["apply", "--whitespace=nowarn", "-"], winners[0].patch); // patch paths are repo-relative
  if (!applied.ok) return { status: "failed", summary: `The winning patch did not apply: ${applied.err.trim()}`, changes: [] };
  const changes = patchChanges(winners[0].patch).map((c) => ({ ...c, path: c.path.startsWith(prefix) ? c.path.slice(prefix.length) : c.path }));
  return { status: "done", summary: `${winners[0].text}\n(vote: ${winners.length}/${VOTERS} attempts passed; smallest diff applied)`, changes };
}

export const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(^|[\/._-])(test|spec)s?\.[a-z]+$/i;

export function patchChanges(patch: string): Change[] {
  const files = new Map<string, Change>();
  let cur: Change | undefined;
  for (const line of patch.split("\n")) {
    const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (m) files.set(m[2], (cur = { path: m[2], added: 0, removed: 0 }));
    else if (cur && line.startsWith("+") && !line.startsWith("+++")) cur.added++;
    else if (cur && line.startsWith("-") && !line.startsWith("---")) cur.removed++;
  }
  return [...files.values()];
}

function commandOf(raw: string): string {
  try {
    return String(JSON.parse(raw || "{}").command ?? "");
  } catch {
    return "";
  }
}

function describe(name: string, raw: string): string {
  try {
    const a = JSON.parse(raw || "{}");
    return `${name} ${String(name === "bash" ? stripComments(String(a.command ?? "")) : (a.path ?? "")).replace(/\s+/g, " ").trim().slice(0, 80)}`;
  } catch {
    return name;
  }
}
