// One user turn, the same for the app and for `tiny run`: pick the role's prompt and tools, add memory, run.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type OpenAI from "openai";
import type { Config } from "../config.ts";
import { boardSummary, type Who } from "../memory/board.ts";
import { memoryContext, projectRules } from "../memory/notes.ts";
import { isInside, toNative } from "../safety/analyze.ts";
import type { Gate } from "../safety/permissions.ts";
import { WORKER_TOOLS } from "../tools/index.ts";
import { runAgent, type AgentEvent } from "./agent.ts";
import { createRunPlan, orchestratorPrompt, type Background } from "./orchestrator.ts";
import { systemPrompt } from "./prompt.ts";
import { addTask, newSession, type Session } from "./session.ts";

// A git repository the task names that is not this project. Working on it from here puts every command outside the
// project (a permission each, memory filed under the wrong project): the user should start tiny there instead.
export function namedRepo(root: string, task: string): string | undefined {
  for (const m of task.matchAll(/"([^"]+)"|'([^']+)'|((?:[a-zA-Z]:[\\/]|~[\\/]|\/)[^\s"'`]*)/g)) {
    const raw = (m[1] ?? m[2] ?? m[3]).replace(/[.,;:!?)]+$/, "");
    if (!/^([a-zA-Z]:[\\/]|~[\\/]|\/)/.test(raw)) continue;
    const dir = resolve(toNative(raw.replace(/^~/, homedir())));
    if (!isInside(root, dir) && !isInside(dir, root) && existsSync(join(dir, ".git"))) return dir;
  }
}

export const sessionFor = (root: string, cfg: Config): Session =>
  newSession(root, cfg.orchestrate ? orchestratorPrompt(root) : systemPrompt(root));

export async function runTurn(o: {
  cfg: Config;
  client: OpenAI;
  model: string;
  session: Session;
  task: string;
  gate: Gate;
  signal?: AbortSignal;
  inbox?: (id: string) => string[]; // "main" for the main agent, a step id for a subagent
  background?: Background; // the app: plans run on while the main agent is free
  team?: string; // the app's task id: several tasks run in one process and must see each other on the board
  onEvent: (e: AgentEvent) => void;
}): Promise<void> {
  const { cfg, session } = o;
  // The orchestrator learns about its own subagents from run_plan; it only needs news from other sessions.
  const who: Who = o.team
    ? { pid: process.pid, agent: "main", team: o.team }
    : { pid: process.pid, agent: "main", ...(cfg.orchestrate && { ownProcess: false as const }) };
  // Every task starts with the board: who else is changing what right now (it changes between turns).
  const board = boardSummary(session.root, who);
  const first = !session.messages.some((m) => m.role === "user"); // rules once per conversation, like the notes
  addTask(session, o.task, [first && projectRules(session.root), memoryContext(session.root), board].filter(Boolean).join("\n\n"));
  const tools = cfg.orchestrate
    ? [...WORKER_TOOLS, createRunPlan({ client: o.client, model: o.model, main: session, team: o.team, maxAgents: cfg.maxAgents, maxIterations: cfg.maxIterations, compactAt: cfg.compactAt, emit: o.onEvent, inbox: o.inbox, background: o.background })]
    : WORKER_TOOLS;
  await runAgent({
    client: o.client, model: o.model, session, tools, gate: o.gate, signal: o.signal, who, inbox: () => o.inbox?.("main") ?? [],
    maxIterations: cfg.maxIterations, compactAt: cfg.compactAt, onEvent: o.onEvent,
  });
}
