// The agent loop: call model -> run tools -> feed results back -> repeat, until it answers or a guardrail fires.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type OpenAI from "openai";
import { changedFilesAsync, listFilesAsync } from "../codemap/index.ts";
import { stripComments, toNative } from "../safety/analyze.ts";
import { release, updatesFor, type Who } from "../memory/board.ts";
import type { Gate } from "../safety/permissions.ts";
import type { Tool, ToolCtx } from "../tools/index.ts";
import { off } from "../paths.ts";
import { DONE_NUDGE, TRIM_NUDGE, VERIFY_NUDGE } from "./prompt.ts";
import { compact, dropImages, estimate, restoreReasoning, trimOldest, withImages, type Session, type Usage } from "./session.ts";

export type Change = { path: string; added: number; removed: number; via?: "bash" }; // via bash: line counts unknown
export type StopReason = "model" | "guardrail" | "aborted" | "error";

export type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: string }
  | { type: "tool_end"; id: string; name: string; args: string; result: string }
  | { type: "usage"; turn: Usage; total: Usage }
  | { type: "notice"; text: string } // harness actions the user should see: verify nudge, compaction
  | { type: "agent"; id: string; label: string; status: "waiting" | "running" | "done" | "failed" | "skipped"; activity?: string; strategy?: string; goal?: string; deps?: string[]; name?: string } // subagent tree; id is unique per plan, name is the step id shown
  | { type: "done"; text: string; stoppedBy: StopReason; iterations: number; changes: Change[] }
  | { type: "subagent"; id: string; role: string; event: AgentEvent }; // a subagent's own events, for its transcript view

export type AgentOpts = {
  client: OpenAI;
  model: string;
  session: Session; // messages grow across turns; seen outputs and usage live here too
  tools: Tool[];
  gate: Gate;
  signal?: AbortSignal;
  who?: Who; // set: claims files it edits, hears what other agents do
  memoryRoot?: string; // notes and board live here when session.root is a temporary worktree
  inbox?: () => string[]; // messages the user typed while this agent works; delivered before its next step
  maxIterations: number; // 0: no limit (the default): a long task runs until it is done or stopped
  compactAt: number; // tokens
  onEvent: (e: AgentEvent) => void;
};

type Call = { id: string; name: string; args: string };

// Weak models often send slightly broken JSON. Try to repair before giving up.
export function parseArgs(raw: string): Record<string, unknown> | string {
  const unfenced = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const attempts = [raw, unfenced, unfenced.replace(/,\s*([}\]])/g, "$1")]; // each repair builds on the last
  for (const a of attempts) {
    try {
      const v = JSON.parse(a || "{}");
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {}
  }
  return `Error: tool arguments are not valid JSON: ${raw.slice(0, 200)}. Send a JSON object.`;
}

export async function runAgent(o: AgentOpts): Promise<void> {
  const { session } = o;
  const ledger = new Map<string, Change>(); // rule 3: every file this turn touched, shown to the user at the end
  const state: LoopState = { ranBash: false, unverified: false, added: 0, nudged: false, report: "", trimmed: false, doneAsked: false, ownEdits: false, forcedRepair: false, overflowRetried: false, outages: 0, stalled: 0, nudgedAt: 0, tried: new Set(), states: new Set(), recent: [] };
  const ctx: ToolCtx = {
    root: session.root,
    gate: o.gate,
    signal: o.signal,
    who: o.who,
    memoryRoot: o.memoryRoot,
    seen: session.seen,
    recordChange: (path, added, removed, verified) => {
      const c = ledger.get(path) ?? { path, added: 0, removed: 0 };
      ledger.set(path, { path, added: c.added + added, removed: c.removed + removed });
      if (!verified) { // subagent steps ran their own checks and trims
        state.unverified = true;
        state.ownEdits = true;
        if (!NOT_CODE.test(path)) state.added += added; // docs, config and lockfiles have no dead code to trim
      }
      state.stalled = 0; // progress
      state.nudgedAt = 0;
      state.tried.clear();
      state.recent = []; // files changed: repeating an earlier call can now give a new answer
    },
  };
  const started = Date.now();
  let heard = started;
  const finish = async (text: string, stoppedBy: StopReason, iterations: number) => {
    if (o.who) release(o.memoryRoot ?? session.root, o.who); // done: the files are free for others
    const viaBash = state.ranBash ? await bashChanges(session.root, started, ledger) : []; // only bash writes outside the ledger
    o.onEvent({ type: "done", text, stoppedBy, iterations, changes: [...ledger.values(), ...viaBash] });
  };

  for (let iter = 1; ; iter++) {
    if (o.maxIterations > 0 && iter > o.maxIterations) return finish(`Stopped: reached the limit of ${o.maxIterations} iterations.`, "guardrail", iter - 1);

    // No step limit, so a stuck agent must notice itself: steps in a row that changed no file. First a nudge to
    // change approach; if that does not help, stop as "stuck". A subagent's stop is a failed step the orchestrator
    // sees and can replan; the main agent's stop hands control back to the user.
    if (state.stalled >= STALL_STOP) return finish(`Stuck: ${state.stalled} steps in a row changed no file. Try a different approach, split the task, or say what is blocking.`, "guardrail", iter - 1);
    if (state.stalled >= STALL_NUDGE && state.stalled % STALL_NUDGE === 0 && state.nudgedAt !== state.stalled) {
      state.nudgedAt = state.stalled;
      session.messages.push({ role: "user", content: `[Harness] ${state.stalled} steps in a row changed no file. You may be stuck. In one sentence say what is blocking you, then take a different approach (another command, another file, a smaller step). If you cannot make progress, stop and report exactly what is blocking.` });
      o.onEvent({ type: "notice", text: `No file changed in ${state.stalled} steps: nudged the agent to change approach.` });
    }

    // The user typed something while we were working: hand it over before the next step.
    const mail = iter > 1 ? (o.inbox?.() ?? []) : [];
    if (mail.length) {
      session.messages.push({ role: "user", content: `[Message from the user while you work]\n${mail.join("\n")}` });
      o.onEvent({ type: "notice", text: `Delivered your message: ${mail.join(" / ").slice(0, 100)}` });
    }

    // Team updates: what other agents changed or said since our last step.
    if (o.who && iter > 1) {
      const news = updatesFor(o.memoryRoot ?? session.root, o.who, heard);
      heard = Date.now();
      if (news) {
        session.messages.push({ role: "user", content: `[Update from other agents in this project]\n${news}` });
        o.onEvent({ type: "notice", text: `Other agents: ${news.split("\n").length} update(s)` });
      }
    }

    const saved = compact(session, o.compactAt);
    if (saved) o.onEvent({ type: "notice", text: `Context compacted: about ${saved.toLocaleString()} tokens of old tool output dropped.` });
    // Days of work: even stubs add up. Past 1.5x the budget, the oldest steps go and the agent is told so.
    const dropped = estimate(session) > o.compactAt * 1.5 ? trimOldest(session, o.compactAt * 0.6) : 0;
    if (dropped) o.onEvent({ type: "notice", text: `Context trimmed: the ${dropped} oldest messages were dropped to keep a long run going.` });

    let reply: Reply;
    try {
      reply = await streamTurn(o, iter);
      // Grammar-constrained repair: malformed tool JSON? Ask for the same turn again with that tool forced.
      // Servers with guided decoding (vLLM, llama.cpp, OpenAI) then generate arguments that match the schema.
      const bad = reply.calls.find((c) => typeof parseArgs(c.args) === "string" && o.tools.some((t) => t.def.function.name === c.name));
      if (bad && !state.forcedRepair) {
        state.forcedRepair = true;
        o.onEvent({ type: "notice", text: `Malformed ${bad.name} arguments: asking again with the schema enforced.` });
        reply = await streamTurn(o, iter, { type: "function", function: { name: bad.name } }, true).catch(() => reply);
      }
      state.overflowRetried = false; // a step went through: the next overflow, hours later, gets its retry too
      state.outages = 0;
      state.forcedRepair = false;
    } catch (e) {
      if (o.signal?.aborted) return finish("Aborted.", "aborted", iter);
      // Rate limit, server error, network down: wait and try this step again. A long run outlives all of them.
      if (transient(e, state.outages)) {
        const wait = 2 ** Math.min(state.outages++, 8) * 1000;
        o.onEvent({ type: "notice", text: `${errorText(e).slice(0, 120)}: retrying in ${Math.round(wait / 1000)}s.` });
        await sleep(wait, o.signal);
        iter--;
        continue;
      }
      // Context window exceeded: compact everything but the recent results and try this step once more.
      if (!state.overflowRetried && OVERFLOW.test(String(e)) && (compact(session, 0) || trimOldest(session, estimate(session) / 2))) {
        state.overflowRetried = true;
        o.onEvent({ type: "notice", text: "Context window full: compacted old output and retrying." });
        iter--;
        continue;
      }
      // The provider refused the shortened reasoning of old turns: send it back whole from now on, and retry.
      if (/reasoning/i.test(String(e)) && restoreReasoning(session)) {
        o.onEvent({ type: "notice", text: "The provider wants old reasoning unchanged: restored it, no longer shortening it." });
        iter--;
        continue;
      }
      // A model without vision rejected an image: from now on send text only, and retry.
      if (!session.noVision && /image|vision|multi-?modal/i.test(String(e)) && dropImages(session.messages, "[image omitted: this model cannot see images]")) {
        session.noVision = true;
        o.onEvent({ type: "notice", text: "This model does not accept images: continuing with text only." });
        iter--;
        continue;
      }
      return finish(`Model error from ${o.client.baseURL ?? "provider"} (${o.model}): ${e instanceof Error ? e.message : String(e)}`, "error", iter);
    }

    const { text, calls, reasoning } = reply;
    // Stopped before the first word, or an empty reply: nothing to keep. Providers (DeepSeek) answer 400 to an empty
    // assistant message, and it would stay in the history and fail every later request.
    if (text || reasoning || calls.length) session.messages.push({
      role: "assistant",
      content: text || null,
      // DeepSeek thinking mode with tools rejects a history without it (400). Sent only when the provider gave one.
      ...(reasoning && ({ reasoning_content: reasoning } as object)),
      ...(calls.length && {
        tool_calls: calls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.args || "{}" } })),
      }),
    });

    if (!calls.length && o.signal?.aborted) return finish("Aborted.", "aborted", iter); // stopped mid-reply: not a finished answer
    if (!calls.length) {
      // rule 4: files changed and nothing ran since? Send it back once to verify.
      if (state.unverified && !state.nudged) {
        state.nudged = true;
        session.messages.push({ role: "user", content: VERIFY_NUDGE });
        o.onEvent({ type: "notice", text: "Changes not verified yet: asked the agent to run a check." });
        continue;
      }
      // Checked and working: one pass over its own diff to cut what the task does not need.
      // Small changes skip it: a one-line fix has nothing to cut, and the pass costs a round trip.
      // The main agent also checks its change against the task (done gate); with a trim, in the same round trip.
      const trim = state.added >= TRIM_MIN_LINES && !state.trimmed;
      const done = !state.doneAsked && state.ownEdits && (o.who?.agent ?? "main") === "main" && !off("done");
      if (!state.unverified && (trim || done)) {
        state.trimmed ||= trim;
        state.doneAsked ||= done;
        state.report ||= text; // the report others read (step summary, handoff note); the later replies only add to it
        state.nudged = false; // a reply that edits must be checked again
        session.messages.push({ role: "user", content: [trim && TRIM_NUDGE, done && DONE_NUDGE].filter(Boolean).join("\n\n") });
        o.onEvent({ type: "notice", text: trim ? "Checked: asked the agent to review its diff and cut what is not needed." : "Checked: asked the agent to confirm each part of the task is done." });
        continue;
      }
      return finish(state.report ? `${state.report}\n\n${text}` : text, "model", iter);
    }

    state.stalled++;
    const shots: string[] = [];
    for (const c of calls) {
      o.onEvent({ type: "tool_start", id: c.id, name: c.name, args: c.args });
      const result = await runTool(o, ctx, c, state);
      o.onEvent({ type: "tool_end", id: c.id, name: c.name, args: c.args, result });
      // Every tool_call needs its tool message, even after abort, or the next request is rejected.
      session.messages.push({ role: "tool", tool_call_id: c.id, content: result });
      shots.push(...[...result.matchAll(/^screenshot saved: (.+)$/gm)].map((m) => m[1].trim()));
    }
    // Tool results can only carry text: screenshots follow as one message the model can look at.
    const seeing = shots.length ? withImages(session, `[Screenshots from tiny browse: ${shots.join(", ")}]`) : "";
    if (typeof seeing !== "string") session.messages.push({ role: "user", content: seeing });
    if (o.signal?.aborted) return finish("Aborted.", "aborted", iter);
  }
}

// One streamed model call. Text is forwarded as it arrives; tool calls are assembled from their deltas.
// The request is the same shape every time (system prompt, tools, then history), so provider prompt caches hit.
// quiet: do not stream text to the UI (a repair retry would show the same words twice).
type Reply = { text: string; calls: Call[]; reasoning: string };

async function streamTurn(o: AgentOpts, iter: number, toolChoice?: { type: "function"; function: { name: string } }, quiet = false): Promise<Reply> {
  const { session } = o;
  const request = (withUsage: boolean) =>
    o.client.chat.completions.create(
      {
        model: o.model,
        messages: session.messages,
        tools: o.tools.map((t) => t.def),
        stream: true,
        ...(toolChoice && { tool_choice: toolChoice }),
        ...(withUsage && { stream_options: { include_usage: true } }),
      },
      { signal: o.signal },
    );

  let stream;
  try {
    stream = await request(!session.noUsageStream);
  } catch (e) {
    // Some servers reject stream_options. Remember that and retry without usage numbers.
    if (session.noUsageStream || !/stream_options/i.test(String(e))) throw e;
    session.noUsageStream = true;
    stream = await request(false);
  }

  let text = "";
  let reasoning = "";
  const calls: Call[] = [];
  for await (const chunk of stream) {
    if (chunk.usage) {
      const turn: Usage = {
        input: chunk.usage.prompt_tokens ?? 0,
        cached: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        output: chunk.usage.completion_tokens ?? 0,
      };
      session.lastPromptTokens = turn.input || undefined;
      // The server counted far fewer tokens than we sent: it cut the prompt without an error (Ollama past num_ctx,
      // some local servers). Stay below what it kept from now on.
      const sent = estimate(session);
      if (turn.input && sent > 8000 && turn.input < sent / 2 && !(session.limit && session.limit <= turn.input * 0.8)) {
        session.limit = Math.floor(turn.input * 0.8);
        o.onEvent({ type: "notice", text: `The server cut the prompt to ${turn.input.toLocaleString()} tokens without an error (its context window is smaller): compacting to fit. For Ollama, raise OLLAMA_CONTEXT_LENGTH.` });
      }
      session.usage.input += turn.input;
      session.usage.cached += turn.cached;
      session.usage.output += turn.output;
      o.onEvent({ type: "usage", turn, total: { ...session.usage } });
    }
    const d = chunk.choices[0]?.delta;
    if (!d) continue;
    reasoning += (d as { reasoning_content?: string }).reasoning_content ?? "";
    if (d.content) {
      text += d.content;
      if (!quiet) o.onEvent({ type: "text", delta: d.content });
    }
    for (const tc of d.tool_calls ?? []) {
      const c = (calls[tc.index] ??= { id: "", name: "", args: "" });
      if (tc.id) c.id = tc.id;
      if (tc.function?.name) c.name += tc.function.name;
      if (tc.function?.arguments) c.args += tc.function.arguments;
    }
  }
  return { text, reasoning, calls: calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${iter}_${i}` })) };
}

const STALL_NUDGE = 40; // steps without a changed file before the nudge
const STALL_STOP = 80;
const TRIM_MIN_LINES = 10;
const NOT_CODE = /\.(md|mdx|txt|rst|json|lock|ya?ml|toml|csv|svg|ini)$/i;

type LoopState = { ranBash: boolean; unverified: boolean; added: number; nudged: boolean; report: string; trimmed: boolean; doneAsked: boolean; ownEdits: boolean; forcedRepair: boolean; overflowRetried: boolean; outages: number; stalled: number; nudgedAt: number; tried: Set<string>; states: Set<string>; recent: string[] };

// Failures that pass by themselves: HTTP 408/409/425/429/5xx (not a spent quota), dropped connections, timeouts.
// Judged by status when there is one: a number inside a 400 message ("exceeds 500 tokens") is no outage.
const RETRY_STATUS = [408, 409, 425, 429, 500, 502, 503, 504, 529];
const MAX_OUTAGES = 200; // in a row, about 14 hours at the 256s cap; then it is not passing by itself
function transient(e: unknown, outages: number): boolean {
  if (outages >= MAX_OUTAGES) return false;
  const status = (e as { status?: unknown })?.status;
  if (typeof status === "number") return RETRY_STATUS.includes(status) && !/insufficient|quota|billing|balance/i.test(errorText(e));
  return /connection error|fetch failed|socket hang up|timed? ?out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE/i.test(errorText(e));
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
  });

// Provider wording for "prompt too long" (OpenAI, vLLM, llama.cpp, Ollama, OpenRouter).
const OVERFLOW = /context.{0,20}(length|window|size)|maximum context|too many tokens|prompt is too long|exceeds? .{0,30}tokens/i;

// Commands that only look: running them does not check that a change works.
const LOOK = /^(cat|head|tail|less|ls|dir|pwd|echo|printf|wc|grep|rg|find|tree|stat|file|which|type|sed\s+-n|git\s+(diff|status|log|show|blame)|tiny\s+(map|find|notes?|who|msg))\b/;
// Could this command have written a file? Looking commands can, through a redirect, tee or an in-place flag.
export const mayWrite = (command: string): boolean =>
  !onlyLooks(command) || /(^|[^\d&>])>(?!&)|\btee\b|\s-delete\b|\s-exec\b|\bsed\s+(-\w*\s+)*-i/.test(stripComments(command));
export const onlyLooks = (command: string): boolean =>
  stripComments(command).split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter(Boolean).every((p) => LOOK.test(p.replace(/^cd\s+\S+\s*$/, "pwd")));

async function runTool(o: AgentOpts, ctx: ToolCtx, c: Call, state: LoopState): Promise<string> {
  if (o.signal?.aborted) return "Aborted by user.";
  const tool = o.tools.find((t) => t.def.function.name === c.name);
  if (!tool) return `Error: unknown tool "${c.name}". Available: ${o.tools.map((t) => t.def.function.name).join(", ")}.`;
  const args = parseArgs(c.args);
  if (typeof args === "string") return args;

  // Doom-loop guard: a third identical call with nothing changed since cannot give a new answer.
  // Catches back-to-back repeats and A,B,A,B oscillation (failing edit, cat, same failing edit...).
  const key = c.name + JSON.stringify(args);
  const n = state.recent.filter((k) => k === key).length;
  if (n >= 2) return `Blocked: you made this exact ${c.name} call ${n} times already and nothing changed since, so the result will not change. Try a different approach.`;
  state.recent.push(key);

  const stalledBefore = { stalled: state.stalled, nudgedAt: state.nudgedAt };
  try {
    const result = await tool.run(args, ctx);
    // An edit that leaves a file in a state it already had (A->B->A, a no-op) is no progress: the stall count stays.
    if (c.name === "edit" && typeof args.path === "string") {
      try {
        const file = resolve(ctx.root, toNative(args.path));
        const seen = `${file}:${createHash("sha1").update(readFileSync(file)).digest("hex")}`;
        if (state.states.has(seen)) Object.assign(state, stalledBefore);
        state.states.add(seen);
      } catch {} // unreadable (failed edit): nothing changed anyway
    }
    // Only running something (a test, a build, the program) verifies; reading the file back does not.
    // It may also have changed files (npm install, a generator): other calls can give new answers now,
    // only its own back-to-back repeats still count.
    // A background start has not finished yet, so it checks nothing.
    if (tool.def.function.name === "bash" && !result.startsWith("Permission denied") && mayWrite(String(args.command ?? ""))) state.ranBash = true; // a background job writes too
    if (tool.def.function.name === "bash" && !result.startsWith("Permission denied") && !args.background && !onlyLooks(String(args.command ?? ""))) {
      state.unverified = false;
      // A command that succeeds and that it has not run since the last progress may have written files (install,
      // generator, formatter). Repeating commands, or failing ones, is what a stuck agent does.
      const cmd = String(args.command ?? "");
      if (/\[exit 0\]\s*$/.test(result)) {
        if (!state.tried.has(cmd)) {
          state.stalled = 0;
          state.nudgedAt = 0;
        }
        state.tried.add(cmd);
      }
      state.recent = state.recent.filter((k) => k === key);
    }
    return result;
  } catch (e) {
    return `Error: ${e instanceof Error ? e.message : String(e)}`;
  }
}

// Files changed this run that edit did not record: written by bash commands (scripts, generators, stray test files).
// shortcut: finds new and modified files by mtime, not deleted ones.
// Only files git sees as changed are looked at: statting every file of a big project at the end of every run (ten
// subagents finishing together: a million stats) froze the app for many seconds.
async function bashChanges(root: string, since: number, ledger: Map<string, Change>): Promise<Change[]> {
  const files = ((await changedFilesAsync(root)) ?? (await listFilesAsync(root)).slice(0, 20_000)).filter((f) => !ledger.has(f));
  const changed: boolean[] = [];
  for (let i = 0; i < files.length; i += 256) // in batches: never flood the file system threads other agents need
    changed.push(...(await Promise.all(files.slice(i, i + 256).map((f) => stat(join(root, f)).then((st) => st.mtimeMs >= since, () => false)))));
  return files.filter((_, i) => changed[i]).map((path) => ({ path, added: 0, removed: 0, via: "bash" as const }));
}
