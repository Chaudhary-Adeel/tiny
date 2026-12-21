// Coordination between agents and sessions working in the same project (several terminals, parallel subagents).
// Kept outside the project: ~/.tiny-harness/projects/<name-hash>/board/
//   claims/<hash>.json  a file an agent is changing right now: { path, pid, agent, goal, since }
//   log.jsonl           who changed what, and messages agents post for each other
// A claim belongs to a live process; when that process is gone the claim is void. Claims end with the agent's run.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectDir } from "../paths.ts";

// ownProcess false: ignore every agent of this process (an orchestrator and its own subagents, tiny run).
// team: ignore only this process's agents of the same team (one task of the app and its subagents; other tasks are news).
export type Who = { pid: number; agent: string; goal?: string; ownProcess?: false; team?: string };
type Claim = Who & { path: string; since: number };
type Entry = { t: number; pid: number; agent: string; goal?: string; kind: "edit" | "msg"; text: string };

const RECENT_MS = 15 * 60_000; // activity older than this is not news
const TAIL = 64 << 10; // bytes of the log read per step: far more than 15 minutes of activity
const ROTATE = 1 << 20; // past this the log moves to log.old.jsonl, so it never grows without bound

const dir = (root: string, sub = "") => {
  const d = join(projectDir(root), "board", sub);
  mkdirSync(d, { recursive: true });
  return d;
};
const key = (path: string) => createHash("sha1").update(path.replace(/\\/g, "/").toLowerCase()).digest("hex").slice(0, 16);
const same = (a: Who, b: Who) => a.pid === b.pid && a.agent === b.agent && a.team === b.team; // each app task has its own "main"
const mine = (e: Who, who: Who) =>
  same(e, who) || (e.pid === who.pid && (who.ownProcess === false || (who.team !== undefined && e.team === who.team)));
const name = (w: Who) =>
  `${w.agent}${w.team && w.agent === "main" ? ` of task ${w.team}` : ""}${w.pid === process.pid ? "" : ` (session ${w.pid})`}${w.goal ? ` · ${w.goal.slice(0, 60)}` : ""}`;

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Claim a file before changing it. Returns null when it is yours, or who holds it. */
export function claim(root: string, path: string, who: Who): string | null {
  const file = join(dir(root, "claims"), `${key(path)}.json`);
  for (let tries = 0; tries < 3; tries++) {
    const held = readJson<Claim>(file);
    if (held && same(held, who)) return null;
    if (held && alive(held.pid)) {
      const mins = Math.max(1, Math.round((Date.now() - held.since) / 60_000));
      return `${path} is being changed by ${name(held)}, for ${mins} min`;
    }
    if (held || existsSync(file)) rmSync(file, { force: true }); // a dead process's claim, or a half-written one
    try {
      writeFileSync(file, JSON.stringify({ ...who, path, since: Date.now() }), { flag: "wx" }); // create-only: two agents cannot both win
      return null;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; // someone else got there first: look again
    }
  }
  return null; // shortcut: still contended after 3 tries (a claim file being rewritten); let the edit through rather than block forever
}

export function release(root: string, who: Who): void {
  const d = dir(root, "claims");
  for (const f of readdirSync(d)) {
    const c = readJson<Claim>(join(d, f));
    if (!c || same(c, who)) rmSync(join(d, f), { force: true });
  }
}

export function record(root: string, who: Who, kind: Entry["kind"], text: string): void {
  const file = join(dir(root), "log.jsonl");
  try {
    if (statSync(file).size > ROTATE) renameSync(file, join(dir(root), "log.old.jsonl")); // atomic: this append starts a new file
  } catch {} // no log yet, or another agent rotated it first
  appendFileSync(file, JSON.stringify({ t: Date.now(), ...who, kind, text }) + "\n");
}

// Read only the end of the log: this runs before every step of every agent, for days.
function entries(root: string, since: number): Entry[] {
  const file = join(dir(root), "log.jsonl");
  if (!existsSync(file)) return [];
  const fd = openSync(file, "r");
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - TAIL);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift(); // a partial first line
    return lines.filter(Boolean).map(safe).filter((e): e is Entry => !!e && e.t > since);
  } finally {
    closeSync(fd);
  }
}
const safe = (l: string): Entry | null => {
  try {
    return JSON.parse(l) as Entry;
  } catch {
    return null;
  }
};

const line = (e: Entry) => `- ${new Date(e.t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })} ${name(e)}: ${e.kind === "msg" ? `says "${e.text}"` : `changed ${e.text}`}`;

/** What others did since `since` (for a running agent between steps). Empty when nothing happened. */
export function updatesFor(root: string, who: Who, since: number): string {
  return entries(root, since).filter((e) => !mine(e, who)).map(line).join("\n");
}

/** Who is changing what right now, and recent activity: given to an agent when it starts, and by `tiny who`. */
export function boardSummary(root: string, who?: Who): string {
  const d = dir(root, "claims");
  const claims = readdirSync(d).map((f) => readJson<Claim>(join(d, f))).filter((c): c is Claim => !!c && alive(c.pid) && (!who || !mine(c, who)));
  const recent = entries(root, Date.now() - RECENT_MS).filter((e) => !who || !mine(e, who)).slice(-12);
  if (!claims.length && !recent.length) return "";
  return [
    claims.length && `Files other agents are changing right now (do not edit them):\n${claims.map((c) => `- ${c.path}: ${name(c)}`).join("\n")}`,
    recent.length && `Recent activity by other agents:\n${recent.map(line).join("\n")}`,
  ].filter(Boolean).join("\n\n");
}
