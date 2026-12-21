import assert from "node:assert/strict";
import { appendFileSync, existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeClient, scriptedGate, tempDir } from "./helpers.ts";
import { boardSummary, claim, record, release, updatesFor } from "../src/memory/board.ts";
import { edit } from "../src/tools/edit.ts";
import { runAgent, type AgentEvent } from "../src/core/agent.ts";
import { newSession } from "../src/core/session.ts";
import { WORKER_TOOLS } from "../src/tools/index.ts";
import { projectDir } from "../src/paths.ts";
import { addNote, noteIndex } from "../src/memory/notes.ts";

const A = { pid: process.pid, agent: "s1", goal: "add the endpoint" };
const B = { pid: process.pid, agent: "s2", goal: "fix the page" };
const DEAD = { pid: 999_999, agent: "main" }; // no such process

test("a file one agent is changing is blocked for the others until it is released", async () => {
  const root = tempDir("board");
  const gate = scriptedGate("deny").gate;
  assert.match(await edit.run({ path: "api.js", old_text: "", new_text: "x\n" }, { root, gate, who: A }), /Created/);
  const blocked = await edit.run({ path: "api.js", old_text: "x", new_text: "y" }, { root, gate, who: B });
  assert.match(blocked, /^Blocked: api\.js is being changed by s1 · add the endpoint/);
  assert.match(await edit.run({ path: "api.js", old_text: "x", new_text: "z" }, { root, gate, who: A }), /Edited/); // the owner may continue
  release(root, A);
  assert.match(await edit.run({ path: "api.js", old_text: "z", new_text: "w" }, { root, gate, who: B }), /Edited/);
});

test("claims of a process that is gone do not block anyone", () => {
  const root = tempDir("board-dead");
  assert.equal(claim(root, "a.js", DEAD), null);
  assert.equal(claim(root, "a.js", A), null);
  assert.match(String(claim(root, "a.js", B)), /being changed by s1/);
});

test("the board tells an agent what others are doing and did, not its own work", () => {
  const root = tempDir("board-summary");
  claim(root, "web/page.html", B);
  record(root, B, "edit", "web/page.html +3 −1");
  record(root, A, "edit", "api.js +5 −0");
  record(root, B, "msg", "I am also touching web/styles.css");
  const forA = boardSummary(root, A);
  assert.match(forA, /changing right now \(do not edit them\):\n- web\/page\.html: s2 · fix the page/);
  assert.match(forA, /s2 · fix the page: changed web\/page\.html \+3 −1/);
  assert.match(forA, /says "I am also touching web\/styles\.css"/);
  assert.doesNotMatch(forA, /api\.js/);
  assert.equal(updatesFor(root, B, 0).split("\n").length, 1); // B only hears about A's edit
});

test("a running agent hears other agents' changes between its steps", async () => {
  const root = tempDir("board-inbox");
  const session = newSession(root);
  session.messages.push({ role: "user", content: "go" });
  const events: AgentEvent[] = [];
  let step = 0;
  await runAgent({
    client: fakeClient([{ calls: [{ name: "bash", args: { command: "echo one" } }] }, { text: "done" }]),
    model: "m", session, tools: WORKER_TOOLS, maxIterations: 5, compactAt: 1e9, gate: scriptedGate("deny").gate, who: A,
    onEvent: (e) => {
      events.push(e);
      if (e.type === "tool_end" && step++ === 0) record(root, B, "msg", "heads up: renaming utils.js");
    },
  });
  const update = session.messages.find((m) => m.role === "user" && String(m.content).startsWith("[Update from other agents"));
  assert.match(String(update?.content), /s2 · fix the page: says "heads up: renaming utils\.js"/);
  assert.ok(events.some((e) => e.type === "notice" && /Other agents: 1 update/.test(e.text)));
});

test("an orchestrator does not hear its own subagents, only other sessions", () => {
  const root = tempDir("board-own");
  const main = { pid: process.pid, agent: "main", ownProcess: false as const };
  record(root, A, "edit", "api.js +1 −0"); // own subagent
  record(root, { pid: 424242, agent: "main" }, "edit", "other.js +2 −0"); // another session
  const news = updatesFor(root, main, 0);
  assert.doesNotMatch(news, /api\.js/);
  assert.match(news, /other\.js/);
});

test("the activity log stays small: read from its tail, rotated when big, and the newest entry is never lost", () => {
  const root = tempDir("board-rotate");
  record(root, A, "edit", "first.ts");
  appendFileSync(join(projectDir(root), "board", "log.jsonl"), `${"x".repeat(1100 << 10)}\n`); // a log past the rotation size
  record(root, A, "edit", "newest.ts");
  assert.ok(existsSync(join(projectDir(root), "board", "log.old.jsonl")));
  assert.match(updatesFor(root, B, 0), /newest\.ts/);
});

test("the notes index lists the newest notes first, so a cut index keeps them", () => {
  const root = tempDir("notes-order");
  addNote(root, "aaa old fact", "old");
  utimesSync(join(projectDir(root), "notes", "aaa-old-fact.md"), new Date(2020, 0, 1), new Date(2020, 0, 1));
  addNote(root, "zzz new fact", "new");
  assert.match(noteIndex(root), /^- zzz-new-fact[^]*aaa-old-fact/);
  addNote(root, "s2: a goal\nwith a newline", "body");
  assert.match(noteIndex(root), /s2-a-goal-with-a-newline \(\d{4}-\d\d-\d\d\): s2: a goal with a newline — body/);
});

test("project rules: the nearest AGENTS.md (or CLAUDE.md) up to the git root, capped", async () => {
  const { projectRules } = await import("../src/memory/notes.ts");
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const repo = tempDir("rules");
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, "pkg", "a"), { recursive: true });
  assert.equal(projectRules(join(repo, "pkg", "a")), "");
  writeFileSync(join(repo, "CLAUDE.md"), "Use pnpm.");
  assert.match(projectRules(join(repo, "pkg", "a")), /CLAUDE\.md\):\nUse pnpm\./);
  writeFileSync(join(repo, "pkg", "AGENTS.md"), "Run `npm test` before you finish.\n" + "x".repeat(5000));
  const rules = projectRules(join(repo, "pkg", "a"));
  assert.match(rules, /^Project instructions \(.*AGENTS\.md\):\nRun `npm test`/);
  assert.ok(rules.length < 4200);
});

test("two tasks of the app (one process) block each other's files and hear each other; a task's own subagents are not news", () => {
  const root = tempDir("board-tasks");
  const t1 = { pid: process.pid, agent: "main", team: "t1" };
  const t2 = { pid: process.pid, agent: "main", team: "t2" };
  const t1sub = { pid: process.pid, agent: "t1/p1/s1", team: "t1", goal: "write the api" };
  assert.equal(claim(root, "api.js", t1), null);
  assert.match(String(claim(root, "api.js", t2)), /main of task t1/); // same pid, same agent name, other task
  release(root, t1);
  assert.equal(claim(root, "api.js", t2), null);
  record(root, t1sub, "edit", "api.js +3 −0");
  record(root, t2, "edit", "page.js +1 −0");
  const forT1 = updatesFor(root, t1, 0);
  assert.doesNotMatch(forT1, /api\.js/); // its own subagent
  assert.match(forT1, /page\.js/); // the other task
  assert.match(updatesFor(root, t2, 0), /api\.js/);
});
