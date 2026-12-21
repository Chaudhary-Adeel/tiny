// Full-screen terminal app (alternate screen, like vim): header, conversation, input, status bar.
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
import { allProviders, loadConfig, resolveModel } from "../config.ts";
import type { AgentEvent, Change } from "../core/agent.ts";
import type { Background } from "../core/orchestrator.ts";
import { namedRepo, runTurn, sessionFor } from "../core/run.ts";
import type { Session, Usage } from "../core/session.ts";
import { toNative } from "../safety/analyze.ts";
import { createGate, type Answer, type PermissionRequest } from "../safety/permissions.ts";
import { SHELL } from "../tools/shell.ts";
import { summarizeTool } from "./format.ts";
import { Editor } from "./editor.ts";
import { addHistory, loadHistory } from "./history.ts";
import { markdown } from "./markdown.ts";

const PKG = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string; author: string; homepage: string };
const ACCENT = "#00ffff"; // cyan, not blue: blue is for strategy names in the agent panel
const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const MAX_RENDERED = 200; // items laid out per frame; keeps long sessions fast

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

function Welcome() {
  return h(Box, { flexGrow: 1, flexDirection: "column", alignItems: "center", justifyContent: "center" },
    h(Text, { backgroundColor: ACCENT, color: "black", bold: true }, ` Tiny Harness (v${PKG.version}) · ${PKG.author} `),
    h(Text, { bold: true }, "What are we building today?"),
    h(Text, { dimColor: true }, "Describe a change, or type /help"),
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

function App({ start }: { start: string }) {
  const [root, setRoot] = useState(start); // /cd changes it
  const { exit } = useApp();
  const { columns, rows } = useWindowSize();
  const [items, setItems] = useState<Item[]>([]);
  const [live, setLive] = useState("");
  const [activeTool, setActiveTool] = useState("");
  const [input, setInput] = useState("");
  const [prompt, setPrompt] = useState<Prompt>({ kind: "input" });
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState(0);
  const [frame, setFrame] = useState(0);
  const [scroll, setScroll] = useState(0); // lines hidden below the bottom edge (0 = following the newest)
  const warned = useRef(""); // the last task warned about naming another repository
  const [history, setHistory] = useState(() => loadHistory(start));
  const [hist, setHist] = useState(-1); // how far back ↑ has gone; -1: not browsing history
  const draft = useRef(""); // what was typed before ↑, restored by ↓
  const [inputKey, setInputKey] = useState(0); // remounts the input so the cursor lands at the end of recalled text
  const [pick, setPick] = useState(0); // highlighted completion
  const setText = (v: string) => {
    setInput(v);
    setInputKey((n) => n + 1);
    setPick(0);
  };
  const viewport = useRef<DOMElement>(null);
  const content = useRef<DOMElement>(null);
  const maxScroll = useRef(0);
  const [usage, setUsage] = useState<Usage>({ input: 0, cached: 0, output: 0 });
  const [cfg, setCfg] = useState(loadConfig); // lazy: read once, not on every render
  // Typing a command: what it can complete to (commands are refused while the agent works, so none then).
  const suggestions = prompt.kind === "input" && !busy ? completions(input, Object.keys(allProviders(cfg))).slice(0, 6) : [];
  const [firstSession] = useState(() => sessionFor(root, cfg)); // lazy, like cfg
  const session = useRef<Session>(firstSession);
  // The permission mode lives here, not in the config file: only the user's /mode changes it, so an agent
  // that rewrites the config (or runs `tiny mode auto` some other way) cannot widen its own permissions.
  const modeRef = useRef(cfg.permissionMode);
  // Permission prompts queue up: parallel subagents may ask at the same time; each gets its own answer.
  const approvals = useRef<{ req: PermissionRequest; resolve: (a: Answer) => void }[]>([]);
  const [pending, setPending] = useState<PermissionRequest | null>(null);
  const syncApprovals = () => setPending(approvals.current[0]?.req ?? null);
  const denyAll = () => {
    approvals.current.splice(0).forEach((a) => a.resolve("deny"));
    syncApprovals();
  };
  const agentRunning = useRef(false);
  const agentsRef = useRef(new Map<string, AgentRow>());
  const [agents, setAgents] = useState<AgentRow[]>([]);
  const transcripts = useRef(new Map<string, Transcript>()); // every subagent's own conversation, for watching it
  const [viewing, setViewing] = useState<string | null>(null); // null: the main agent
  const [selected, setSelected] = useState(0);
  const inbox = useRef(new Map<string, string[]>()); // messages typed while agents work, by agent id ("main")
  const autoAllowed = useRef(0);
  const abort = useRef<AbortController | null>(null);
  const liveRef = useRef("");
  // Background plans: they run on while the main agent is free. Esc stops them through their own signal.
  const planAbort = useRef(new AbortController());
  const planSeq = useRef(0);
  const plansRef = useRef(new Set<string>());
  const [plans, setPlans] = useState(0);

  // One timer while anything runs: spins the spinner and pushes streamed text at ~12 fps, not per token.
  const working = busy || plans > 0;
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => {
      setFrame((f) => (f + 1) % SPIN.length);
      setLive(liveRef.current);
      setAgents([...agentsRef.current.values()]);
    }, 80);
    return () => clearInterval(t);
  }, [working]);

  useEffect(() => {
    const onWheel = (dir: number) => setScroll((s) => Math.max(0, Math.min(s + dir * 3, maxScroll.current)));
    wheel.on("wheel", onWheel);
    return () => void wheel.off("wheel", onWheel);
  }, []);

  const add = (item: NewItem) => {
    setItems((xs) => [...xs, { ...item, id: nextId++ } as Item]);

  };
  const flushLive = () => {
    if (liveRef.current.trim()) add({ kind: "assistant", text: liveRef.current.trim() });
    liveRef.current = "";
    setLive("");
  };

  // One gate per app session, so "always" answers last until you quit.
  const [gate] = useState(() =>
    createGate({
      mode: () => modeRef.current,
      ask: (req) =>
        new Promise<Answer>((resolve) => {
          if (abort.current?.signal.aborted) return resolve("deny");
          approvals.current.push({ req, resolve });
          syncApprovals();
        }),
      onAutoAllow: () => void autoAllowed.current++, // counted in the status bar, not listed: auto mode means "don't bother me"
    }),
  );

  const stopAgent = () => {
    abort.current?.abort();
    planAbort.current.abort(); // background plans too
    planAbort.current = new AbortController();
    denyAll();
  };

  useInput((ch, key) => {
    if (approvals.current.length) {
      const answer: Answer | null = ch === "y" ? "once" : ch === "a" ? "always" : ch === "n" ? "deny" : null;
      if (key.escape || (key.ctrl && ch === "c")) return stopAgent();
      if (!answer) return;
      approvals.current.shift()!.resolve(answer);
      syncApprovals();
      return;
    }
    if (prompt.kind === "input") {
      if (suggestions.length && (key.upArrow || key.downArrow)) return setPick((i) => (i + (key.upArrow ? -1 : 1) + suggestions.length) % suggestions.length);
      if (suggestions.length && key.tab) return setText(suggestions[pick].value);
      // ↑/↓ browse what you typed before; with agents running and nothing typed they select an agent instead.
      const agentsFirst = agents.some((r) => r.status === "running") && !input && hist === -1;
      if ((key.upArrow || key.downArrow) && !agentsFirst && !input.includes("\n")) { // multi-line text: the editor moves between its lines
        if (key.upArrow ? hist >= history.length - 1 : hist === -1) return;
        if (key.upArrow && hist === -1) draft.current = input;
        const next = hist + (key.upArrow ? 1 : -1);
        setHist(next);
        return setText(next === -1 ? draft.current : history[history.length - 1 - next]);
      }
    }
    const page = Math.max(1, rows - 6);
    if (key.pageUp) setScroll((s) => Math.min(s + page, maxScroll.current));
    if (key.pageDown) setScroll((s) => Math.max(0, s - page));
    const active = agents.filter((r) => r.status === "running").length;
    if (key.upArrow && active) setSelected((i) => (i - 1 + active) % active);
    if (key.downArrow && active) setSelected((i) => (i + 1) % active);
    if (key.escape && viewing) {
      setViewing(null); // back to the main agent; Esc again stops the work
      setScroll(0);
      return;
    }
    const anything = agentRunning.current || plansRef.current.size > 0;
    if (key.escape && anything) stopAgent();
    if (key.ctrl && ch === "c") anything ? stopAgent() : exit(); // a hung slash command never traps you
  });

  async function runTask(task: string) {
    if (agentRunning.current) return void inbox.current.set("main", [...(inbox.current.get("main") ?? []), task]);
    const c = { ...cfg, permissionMode: modeRef.current };
    let model;
    try {
      model = resolveModel(c);
    } catch (e) {
      return add({ kind: "error", text: e instanceof Error ? e.message : String(e) });
    }
    abort.current = new AbortController();
    if (!plansRef.current.size) {
      agentsRef.current.clear(); // nothing in the background: start with a clean panel
      transcripts.current.clear();
      setAgents([]);
      setViewing(null);
      setSelected(0);
    }
    setBusy(true);
    setStep(1);
    agentRunning.current = true;
    await runTurn({
      ...model,
      cfg: c,
      session: session.current,
      task,
      gate,
      signal: abort.current.signal,
      inbox: (id) => {
        const m = inbox.current.get(id) ?? [];
        inbox.current.delete(id);
        return m;
      },
      background,
      onEvent: (e) => {
        if (e.type === "text") liveRef.current += e.delta;
        else if (e.type === "tool_start") {
          flushLive();
          setActiveTool(summarizeTool(e.name, e.args, "").target);
        } else if (e.type === "tool_end") {
          setActiveTool("");
          setStep((n) => n + 1);
          add({ kind: "tool", ...summarizeTool(e.name, e.args, e.result) });
        } else if (e.type === "usage") setUsage(e.total);
        else if (e.type === "subagent") record(e.id, e.role, e.event);
        else if (e.type === "agent") {
          const prev = agentsRef.current.get(e.id);
          const started = prev?.started ?? (e.status === "running" ? Date.now() : undefined);
          const ended = ["done", "failed", "skipped"].includes(e.status) ? (prev?.ended ?? Date.now()) : undefined;
          agentsRef.current.set(e.id, { ...prev, ...e, started, ended });
        }
        else if (e.type === "notice") {
          flushLive();
          add({ kind: "notice", text: e.text });
        } else if (e.type === "done") {
          flushLive();
          if (e.stoppedBy !== "model") add({ kind: e.stoppedBy === "error" ? "error" : "notice", text: e.text });
          if (e.changes.length) add({ kind: "info", text: `changed  ${changesText(e.changes)}` });
        }
      },
    });
    agentRunning.current = false;
    if (!plansRef.current.size) denyAll();
    setBusy(false);
    const leftover = inbox.current.get("main") ?? [];
    const undelivered = plansRef.current.size ? [] : [...inbox.current.entries()].filter(([id, m]) => id !== "main" && m.length).map(([id]) => id);
    inbox.current.delete("main");
    if (!plansRef.current.size) inbox.current.clear();
    if (undelivered.length) add({ kind: "notice", text: `Not delivered (the agent had finished): message to ${undelivered.join(", ")}` });
    if (leftover.length) await runTask(leftover.join("\n")); // typed after the last step: it becomes the next task
  }

  // run_plan in the app: start, report, and hand the result to the main agent when the plan ends.
  const background: Background = {
    next: () => `p${++planSeq.current}`,
    get signal() {
      return planAbort.current.signal;
    },
    start: (id, _steps, result) => {
      plansRef.current.add(id);
      setPlans(plansRef.current.size);
      result.then((r) => planDone(id, r), (e) => planDone(id, `Plan crashed: ${e instanceof Error ? e.message : String(e)}`));
    },
  };

  function planDone(id: string, result: string) {
    plansRef.current.delete(id);
    setPlans(plansRef.current.size);
    for (const key of [...agentsRef.current.keys()]) if (key.startsWith(`${id}/`)) agentsRef.current.delete(key); // only active agents stay
    setAgents([...agentsRef.current.values()]);
    if (!plansRef.current.size) denyAll();
    add({ kind: "notice", text: `Plan ${id} finished: ${result.split("\n")[0]}` });
    const message = `[Plan ${id} finished]\n${result}\nReport the outcome to the user briefly, or plan what is left.`;
    if (agentRunning.current) inbox.current.set("main", [...(inbox.current.get("main") ?? []), message]);
    else void runTask(message);
  }

  // A subagent's events become its own transcript, in the same shape as the main conversation.
  function record(id: string, role: string, e: AgentEvent) {
    const t = transcripts.current.get(id) ?? { role, items: [], live: "" };
    transcripts.current.set(id, t);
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

  async function submit(value: string) {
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
    setHistory((h) => addHistory(root, h, line));
    setScroll(0);
    const active = agents.filter((r) => r.status === "running");
    if (!line) {
      if (active.length && !viewing) setViewing(active[Math.min(selected, active.length - 1)].id); // enter: watch it
      return;
    }
    // Watching a running subagent: what you type goes to it, before its next step.
    if (viewing && agentsRef.current.get(viewing)?.status === "running") {
      inbox.current.set(viewing, [...(inbox.current.get(viewing) ?? []), line]);
      transcripts.current.get(viewing)?.items.push({ id: nextId++, kind: "user", text: `${line}   (sent)` });
      return;
    }
    if (busy) {
      // The main agent is mid-turn: the message reaches it before its next step.
      if (line.startsWith("/")) return add({ kind: "notice", text: "Commands wait until the main agent finishes its turn (Esc stops it)." });
      if (!agentRunning.current) return;
      inbox.current.set("main", [...(inbox.current.get("main") ?? []), line]);
      add({ kind: "user", text: `${line}   (sent to the running agent)` });
      return;
    }
    const command = asCommand(line);
    if (command === null) {
      add({ kind: "user", text: line });
      // The task is about another repository: say so once; sending it again runs it from here anyway.
      const repo = namedRepo(root, line);
      if (repo && warned.current !== line) {
        warned.current = line;
        return add({ kind: "notice", text: `This task is about ${repo}, outside this project. Type /cd ${repo} first: then permissions, memory and tiny map cover that repository, and commands need no cd. Send the task again to run it from here anyway.` });
      }
      return runTask(line);
    }
    const cmd = command.trim();
    if (cmd === "quit" || cmd === "exit") return exit();
    if (cmd === "cd" || cmd.startsWith("cd ")) {
      const dir = resolve(root, toNative(cmd.slice(2).trim().replace(/^["']|["']$/g, "") || homedir()));
      if (!existsSync(dir) || !statSync(dir).isDirectory()) return add({ kind: "notice", text: `No such folder: ${dir}` });
      if (agents.some((r) => r.status === "running" || r.status === "waiting")) return add({ kind: "notice", text: "Agents are still working here: wait for them, or Esc to stop them, then /cd." });
      setRoot(dir);
      setHistory(loadHistory(dir));
      session.current = sessionFor(dir, cfg);
      agentsRef.current.clear();
      setAgents([]);
      setUsage(session.current.usage);
      return add({ kind: "info", text: `Now working in ${dir} (new conversation).` });
    }
    if (cmd === "clear") {
      session.current = sessionFor(root, cfg);
      agentsRef.current.clear();
      setAgents([]);
      setUsage(session.current.usage);
      setItems([]);
      return;
    }
    add({ kind: "user", text: line });
    setBusy(true);
    const out = await runCommand(cmd, (label) => new Promise((resolve) => setPrompt({ kind: "secret", label, resolve })), "tui", root);
    add({ kind: cmd === "help" || cmd === "" ? "help" : "info", text: out });
    const fresh = loadConfig();
    const mode = /^mode\s+(ask|auto|deny)\b/.exec(cmd);
    if (mode) modeRef.current = mode[1] as typeof modeRef.current;
    if (/^agents (on|off)/.test(cmd)) session.current = sessionFor(root, fresh); // the role changes the system prompt
    setCfg({ ...fresh, permissionMode: modeRef.current });
    setBusy(false);
  }

  // Measure after each frame: how far up can we scroll?
  useEffect(() => {
    if (!viewport.current || !content.current) return;
    maxScroll.current = Math.max(0, measureElement(content.current).height - measureElement(viewport.current).height);
    if (scroll > maxScroll.current) setScroll(maxScroll.current);
  });

  const watched = viewing ? transcripts.current.get(viewing) : undefined;
  const watchedRow = viewing ? agents.find((r) => r.id === viewing) : undefined;
  const shown = watched ? watched.items : items;
  const visible = shown.slice(-MAX_RENDERED);
  const liveText = watched ? watched.live : live;
  // The viewport takes the space left over and clips; the content is pinned to its bottom and shifted down by
  // `scroll` lines to reveal older text. Input and status bar can never be pushed off screen.
  const conversation = items.length === 0 && !working
    ? h(Welcome)
    : h(Box, { flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "column" },
        viewing
          ? h(Box, { paddingX: 1 },
              h(Text, { backgroundColor: ACCENT, color: "black", bold: true }, ` ${watchedRow?.name ?? viewing.split("/").pop()} `),
              h(Text, { color: STRATEGY[watchedRow?.strategy ?? ""] ?? "gray" }, ` ${watchedRow?.strategy ?? ""}`),
              h(Text, { dimColor: true }, ` · ${watched?.role ?? ""}${watchedRow && watchedRow.status !== "running" ? ` · ${watchedRow.status}` : ""}`),
              h(Box, { flexGrow: 1 }),
              h(Text, { dimColor: true }, "esc: back to main"))
          : null,
        h(Box, { ref: viewport, flexGrow: 1, flexShrink: 1, flexBasis: 0, flexDirection: "column", justifyContent: "flex-end", overflow: "hidden", paddingX: 1 },
          h(Box, { ref: content, flexShrink: 0, flexDirection: "column", marginBottom: -scroll },
            ...visible.map((it) => h(ItemView, { key: it.id, it })),
            liveText ? h(Box, { marginTop: 1, marginLeft: 2 }, markdown(liveText)) : null,
            busy && !viewing
              ? h(Box, { marginTop: 1, marginLeft: 2 },
                  h(Text, { color: ACCENT }, `${SPIN[frame]} `),
                  h(Text, { dimColor: true, wrap: "truncate-end" }, oneLine(activeTool) || `thinking · step ${step}`),
                  h(Text, { dimColor: true }, "   esc to stop"))
              : null)));

  const bottom =
    pending
      ? h(ApprovalBox, { req: pending, more: approvals.current.length - 1 })
      : h(Box, { flexDirection: "column" },
          h(Text, { color: prompt.kind === "secret" ? "yellow" : "gray", dimColor: prompt.kind !== "secret" }, "─".repeat(Math.max(0, columns))),
          h(Box, { paddingX: 1 },
            h(Text, { color: prompt.kind === "secret" ? "yellow" : ACCENT, bold: true }, prompt.kind === "secret" ? `${prompt.label}` : "› "),
            h(Editor, {
              key: inputKey, root,
              value: input, onChange: (v: string) => { setInput(v); setPick(0); setHist(-1); }, onSubmit: submit,
              onNotice: (text: string) => add({ kind: "notice", text }),
              mask: prompt.kind === "secret" ? "•" : undefined,
              placeholder: prompt.kind === "secret" ? "" : viewing ? `Message ${watchedRow?.name ?? "this agent"}…` : busy ? "Type to message the agent, Esc to stop" : plans ? "Agents are working in the background. Ask anything, Esc stops them" : "Type a task or /help",
            })),
          ...suggestions.map((s, i) => h(Text, { key: s.value, color: i === pick ? ACCENT : undefined, dimColor: i !== pick }, `   ${s.hint}`)),
          suggestions.length ? h(Text, { dimColor: true }, "   tab or enter to complete · ↑↓ choose") : null);

  const tokens = usage.input + usage.output ? `${k(usage.input + usage.output)} tokens${usage.cached ? ` · ${Math.round((usage.cached / usage.input) * 100)}% cached` : ""}` : "";
  const status = h(Box, { paddingX: 1 },
    h(Text, { dimColor: true }, `${basename(root)} · ${cfg.model} · ${cfg.permissionMode}${autoAllowed.current ? ` (${autoAllowed.current} allowed)` : ""}${cfg.orchestrate ? " · agents" : ""}`),
    h(Box, { flexGrow: 1 }),
    h(Text, { dimColor: true }, scroll ? `↓ ${scroll} lines below · scroll down or PgDn` : tokens));

  return h(Box, { flexDirection: "column", width: columns, height: rows },
    conversation,
    agents.some((r) => r.status === "running") ? h(AgentPanel, { rows: agents, frame, selected, viewing }) : null,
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
    if (stdout === process.stdout) process.on("exit", off);
  }
  return app;
}
