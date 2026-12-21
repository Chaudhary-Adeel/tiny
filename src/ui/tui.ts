// Full-screen terminal app (alternate screen, like vim): task tabs, conversation, input, status bar.
// Several tasks run at once, each in its own tab with its own conversation; Ctrl+O lists them all.
// Design rules: one line per tool call, details only when something fails, markdown rendered, nothing else on screen.
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { basename, resolve } from "node:path";
import { Box, measureElement, render, Text, useApp, useInput, useWindowSize, type DOMElement } from "ink";
import { createElement as h, useEffect, useRef, useState } from "react";
import { asCommand, COMMAND_NAMES, completions, runCommand } from "../commands.ts";
import { allProviders, cachedModels, loadConfig, resolveModel, savedModels } from "../config.ts";
import type { AgentEvent, Change } from "../core/agent.ts";
import type { Background } from "../core/orchestrator.ts";
import { namedRepo, runTurn, sessionFor } from "../core/run.ts";
import type { Session } from "../core/session.ts";
import { toNative } from "../safety/analyze.ts";
import { createGate, type Answer, type Gate, type PermissionRequest } from "../safety/permissions.ts";
import { SHELL } from "../tools/shell.ts";
import { summarizeTool } from "./format.ts";
import { Editor } from "./editor.ts";
import { addHistory, loadHistory } from "./history.ts";
import { markdown } from "./markdown.ts";

const PKG = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string; author: string; homepage: string };
const ACCENT = "#00ffff"; // cyan, not blue: blue is for strategy names in the agent panel
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_RENDERED = 200; // items kept per subagent transcript

// Lines an item takes at this width, roughly (wrapping, margins). Only an estimate: it decides how many items to lay
// out, and it errs high.
export function itemLines(it: Item, width: number): number {
  const w = Math.max(20, width - 6);
  const wrapped = (t: string) => t.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / w)), 0);
  if (it.kind === "tool") return 1 + (it.detail ? wrapped(it.detail) : 0);
  if (it.kind === "notice") return wrapped(it.text);
  return 1 + wrapped(it.kind === "user" && it.text.length > 1000 ? it.text.slice(0, 400) : it.text);
}

// The newest items that fill the screen, plus what is scrolled into view and a screen's margin. Laying out every item
// on each redraw (12 a second while agents work) cost ~2 s a frame with long replies: the app and every agent's
// events stood still behind it. The caller widens the window as you scroll up, so older items stay reachable.
export function windowItems<T extends Item>(items: T[], width: number, lines: number): T[] {
  let used = 0;
  let from = items.length;
  while (from > 0 && used < lines) used += itemLines(items[--from], width);
  return items.slice(from);
}

type Item =
  | { id: number; kind: "user" | "assistant" | "info" | "notice" | "error" | "help"; text: string }
  | { id: number; kind: "tool"; ok: boolean; name: string; target: string; meta: string; detail?: string };
type NewItem = Item extends infer T ? (T extends Item ? Omit<T, "id"> : never) : never;
type Prompt =
  | { kind: "input" }
  | { kind: "secret"; label: string; resolve: (v: string) => void };

let nextId = 0;
const wheel = new EventEmitter(); // mouse wheel: +1 up, -1 down
const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const changesText = (cs: Change[]) => cs.map((c) => (c.via ? `${c.path} (via bash)` : `${c.path} +${c.added} −${c.removed}`)).join(", ");

function Welcome({ tabs }: { tabs: number }) {
  return h(Box, { flexGrow: 1, flexDirection: "column", alignItems: "center", justifyContent: "center" },
    h(Text, { backgroundColor: ACCENT, color: "black", bold: true }, ` Tiny Harness (v${PKG.version}) · ${PKG.author} `),
    h(Text, { bold: true }, "What are we building today?"),
    h(Text, { dimColor: true }, "Describe a change, or type /help"),
    h(Text, { dimColor: true }, tabs > 1 ? "A new task tab: it runs alongside the others" : "Ctrl+N: another task alongside this one · Ctrl+O: all tasks"),
    h(Text, { dimColor: true }, `${PKG.homepage}`),
    SHELL.name === "powershell"
      ? h(Box, { marginTop: 1 }, h(Text, { color: "yellow" }, "Git Bash not found: the agent will use PowerShell. Set TINY_SHELL to a bash.exe to change that."))
      : null);
}

// /help text arrives as plain lines: "Title" and "  command   description".
function HelpView({ text }: { text: string }) {
  return h(Box, { flexDirection: "column", marginLeft: 2, marginTop: 1 },
    ...text.split("\n").map((line, i) => {
      if (!line.trim()) return h(Text, { key: i }, " ");
      if (!line.startsWith(" ")) return h(Text, { key: i, bold: true }, line);
      const m = /^(\s+)(\S.*?)(\s{2,})(.*)$/.exec(line);
      if (!m) return h(Text, { key: i, dimColor: true }, line);
      return h(Text, { key: i }, m[1], h(Text, { color: ACCENT }, m[2]), m[3], h(Text, { dimColor: true }, m[4]));
    }));
}

function ItemView({ it }: { it: Item }) {
  switch (it.kind) {
    case "user":
      return h(Box, { marginTop: 1 }, h(Text, { color: ACCENT, bold: true }, `› ${it.text.length > 1000 ? `${it.text.slice(0, 300)}… [+${it.text.split("\n").length} lines, ${it.text.length.toLocaleString()} chars sent]` : it.text}`));
    case "assistant":
      return h(Box, { marginTop: 1, marginLeft: 2 }, markdown(it.text));
    case "tool":
      return h(Box, { marginLeft: 2, flexDirection: "column" },
        h(Text, { wrap: "truncate-end" },
          h(Text, { color: it.ok ? "green" : "red" }, it.ok ? "✓ " : "✗ "),
          h(Text, { bold: true }, it.name.padEnd(5)),
          ` ${it.target}`,
          h(Text, { dimColor: true }, it.meta ? `  ${it.meta}` : "")),
        it.detail ? h(Box, { marginLeft: 2 }, h(Text, { color: "red", dimColor: true }, it.detail)) : null);
    case "notice":
      return h(Box, { marginLeft: 2 }, h(Text, { color: "yellow" }, `● ${it.text}`));
    case "error":
      return h(Box, { marginTop: 1, marginLeft: 2 }, h(Text, { color: "red" }, it.text));
    case "help":
      return h(HelpView, { text: it.text });
    default:
      return h(Box, { marginTop: 1, marginLeft: 2 }, h(Text, { dimColor: true }, it.text));
  }
}

function ApprovalBox({ req, more }: { req: PermissionRequest; more: number }) {
  return h(Box, { borderStyle: "round", borderColor: "yellow", paddingX: 1, flexDirection: "column" },
    h(Text, { color: "yellow", bold: true }, `Allow ${req.tool}?${more > 0 ? `  (${more} more waiting)` : ""}`),
    h(Text, null, req.action.slice(0, 300)),
    ...req.reasons.map((r) => h(Text, { key: r.key, dimColor: true }, `· ${r.detail}`)),
    h(Box, { marginTop: 1 },
      h(Text, null, h(Text, { bold: true, color: "yellow" }, "y"), " once    ", h(Text, { bold: true, color: "yellow" }, "a"), " always this session    ", h(Text, { bold: true, color: "yellow" }, "n"), " deny    ", h(Text, { bold: true, color: "yellow" }, "esc"), " stop")));
}

type AgentRow = Omit<Extract<AgentEvent, { type: "agent" }>, "type"> & { started?: number; ended?: number };
const STATUS: Record<AgentRow["status"], [string, string]> = { waiting: ["○", "gray"], running: ["", ACCENT], done: ["✓", "green"], failed: ["✗", "red"], skipped: ["–", "gray"] };
const STRATEGY: Record<string, string> = { solo: "blue", pair: "magenta", vote: "yellow" };
const clock = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60_000)}:${String(Math.round((ms % 60_000) / 1000)).padStart(2, "0")}`);

const oneLine = (t: string) => t.replace(/\s+/g, " ").trim();

// Live subagent panel: only the agents working right now. Finished ones leave; the header keeps the count.
function AgentPanel({ rows, frame, selected, viewing }: { rows: AgentRow[]; frame: number; selected: number; viewing: string | null }) {
  const now = Date.now();
  const count = (st: AgentRow["status"][]) => rows.filter((r) => st.includes(r.status)).length;
  const active = rows.filter((r) => r.status === "running");
  const [running, queued, done, failed] = [active.length, count(["waiting"]), count(["done"]), count(["failed", "skipped"])];
  const starts = rows.flatMap((r) => (r.started ? [r.started] : []));
  const elapsed = starts.length ? now - Math.min(...starts) : 0;
  const width = 10;
  const filled = Math.round(((done + failed) / Math.max(1, rows.length)) * width);
  const idWidth = Math.min(20, Math.max(4, ...active.map((r) => (r.name ?? r.id).length))) + 2; // widest name, capped

  return h(Box, { flexDirection: "column", borderStyle: "round", borderColor: "gray", paddingX: 1, marginX: 1 },
    h(Box, null,
      h(Text, { bold: true }, "agents  "),
      h(Text, { color: ACCENT }, `${running} running`),
      h(Text, { dimColor: true }, `${queued ? ` · ${queued} queued` : ""}${done ? ` · ${done} done` : ""}`),
      failed ? h(Text, { color: "red" }, ` · ${failed} failed`) : null,
      h(Box, { flexGrow: 1 }),
      h(Text, { color: failed ? "red" : ACCENT }, "▰".repeat(filled)),
      h(Text, { color: "gray" }, "▱".repeat(width - filled)),
      h(Text, { dimColor: true }, elapsed ? `  ${clock(elapsed)}` : "")),
    ...active.flatMap((r, i) => {
      const isSel = i === selected;
      // Fixed columns never shrink (Ink would wrap them); only the goal gives way and truncates.
      const fixed = (width: number, child: unknown) => h(Box, { width, flexShrink: 0 }, child as never);
      const row = h(Box, { key: r.id },
        fixed(2, h(Text, { color: ACCENT }, SPIN[frame])),
        fixed(idWidth, h(Text, { bold: true, inverse: isSel, color: r.id === viewing ? ACCENT : undefined, wrap: "truncate-end" }, r.name ?? r.id)),
        fixed(6, h(Text, { color: STRATEGY[r.strategy ?? ""] ?? "gray" }, r.strategy ?? "")),
        h(Box, { flexGrow: 1, flexShrink: 1 }, h(Text, { wrap: "truncate-end" }, oneLine(r.goal ?? r.label))),
        h(Box, { flexShrink: 0, marginLeft: 2 }, h(Text, { dimColor: true }, r.started ? clock(now - r.started) : "")));
      const doing = r.activity
        ? h(Box, { key: `${r.id}-a`, paddingLeft: 2 }, h(Text, { dimColor: true, wrap: "truncate-end" }, `└ ${oneLine(r.activity)}`))
        : null;
      return doing ? [row, doing] : [row];
    }),
    active.length && !viewing ? h(Text, { dimColor: true }, "↑↓ select · enter to watch · type to message it") : null);
}

type Transcript = { role: string; items: Item[]; live: string };

// One task tab: its own conversation, folder, model, agents and plans. Tasks run at the same time; the app shows one.
// Plain mutable objects, not React state: events from every running task land here and the app redraws on a timer.
type Chat = {
  n: number; // stable id, never reused (the tab number on screen is its position)
  tag: string; // its name on the board ("t2"): the agents of different tasks see each other's claims
  title: string;
  root: string;
  model: string; // "provider:model"; /model sets it here and as the default for new tasks
  session: Session;
  gate: Gate;
  items: Item[];
  live: string; // streamed text not yet an item
  activeTool: string;
  step: number;
  running: boolean; // the main agent is mid-turn
  state: "idle" | "done" | "error" | "stopped"; // how the last turn ended
  started?: number;
  ended?: number;
  agents: Map<string, AgentRow>;
  transcripts: Map<string, Transcript>; // every subagent's own conversation, for watching it
  inbox: Map<string, string[]>; // messages typed while agents work, by agent id ("main")
  abort: AbortController | null;
  planAbort: AbortController; // background plans run on while the main agent is free; Esc stops them through this
  planSeq: number;
  plans: Set<string>;
  viewing: string | null; // the subagent watched; null: the main agent
  selected: number;
  history: string[];
  draft: string; // what was typed in this tab when you switched away
  warned: string; // the last task warned about naming another repository
  unread: boolean; // something happened while another tab was shown
  autoAllowed: number;
  closed: boolean;
};

type Approval = { chat: Chat; req: PermissionRequest; resolve: (a: Answer) => void };

const working = (c: Chat) => c.running || c.plans.size > 0;
const titleOf = (task: string) => oneLine(task).slice(0, 60);

// The one-glance state of a task, for its tab and the task list.
function chatState(c: Chat, asking: boolean, frame: number): { icon: string; color: string; label: string } {
  if (asking) return { icon: "?", color: "yellow", label: "needs you" };
  if (c.running) return { icon: SPIN[frame], color: ACCENT, label: "working" };
  if (c.plans.size) return { icon: SPIN[frame], color: ACCENT, label: "agents" };
  if (c.state === "error") return { icon: "✗", color: "red", label: "failed" };
  if (c.state === "stopped") return { icon: "■", color: "gray", label: "stopped" };
  if (c.state === "done") return { icon: "✓", color: "green", label: "done" };
  return { icon: "·", color: "gray", label: c.items.length ? "idle" : "new" };
}

const elapsed = (c: Chat) => (c.started ? clock((working(c) ? Date.now() : (c.ended ?? Date.now())) - c.started) : "");
const tokensOf = (c: Chat) => c.session.usage.input + c.session.usage.output;

// Exactly w columns: cut with an ellipsis or padded. Every cell of the tab bar and the task table goes through
// this, so columns line up whatever the titles, folders and models are.
const fit = (s: string, w: number, right = false): string => {
  if (w <= 0) return "";
  const t = s.length > w ? `${s.slice(0, Math.max(0, w - 1))}…` : s;
  return right ? t.padStart(w) : t.padEnd(w);
};

// Tabs of equal width on one line, and under them a rule that is bright under the shown tab (like browser tabs).
// With more tabs than fit, the ones around the shown tab are drawn and the rest counted at the edges.
function TabBar({ chats, current, frame, asking, width }: { chats: Chat[]; current: Chat; frame: number; asking: Set<Chat>; width: number }) {
  const hint = " ^O tasks  ^N new ";
  const avail = Math.max(12, width - hint.length - 2);
  const MIN = 14;
  const fits = Math.max(1, Math.min(chats.length, Math.floor(avail / MIN)));
  const at = chats.indexOf(current);
  const from = Math.max(0, Math.min(at - Math.floor(fits / 2), chats.length - fits));
  const shown = chats.slice(from, from + fits);
  const before = from;
  const after = chats.length - from - fits;
  const edge = (n: number) => (n ? `+${n} ` : "");
  const tabW = Math.min(32, Math.floor((avail - edge(before).length - edge(after).length) / shown.length));
  const used = edge(before).length + tabW * shown.length + edge(after).length;
  const tabs = shown.map((c) => {
    const i = chats.indexOf(c);
    const st = chatState(c, asking.has(c), frame);
    const on = c === current;
    const mark = c.unread && !on ? " •" : "";
    const title = fit(`${c.title || "new task"}`, tabW - 7 - mark.length);
    const bg = on ? "#1b3f47" : undefined;
    return h(Text, { key: c.n },
      h(Text, { backgroundColor: bg, color: on ? ACCENT : "gray", bold: on }, ` ${i + 1} `),
      h(Text, { backgroundColor: bg, color: st.color }, st.icon),
      h(Text, { backgroundColor: bg, bold: on || c.unread, color: asking.has(c) ? "yellow" : on ? "white" : undefined, dimColor: !on && !c.unread && !asking.has(c) }, ` ${title}`),
      h(Text, { backgroundColor: bg, color: ACCENT }, mark),
      h(Text, { backgroundColor: bg }, " "),
      h(Text, { color: "gray" }, "│"));
  });
  const rule = shown.map((c) => h(Text, { key: c.n, color: c === current ? ACCENT : "gray", dimColor: c !== current }, (c === current ? "━" : "─").repeat(tabW)));
  return h(Box, { flexDirection: "column", flexShrink: 0, paddingX: 1 },
    h(Box, null,
      h(Text, { dimColor: true }, edge(before)),
      ...tabs,
      h(Text, { dimColor: true }, edge(after)),
      h(Box, { flexGrow: 1 }),
      h(Text, null, h(Text, { color: ACCENT, bold: true }, " ^O"), h(Text, { dimColor: true }, " tasks  "), h(Text, { color: ACCENT, bold: true }, "^N"), h(Text, { dimColor: true }, " new "))),
    h(Text, null,
      h(Text, { color: "gray", dimColor: true }, "─".repeat(edge(before).length)),
      ...rule,
      h(Text, { color: "gray", dimColor: true }, "─".repeat(Math.max(0, width - 2 - used)))));
}

// "openrouter:deepseek/deepseek-chat-v3" -> "deepseek-chat-v3": the model's own name; the status bar has the full one.
const shortModel = (spec: string) => spec.slice(spec.indexOf(":") + 1).split("/").pop() || spec;

type Column = { key: string; title: string; width: number; right?: boolean; drop: number }; // drop: lower goes first when narrow

// Every task in one table: status, task, folder, model, agents, time, tokens. Fixed column widths, numbers on the
// right, the chosen row highlighted across its full width, each task's latest step under its name.
function TaskList({ chats, current, sel, frame, asking, confirm, width }: { chats: Chat[]; current: Chat; sel: number; frame: number; asking: Set<Chat>; confirm: number | null; width: number }) {
  const states = chats.map((c) => chatState(c, asking.has(c), frame));
  const count = (...labels: string[]) => states.filter((s) => labels.includes(s.label)).length;
  const GAP = 2;
  const all: Column[] = [
    { key: "n", title: "#", width: 3, right: true, drop: 9 },
    { key: "status", title: "STATUS", width: 12, drop: 9 },
    { key: "task", title: "TASK", width: 0, drop: 9 },
    { key: "folder", title: "FOLDER", width: 14, drop: 2 },
    { key: "model", title: "MODEL", width: 18, drop: 1 },
    { key: "agents", title: "AGENTS", width: 6, right: true, drop: 3 },
    { key: "time", title: "TIME", width: 6, right: true, drop: 5 },
    { key: "tokens", title: "TOKENS", width: 7, right: true, drop: 4 },
  ];
  const inner = width - 4; // paddingX and the selection bar
  let cols = all;
  const taskWidth = (cs: Column[]) => inner - cs.reduce((n, c) => n + c.width, 0) - GAP * (cs.length - 1);
  while (taskWidth(cols) < 24 && cols.some((c) => c.drop < 9)) {
    const lowest = Math.min(...cols.map((c) => c.drop));
    cols = cols.filter((c) => c.drop !== lowest);
  }
  cols = cols.map((c) => (c.key === "task" ? { ...c, width: Math.max(10, taskWidth(cols)) } : c));
  const taskAt = cols.slice(0, cols.findIndex((c) => c.key === "task")).reduce((n, c) => n + c.width + GAP, 0);

  const cell = (c: Chat, i: number, key: string): [string, Record<string, unknown>] => {
    const st = states[i];
    const agents = [...c.agents.values()].filter((r) => r.status === "running").length;
    switch (key) {
      case "n": return [`${i + 1}`, { bold: true }];
      case "status": return [`${st.icon} ${st.label}`, { color: st.color }];
      case "task": return [`${c.title || "new task"}${c.unread && c !== current ? " •" : ""}`, { bold: c === current || c.unread }];
      case "folder": return [basename(c.root), { dimColor: true }];
      case "model": return [shortModel(c.model), { dimColor: true }];
      case "agents": return [agents ? String(agents) : "–", { color: agents ? ACCENT : "gray" }];
      case "time": return [elapsed(c) || "–", { dimColor: true }];
      default: return [tokensOf(c) ? k(tokensOf(c)) : "–", { dimColor: true }];
    }
  };
  const SEL_BG = "#1b3f47";
  const row = (c: Chat, i: number) => {
    const on = i === sel;
    return h(Box, { key: c.n },
      h(Text, { color: ACCENT }, on ? "▌" : " "),
      h(Text, null, ...cols.flatMap((col, j) => {
        const [text, style] = cell(c, i, col.key);
        return [
          h(Text, { key: col.key, ...style, ...(on && { backgroundColor: SEL_BG, dimColor: false }) }, fit(text, col.width, col.right)),
          j < cols.length - 1 ? h(Text, { key: `${col.key}-g`, backgroundColor: on ? SEL_BG : undefined }, " ".repeat(GAP)) : null,
        ];
      })));
  };
  const keys: [string, string][] = [["↑↓", "move"], ["enter", "open"], ["n", "new"], ["s", "stop"], ["x", "close"], ["1-9", "jump"], ["esc", "back"]];
  const chip = (n: number, text: string, color: string) => (n ? h(Text, { color }, `   ${text.replace("#", String(n))}`) : null);

  return h(Box, { flexDirection: "column", flexGrow: 1, paddingX: 1 },
    h(Box, { marginBottom: 1 },
      h(Text, { backgroundColor: ACCENT, color: "black", bold: true }, " TASKS "),
      h(Text, { dimColor: true }, `   ${chats.length} open`),
      chip(count("working", "agents"), `${SPIN[frame]} # working`, ACCENT),
      chip(count("needs you"), "? # need you", "yellow"),
      chip(count("done"), "✓ # done", "green"),
      chip(count("failed"), "✗ # failed", "red"),
      chip(count("stopped"), "■ # stopped", "gray")),
    h(Box, null,
      h(Text, null, " "),
      h(Text, { bold: true, dimColor: true }, cols.map((col) => fit(col.title, col.width, col.right)).join(" ".repeat(GAP)))),
    h(Text, { color: "gray", dimColor: true }, "─".repeat(Math.max(0, width - 2))),
    ...chats.flatMap((c, i) => {
      const last = c.running ? oneLine(c.activeTool) || `thinking · step ${c.step}` : lastLine(c);
      return [
        row(c, i),
        last ? h(Box, { key: `${c.n}-l` }, h(Text, { dimColor: true }, " ".repeat(1 + taskAt) + fit(`└ ${last}`, Math.max(10, inner - taskAt)))) : null,
      ];
    }),
    h(Box, { flexGrow: 1 }),
    confirm !== null
      ? h(Text, { color: "yellow" }, `Task ${chats.findIndex((c) => c.n === confirm) + 1} is still working. Press x again to stop and close it.`)
      : null,
    h(Text, { color: "gray", dimColor: true }, "─".repeat(Math.max(0, width - 2))),
    h(Text, null, ...keys.flatMap(([key, what]) => [h(Text, { key, color: ACCENT, bold: true }, ` ${key}`), h(Text, { key: `${key}-d`, dimColor: true }, ` ${what}  `)])));
}

function lastLine(c: Chat): string {
  const it = [...c.items].reverse().find((x) => x.kind !== "help");
  if (!it) return "";
  return it.kind === "tool" ? `${it.ok ? "✓" : "✗"} ${it.name} ${it.target}` : oneLine(it.text).slice(0, 200);
}

function App({ start }: { start: string }) {
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [cfg, setCfg] = useState(loadConfig); // lazy: read once, not on every render
  const cfgRef = useRef(cfg);
  cfgRef.current = cfg;
  // The permission mode lives here, not in the config file: only the user's /mode changes it, so an agent
  // that rewrites the config (or runs `tiny mode auto` some other way) cannot widen its own permissions.
  const modeRef = useRef(cfg.permissionMode);
  // "always" answers hold for every task until you quit.
  const [granted] = useState(() => new Set<string>());
  // Permission prompts queue up: tasks and their subagents may ask at the same time; each gets its own answer.
  const approvals = useRef<Approval[]>([]);
  const [, setTick] = useState(0);
  const bump = () => setTick((t) => t + 1);
  const [frame, setFrame] = useState(0);

  const seq = useRef(0);
  const makeChat = (root: string, c = cfgRef.current): Chat => {
    const n = ++seq.current;
    const chat: Chat = {
      n, tag: `t${n}`, title: "", root, model: c.model, session: sessionFor(root, c), gate: null as unknown as Gate,
      items: [], live: "", activeTool: "", step: 0, running: false, state: "idle", agents: new Map(), transcripts: new Map(),
      inbox: new Map(), abort: null, planAbort: new AbortController(), planSeq: 0, plans: new Set(), viewing: null, selected: 0,
      history: loadHistory(root), draft: "", warned: "", unread: false, autoAllowed: 0, closed: false,
    };
    chat.gate = createGate({
      mode: () => modeRef.current,
      granted,
      ask: (req) =>
        new Promise<Answer>((resolve) => {
          if (chat.closed || (chat.abort?.signal.aborted && !chat.plans.size)) return resolve("deny");
          approvals.current.push({ chat, req, resolve });
          bump();
        }),
      onAutoAllow: () => void chat.autoAllowed++, // counted in the status bar, not listed: auto mode means "don't bother me"
    });
    return chat;
  };
  const [chats] = useState<Chat[]>(() => [makeChat(start)]); // mutated in place; the tick redraws
  const [curN, setCurN] = useState(chats[0].n);
  const chat = chats.find((c) => c.n === curN) ?? chats[0];
  const current = useRef(chat);
  current.current = chat;

  const [input, setInput] = useState("");
  const [prompt, setPrompt] = useState<Prompt>({ kind: "input" });
  const [commandBusy, setCommandBusy] = useState(false); // a slash command is running (it may ask for a key)
  const [scroll, setScroll] = useState(0); // lines hidden below the bottom edge (0 = following the newest)
  const [hist, setHist] = useState(-1); // how far back ↑ has gone; -1: not browsing history
  const draft = useRef(""); // what was typed before ↑, restored by ↓
  const [inputKey, setInputKey] = useState(0); // remounts the input so the cursor lands at the end of recalled text
  const [pick, setPick] = useState(0); // highlighted completion
  const [overview, setOverview] = useState(false); // the task list
  const [sel, setSel] = useState(0);
  const [confirmClose, setConfirmClose] = useState<number | null>(null);
  const quitArmed = useRef(0); // Ctrl+C with tasks running elsewhere: a second press within 2 s quits
  const setText = (v: string) => {
    setInput(v);
    setInputKey((n) => n + 1);
    setPick(0);
  };
  const viewport = useRef<DOMElement>(null);
  const content = useRef<DOMElement>(null);
  const maxScroll = useRef(0);

  const busy = chat.running || commandBusy;
  // Typing a command: what it can complete to (commands are refused while this tab's agent works, so none then).
  const suggestions = prompt.kind === "input" && !busy && !overview
    ? completions(input, Object.keys(allProviders(cfg)), savedModels(cfg), cachedModels).slice(0, 6)
    : [];

  // One timer while anything runs in any tab: spins the spinners and redraws streamed text at ~12 fps, not per token.
  const anyWorking = chats.some(working);
  useEffect(() => {
    if (!anyWorking) return;
    const t = setInterval(() => setFrame((f) => (f + 1) % SPIN.length), 80);
    return () => clearInterval(t);
  }, [anyWorking]);

  useEffect(() => {
    const onWheel = (dir: number) => setScroll((s) => Math.max(0, Math.min(s + dir * 3, maxScroll.current)));
    wheel.on("wheel", onWheel);
    return () => void wheel.off("wheel", onWheel);
  }, []);

  const add = (c: Chat, item: NewItem) => {
    c.items.push({ ...item, id: nextId++ } as Item);
    if (c !== current.current) c.unread = true;
    bump();
  };
  const flushLive = (c: Chat) => {
    if (c.live.trim()) add(c, { kind: "assistant", text: c.live.trim() });
    c.live = "";
  };
  const queue = (c: Chat, id: string, text: string) => c.inbox.set(id, [...(c.inbox.get(id) ?? []), text]);
  const take = (c: Chat, id: string) => {
    const m = c.inbox.get(id) ?? [];
    c.inbox.delete(id);
    return m;
  };

  // Deny what a task is still asking: it stopped, or nothing of it runs any more.
  const denyFor = (c: Chat) => {
    approvals.current = approvals.current.filter((a) => (a.chat === c ? (a.resolve("deny"), false) : true));
    bump();
  };
  const stopChat = (c: Chat) => {
    c.abort?.abort();
    c.planAbort.abort(); // background plans too
    c.planAbort = new AbortController();
    denyFor(c);
  };

  // --- tabs ---
  const show = (c: Chat) => {
    if (c === current.current) return;
    current.current.draft = input;
    c.unread = false;
    current.current = c;
    setCurN(c.n);
    setText(c.draft);
    setHist(-1);
    setScroll(0);
  };
  const openChat = (root = current.current.root) => {
    const c = makeChat(root);
    chats.push(c);
    show(c);
    return c;
  };
  const closeChat = (c: Chat) => {
    stopChat(c);
    c.closed = true;
    const i = chats.indexOf(c);
    if (i < 0) return;
    chats.splice(i, 1);
    if (!chats.length) chats.push(makeChat(c.root));
    if (c === current.current) {
      const next = chats[Math.min(i, chats.length - 1)];
      current.current = next;
      next.unread = false;
      setCurN(next.n);
      setText(next.draft);
      setScroll(0);
    }
    setSel((s) => Math.min(s, chats.length - 1));
    bump();
  };
  const quit = () => {
    chats.forEach(stopChat);
    exit();
  };

  useInput((ch, key) => {
    if (key.ctrl && ch === "o") {
      setOverview((o) => !o);
      setSel(Math.max(0, chats.indexOf(current.current)));
      setConfirmClose(null);
      return;
    }
    if (overview) {
      const target = chats[sel];
      if (key.escape) return setOverview(false);
      if (key.upArrow) return setSel((s) => (s - 1 + chats.length) % chats.length), setConfirmClose(null);
      if (key.downArrow) return setSel((s) => (s + 1) % chats.length), setConfirmClose(null);
      if (/^[1-9]$/.test(ch) && chats[Number(ch) - 1]) return show(chats[Number(ch) - 1]), setOverview(false);
      if (key.return && target) return show(target), setOverview(false);
      if (ch === "n" || (key.ctrl && ch === "n")) return openChat(), setOverview(false);
      if (ch === "s" && target) return stopChat(target);
      if (ch === "x" && target) {
        if (working(target) && confirmClose !== target.n) return setConfirmClose(target.n);
        setConfirmClose(null);
        return closeChat(target);
      }
      if (key.ctrl && ch === "c") return quit();
      return;
    }
    // Tabs: work everywhere, also while an agent asks for permission.
    if (key.ctrl && ch === "n") return void openChat();
    if (key.meta && /^[1-9]$/.test(ch)) return void (chats[Number(ch) - 1] && show(chats[Number(ch) - 1]));
    if ((key.meta || key.ctrl) && (key.leftArrow || key.rightArrow) && chats.length > 1) {
      const i = chats.indexOf(current.current);
      return show(chats[(i + (key.leftArrow ? -1 : 1) + chats.length) % chats.length]);
    }
    // Only the shown task's prompt takes keys: what you type in one tab must never answer another tab's question.
    const first = approvals.current.find((a) => a.chat === current.current);
    if (first) {
      const answer: Answer | null = ch === "y" ? "once" : ch === "a" ? "always" : ch === "n" ? "deny" : null;
      if (key.escape || (key.ctrl && ch === "c")) return stopChat(first.chat);
      if (!answer) return;
      approvals.current.splice(approvals.current.indexOf(first), 1);
      first.resolve(answer);
      bump();
      return;
    }
    const c = current.current;
    const active = [...c.agents.values()].filter((r) => r.status === "running").length;
    if (prompt.kind === "input") {
      if (suggestions.length && (key.upArrow || key.downArrow)) return setPick((i) => (i + (key.upArrow ? -1 : 1) + suggestions.length) % suggestions.length);
      if (suggestions.length && key.tab) return setText(suggestions[pick].value);
      // ↑/↓ browse what you typed before; with agents running and nothing typed they select an agent instead.
      const agentsFirst = active > 0 && !input && hist === -1;
      if ((key.upArrow || key.downArrow) && !agentsFirst && !input.includes("\n")) { // multi-line text: the editor moves between its lines
        if (key.upArrow ? hist >= c.history.length - 1 : hist === -1) return;
        if (key.upArrow && hist === -1) draft.current = input;
        const next = hist + (key.upArrow ? 1 : -1);
        setHist(next);
        return setText(next === -1 ? draft.current : c.history[c.history.length - 1 - next]);
      }
    }
    const page = Math.max(1, rows - 6);
    if (key.pageUp) setScroll((s) => Math.min(s + page, maxScroll.current));
    if (key.pageDown) setScroll((s) => Math.max(0, s - page));
    if (key.upArrow && active) c.selected = (c.selected - 1 + active) % active;
    if (key.downArrow && active) c.selected = (c.selected + 1) % active;
    if ((key.upArrow || key.downArrow) && active) bump();
    if (key.escape && c.viewing) {
      c.viewing = null; // back to the main agent; Esc again stops the work
      setScroll(0);
      return bump();
    }
    if (key.escape && working(c)) stopChat(c);
    if (key.ctrl && ch === "c") {
      if (working(c)) return stopChat(c); // a hung slash command never traps you
      const others = chats.filter(working).length;
      if (!others || Date.now() - quitArmed.current < 2000) return quit();
      quitArmed.current = Date.now();
      add(c, { kind: "notice", text: `${others} task(s) still working in other tabs. Ctrl+C again to stop them and quit.` });
    }
  });

  async function runTask(c: Chat, task: string) {
    if (c.closed) return;
    if (c.running) return queue(c, "main", task);
    const conf = { ...cfgRef.current, permissionMode: modeRef.current };
    let model;
    try {
      model = resolveModel(conf, c.model);
    } catch (e) {
      return add(c, { kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
    c.abort = new AbortController();
    if (!c.plans.size) {
      c.agents.clear(); // nothing in the background: start with a clean panel
      c.transcripts.clear();
      c.viewing = null;
      c.selected = 0;
    }
    if (!c.title) c.title = titleOf(task);
    c.running = true;
    c.step = 1;
    c.started = Date.now();
    c.ended = undefined;
    bump();
    let outcome: Chat["state"] = "done";
    await runTurn({
      ...model,
      cfg: conf,
      session: c.session,
      task,
      gate: c.gate,
      signal: c.abort.signal,
      team: c.tag,
      inbox: (id) => take(c, id),
      background: backgroundFor(c),
      onEvent: (e) => {
        if (e.type === "text") c.live += e.delta;
        else if (e.type === "tool_start") {
          flushLive(c);
          c.activeTool = summarizeTool(e.name, e.args, "").target;
        } else if (e.type === "tool_end") {
          c.activeTool = "";
          c.step++;
          add(c, { kind: "tool", ...summarizeTool(e.name, e.args, e.result) });
        } else if (e.type === "subagent") record(c, e.id, e.role, e.event);
        else if (e.type === "agent") {
          const prev = c.agents.get(e.id);
          const started = prev?.started ?? (e.status === "running" ? Date.now() : undefined);
          const ended = ["done", "failed", "skipped"].includes(e.status) ? (prev?.ended ?? Date.now()) : undefined;
          c.agents.set(e.id, { ...prev, ...e, started, ended });
        } else if (e.type === "notice") {
          flushLive(c);
          add(c, { kind: "notice", text: e.text });
        } else if (e.type === "done") {
          flushLive(c);
          outcome = e.stoppedBy === "model" ? "done" : e.stoppedBy === "aborted" ? "stopped" : "error";
          if (e.stoppedBy !== "model") add(c, { kind: e.stoppedBy === "error" ? "error" : "notice", text: e.text });
          if (e.changes.length) add(c, { kind: "info", text: `changed  ${changesText(e.changes)}` });
        }
      },
    });
    c.running = false;
    c.activeTool = "";
    c.state = outcome;
    c.ended = Date.now();
    if (c !== current.current) c.unread = true;
    if (!c.plans.size) denyFor(c);
    const leftover = c.inbox.get("main") ?? [];
    const undelivered = c.plans.size ? [] : [...c.inbox.entries()].filter(([id, m]) => id !== "main" && m.length).map(([id]) => id);
    c.inbox.delete("main");
    if (!c.plans.size) c.inbox.clear();
    if (undelivered.length) add(c, { kind: "notice", text: `Not delivered (the agent had finished): message to ${undelivered.join(", ")}` });
    bump();
    if (leftover.length) await runTask(c, leftover.join("\n")); // typed after the last step: it becomes the next task
  }

  // run_plan in the app: start, report, and hand the result to the task's main agent when the plan ends.
  const backgroundFor = (c: Chat): Background => ({
    next: () => `p${++c.planSeq}`,
    get signal() {
      return c.planAbort.signal;
    },
    start: (id, _steps, result) => {
      c.plans.add(id);
      bump();
      result.then((r) => planDone(c, id, r), (e) => planDone(c, id, `Plan crashed: ${e instanceof Error ? e.message : String(e)}`));
    },
  });

  function planDone(c: Chat, id: string, result: string) {
    c.plans.delete(id);
    for (const key of [...c.agents.keys()]) if (key.startsWith(`${c.tag}/${id}/`)) c.agents.delete(key); // only active agents stay
    if (!working(c)) denyFor(c);
    if (c.closed) return;
    add(c, { kind: "notice", text: `Plan ${id} finished: ${result.split("\n")[0]}` });
    const message = `[Plan ${id} finished]\n${result}\nReport the outcome to the user briefly, or plan what is left.`;
    if (c.running) queue(c, "main", message);
    else void runTask(c, message);
  }

  // A subagent's events become its own transcript, in the same shape as the main conversation.
  function record(c: Chat, id: string, role: string, e: AgentEvent) {
    const t = c.transcripts.get(id) ?? { role, items: [], live: "" };
    c.transcripts.set(id, t);
    const push = (item: NewItem) => {
      t.items.push({ ...item, id: nextId++ } as Item);
      if (t.items.length > MAX_RENDERED) t.items.splice(0, t.items.length - MAX_RENDERED);
    };
    const flush = () => {
      if (t.live.trim()) push({ kind: "assistant", text: t.live.trim() });
      t.live = "";
    };
    if (e.type === "text") t.live += e.delta;
    else if (e.type === "tool_end") {
      flush();
      push({ kind: "tool", ...summarizeTool(e.name, e.args, e.result) });
    } else if (e.type === "notice") {
      flush();
      if (/ started$/.test(e.text)) {
        t.role = role;
        push({ kind: "info", text: `── ${role} ──` });
      } else push({ kind: "notice", text: e.text });
    } else if (e.type === "done") {
      flush();
      if (e.stoppedBy !== "model") push({ kind: "notice", text: e.text });
    }
  }

  // Tab commands work at any time, even while this tab's agent runs. Returns false for other lines.
  function tabCommand(c: Chat, cmd: string): boolean {
    const [word, ...rest] = cmd.split(/\s+/);
    const arg = rest.join(" ").trim();
    if (word === "quit" || word === "exit") return quit(), true;
    if (word === "tasks") return setOverview(true), setSel(Math.max(0, chats.indexOf(c))), true;
    if (word === "new") {
      const fresh = openChat(c.root);
      if (arg) {
        add(fresh, { kind: "user", text: arg });
        void runTask(fresh, arg);
      }
      return true;
    }
    if (word === "tab") {
      const target = chats[Number(arg) - 1];
      if (target) show(target);
      else add(c, { kind: "notice", text: `No task ${arg || "?"}. Open tasks: 1-${chats.length} (/tasks lists them).` });
      return true;
    }
    if (word === "close") {
      const target = arg ? chats[Number(arg) - 1] : c;
      if (!target) add(c, { kind: "notice", text: `No task ${arg}. Open tasks: 1-${chats.length}.` });
      else closeChat(target);
      return true;
    }
    return false;
  }

  async function submit(value: string) {
    const c = current.current;
    if (prompt.kind === "secret") {
      prompt.resolve(value);
      setPrompt({ kind: "input" });
      setInput("");
      return;
    }
    let line = value.trim();
    // Enter on a highlighted completion takes it, unless what is typed is already a whole command ("/model").
    const typedWord = /^\/(\S+)$/.exec(line)?.[1];
    const choice = suggestions[pick];
    if (choice && !(typedWord && COMMAND_NAMES.includes(typedWord))) {
      if (/[ :]$/.test(choice.value)) return setText(choice.value); // still needs an argument
      line = choice.value;
    }
    setText("");
    setHist(-1);
    c.history = addHistory(c.root, c.history, line);
    setScroll(0);
    const active = [...c.agents.values()].filter((r) => r.status === "running");
    if (!line) {
      if (active.length && !c.viewing) c.viewing = active[Math.min(c.selected, active.length - 1)].id; // enter: watch it
      return bump();
    }
    // Watching a running subagent: what you type goes to it, before its next step.
    if (c.viewing && c.agents.get(c.viewing)?.status === "running") {
      queue(c, c.viewing, line);
      c.transcripts.get(c.viewing)?.items.push({ id: nextId++, kind: "user", text: `${line}   (sent)` });
      return bump();
    }
    const command = asCommand(line);
    if (command !== null && tabCommand(c, command.trim())) return;
    if (busy) {
      // The main agent is mid-turn: the message reaches it before its next step.
      if (command !== null) return add(c, { kind: "notice", text: `${commandBusy ? "A command is still running." : "Commands wait until this tab's agent finishes its turn (Esc stops it)."} /new opens another task meanwhile.` });
      if (!c.running) return;
      queue(c, "main", line);
      add(c, { kind: "user", text: `${line}   (sent to the running agent)` });
      return;
    }
    if (command === null) {
      add(c, { kind: "user", text: line });
      // The task is about another repository: say so once; sending it again runs it from here anyway.
      const repo = namedRepo(c.root, line);
      if (repo && c.warned !== line) {
        c.warned = line;
        return add(c, { kind: "notice", text: `This task is about ${repo}, outside this project. Type /cd ${repo} first (or /new then /cd for a separate task): then permissions, memory and tiny map cover that repository. Send the task again to run it from here anyway.` });
      }
      return runTask(c, line);
    }
    const cmd = command.trim();
    if (cmd === "cd" || cmd.startsWith("cd ")) {
      const dir = resolve(c.root, toNative(cmd.slice(2).trim().replace(/^["']|["']$/g, "") || homedir()));
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return add(c, { kind: "notice", text: `No such folder: ${dir}` });
      if (working(c)) return add(c, { kind: "notice", text: "Agents are still working in this tab: wait for them, or Esc to stop them, then /cd. Or /new for another task." });
      c.root = dir;
      c.history = loadHistory(dir);
      c.session = sessionFor(dir, cfgRef.current);
      c.agents.clear();
      return add(c, { kind: "info", text: `Now working in ${dir} (new conversation).` });
    }
    if (cmd === "clear") {
      if (working(c)) return add(c, { kind: "notice", text: "Agents are still working in this tab: Esc stops them first." });
      c.session = sessionFor(c.root, cfgRef.current);
      c.agents.clear();
      c.items = [];
      c.title = "";
      c.state = "idle";
      c.started = undefined;
      return bump();
    }
    add(c, { kind: "user", text: line });
    setCommandBusy(true);
    const out = await runCommand(cmd, (label) => new Promise((resolve) => setPrompt({ kind: "secret", label, resolve })), "tui", c.root);
    add(c, { kind: cmd === "help" || cmd === "" ? "help" : "info", text: out });
    const fresh = loadConfig();
    const mode = /^mode\s+(ask|auto|deny)\b/.exec(cmd);
    if (mode) modeRef.current = mode[1] as typeof modeRef.current;
    if (/^agents (on|off)/.test(cmd) && !working(c)) c.session = sessionFor(c.root, fresh); // the role changes the system prompt
    if (/^model\s+\S/.test(cmd) && out.startsWith("Model set")) c.model = fresh.model; // this tab and new ones; running tabs keep theirs
    setCfg({ ...fresh, permissionMode: modeRef.current });
    setCommandBusy(false);
  }

  // Measure after each frame: how far up can we scroll?
  useEffect(() => {
    if (!viewport.current || !content.current) return;
    maxScroll.current = Math.max(0, measureElement(content.current).height - measureElement(viewport.current).height);
    if (scroll > maxScroll.current) setScroll(maxScroll.current);
  });

  const asking = new Set(approvals.current.map((a) => a.chat));
  const pending = approvals.current.find((a) => a.chat === chat);
  const waitingElsewhere = chats.filter((c) => c !== chat && asking.has(c)).map((c) => chats.indexOf(c) + 1);
  const agentRows = [...chat.agents.values()];
  const watched = chat.viewing ? chat.transcripts.get(chat.viewing) : undefined;
  const watchedRow = chat.viewing ? chat.agents.get(chat.viewing) : undefined;
  const shown = watched ? watched.items : chat.items;
  // Scrolled up: three times the distance, so a high estimate can never stop the scroll short of the oldest item.
  const visible = windowItems(shown, columns, rows * 2 + scroll * 3 + 20);
  const liveText = watched ? watched.live : chat.live;
  // The viewport takes the space left over and clips; the content is pinned to its bottom and shifted down by
  // `scroll` lines to reveal older text. Input and status bar can never be pushed off screen.
  const conversation = overview
    ? h(TaskList, { chats, current: chat, sel, frame, asking, confirm: confirmClose, width: columns })
    : chat.items.length === 0 && !working(chat)
    ? h(Welcome, { tabs: chats.length })
    : h(Box, { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "column" },
        chat.viewing
          ? h(Box, { paddingX: 1 },
              h(Text, { backgroundColor: ACCENT, color: "black", bold: true }, ` ${watchedRow?.name ?? chat.viewing.split("/").pop()} `),
              h(Text, { color: STRATEGY[watchedRow?.strategy ?? ""] ?? "gray" }, ` ${watchedRow?.strategy ?? ""}`),
              h(Text, { dimColor: true }, ` · ${watched?.role ?? ""}${watchedRow && watchedRow.status !== "running" ? ` · ${watchedRow.status}` : ""}`),
              h(Box, { flexGrow: 1 }),
              h(Text, { dimColor: true }, "esc: back to main"))
          : null,
        h(Box, { ref: viewport, flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "column", justifyContent: "flex-end", overflow: "hidden", paddingX: 1 },
          h(Box, { ref: content, flexShrink: 0, flexDirection: "column", marginBottom: -scroll },
            ...visible.map((it) => h(ItemView, { key: it.id, it })),
            liveText ? h(Box, { marginTop: 1, marginLeft: 2 }, markdown(liveText)) : null,
            chat.running && !chat.viewing
              ? h(Box, { marginTop: 1, marginLeft: 2 },
                  h(Text, { color: ACCENT }, `${SPIN[frame]} `),
                  h(Text, { dimColor: true, wrap: "truncate-end" }, oneLine(chat.activeTool) || `thinking · step ${chat.step}`),
                  h(Text, { dimColor: true }, "   esc to stop"))
              : null)));

  const bottom =
    pending
      ? h(ApprovalBox, { req: pending.req, more: approvals.current.filter((a) => a.chat === chat).length - 1 })
      : overview
      ? null
      : h(Box, { flexDirection: "column" },
          h(Text, { color: prompt.kind === "secret" ? "yellow" : "gray", dimColor: prompt.kind !== "secret" }, "─".repeat(Math.max(0, columns))),
          h(Box, { paddingX: 1 },
            h(Text, { color: prompt.kind === "secret" ? "yellow" : ACCENT, bold: true }, prompt.kind === "secret" ? `${prompt.label}` : "› "),
            h(Editor, {
              key: `${chat.n}-${inputKey}`, root: chat.root,
              value: input, onChange: (v: string) => { setInput(v); setPick(0); setHist(-1); }, onSubmit: submit,
              onNotice: (text: string) => add(chat, { kind: "notice", text }),
              mask: prompt.kind === "secret" ? "•" : undefined,
              placeholder: prompt.kind === "secret" ? "" : chat.viewing ? `Message ${watchedRow?.name ?? "this agent"}…` : chat.running ? "Type to message the agent, Esc to stop, Ctrl+N for another task" : chat.plans.size ? "Agents are working in the background. Ask anything, Esc stops them" : "Type a task or /help",
            })),
          ...suggestions.map((s, i) => h(Text, { key: s.value, color: i === pick ? ACCENT : undefined, dimColor: i !== pick }, `   ${s.hint}`)),
          suggestions.length ? h(Text, { dimColor: true }, "   tab or enter to complete · ↑↓ choose") : null);

  const usage = chat.session.usage;
  const tokens = usage.input + usage.output ? `${k(usage.input + usage.output)} tokens${usage.cached ? ` · ${Math.round((usage.cached / usage.input) * 100)}% cached` : ""}` : "";
  const elsewhere = chats.filter((c) => c !== chat && working(c)).length;
  const status = h(Box, { paddingX: 1 },
    h(Text, { dimColor: true }, `${basename(chat.root)} · ${chat.model} · ${cfg.permissionMode}${chat.autoAllowed ? ` (${chat.autoAllowed} allowed)` : ""}${cfg.orchestrate ? " · agents" : ""}`),
    elsewhere && chats.length > 1 ? h(Text, { color: ACCENT }, `  ${elsewhere} more working`) : null,
    waitingElsewhere.length ? h(Text, { color: "yellow", bold: true }, `  task ${waitingElsewhere.join(", ")} needs you (Alt+${waitingElsewhere[0]})`) : null,
    h(Box, { flexGrow: 1 }),
    h(Text, { dimColor: true }, scroll ? `↓ ${scroll} lines below · scroll down or PgDn` : tokens));

  return h(Box, { flexDirection: "column", width: columns, height: rows },
    chats.length > 1 && !overview ? h(TabBar, { chats, current: chat, frame, asking, width: columns }) : null,
    conversation,
    !overview && agentRows.some((r) => r.status === "running") ? h(AgentPanel, { rows: agentRows, frame, selected: chat.selected, viewing: chat.viewing }) : null,
    bottom,
    status);
}

const MOUSE_ON = "\x1b[?1000h\x1b[?1006h"; // report wheel and clicks, SGR encoding
const MOUSE_OFF = "\x1b[?1000l\x1b[?1006l";

// Full screen has no terminal scrollback, so the app scrolls itself. Mouse reports are taken out of the input
// stream before Ink sees it (they would otherwise land in the text box as "[<64;12;5M").
function mouseInput(source: NodeJS.ReadStream): NodeJS.ReadStream {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: (on: boolean) => (source.setRawMode?.(on), input),
    ref: () => (source.ref?.(), input),
    unref: () => (source.unref?.(), input),
  });
  const decoder = new StringDecoder("utf8"); // a long paste arrives in chunks that can split a multi-byte character
  let held = ""; // the start of a mouse report cut off at the end of a chunk
  source.on("data", (d: Buffer | string) => {
    const text = held + (typeof d === "string" ? d : decoder.write(d));
    held = /\x1b\[<[\d;]*$/.exec(text)?.[0] ?? "";
    const rest = text.slice(0, text.length - held.length).replace(/\x1b\[<(\d+);\d+;\d+[Mm]/g, (_, b) => {
      if (b === "64") wheel.emit("wheel", 1);
      else if (b === "65") wheel.emit("wheel", -1);
      return "";
    });
    if (rest) input.write(rest);
  });
  return input as unknown as NodeJS.ReadStream;
}

export function startTui(root: string, io: Parameters<typeof render>[1] = {}) {
  const o = io as { stdin?: NodeJS.ReadStream; stdout?: NodeJS.WriteStream };
  const stdout = o.stdout ?? process.stdout;
  const app = render(h(App, { start: root }), { exitOnCtrlC: false, alternateScreen: true, ...(io as object), stdin: mouseInput(o.stdin ?? process.stdin) });
  if (stdout.isTTY) {
    stdout.write(MOUSE_ON);
    const off = () => stdout.write(MOUSE_OFF);
    app.waitUntilExit().then(off, off);
    if (stdout === process.stdout) {
      process.on("exit", off);
      // Quitting stops every task; a request or a shell that does not end at once must not keep the terminal.
      app.waitUntilExit().then(() => setTimeout(() => process.exit(process.exitCode ?? 0), 1500).unref());
    }
  }
  return app;
}
