import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { routedClient, scriptedGate, tempDir } from "./helpers.ts";
import type { AgentEvent } from "../src/core/agent.ts";
import { parseSteps, patchChanges, TEST_FILE } from "../src/core/orchestrator.ts";
import { namedRepo, runTurn, sessionFor } from "../src/core/run.ts";
import { mkdirSync } from "node:fs";
import { loadConfig } from "../src/config.ts";
import { memoryContext } from "../src/memory/notes.ts";

const plan = (steps: object[]) => ({ calls: [{ name: "run_plan", args: { steps } }] });
const edit = (path: string, text: string) => ({ calls: [{ name: "edit", args: { path, old_text: "", new_text: text } }] });
const sh = (command: string) => ({ calls: [{ name: "bash", args: { command } }] });

async function turn(root: string, client: never, task = "do it") {
  const cfg = { ...loadConfig(), orchestrate: true };
  const session = sessionFor(root, cfg);
  const events: AgentEvent[] = [];
  await runTurn({ cfg, client, model: "m", session, task, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e) });
  const done = events.at(-1) as Extract<AgentEvent, { type: "done" }>;
  const planResult = events.find((e) => e.type === "tool_end" && e.name === "run_plan") as Extract<AgentEvent, { type: "tool_end" }> | undefined;
  return { events, done, planResult: planResult?.result ?? "", session };
}

test("parseSteps validates ids, strategies and dependencies", () => {
  assert.match(String(parseSteps([])), /non-empty/);
  assert.match(String(parseSteps([{ id: "a", goal: "" }])), /no goal/);
  assert.match(String(parseSteps([{ id: "a", goal: "x" }, { id: "a", goal: "y" }])), /duplicate/);
  assert.match(String(parseSteps([{ id: "a", goal: "x", deps: ["zz"] }])), /unknown dependencies: a -> zz/);
  assert.deepEqual(parseSteps([{ goal: "x", strategy: "weird" }]), [{ id: "s1", goal: "x", strategy: "solo", deps: [], check: undefined }]);
});

test("solo: a worker does the step, the check passes, notes and status are written, files reach the ledger", async () => {
  const root = tempDir("orch-solo");
  const client = routedClient((role, n) =>
    role === "orchestrator"
      ? n === 0 ? plan([{ id: "s1", goal: "create done.txt containing ok", strategy: "solo", check: "grep -q ok done.txt" }]) : { text: "All done." }
      : n === 0 ? edit("done.txt", "ok\n") : n === 1 ? sh("cat done.txt") : { text: "Created done.txt; cat shows ok." },
  );
  const { done, planResult, events } = await turn(root, client);
  assert.match(planResult, /^1\/1 steps done\.\n✓ s1 \[solo\] done · files: done\.txt/);
  assert.equal(done.text, "All done.");
  assert.deepEqual(done.changes, [{ path: "done.txt", added: 1, removed: 0 }]);
  assert.equal(events.filter((e) => e.type === "notice" && /not verified/.test(e.text)).length, 0); // steps verified themselves
  assert.ok(events.some((e) => e.type === "agent" && e.id === "s1" && e.status === "running" && /edit done\.txt/.test(e.activity ?? "")));
  assert.match(memoryContext(root), /✓ s1 \[solo\][^]*s1-create-done-txt[^]*Created done\.txt/);
});

test("solo retries once with the check failure, then reports failure; dependants are skipped", async () => {
  const root = tempDir("orch-fail");
  let workerTasks: string[] = [];
  const client = routedClient((role, n, body) => {
    if (role === "orchestrator") return n === 0 ? plan([{ id: "a", goal: "make check pass", strategy: "solo", check: "test -f never.txt" }, { id: "b", goal: "after a", strategy: "solo", deps: ["a"] }]) : { text: "Blocked." };
    if (n === 0) workerTasks.push(String(body.messages[1].content));
    return { text: "I think it is done." };
  });
  const { planResult } = await turn(root, client);
  assert.match(planResult, /^0\/2 steps done/);
  assert.match(planResult, /✗ a \[solo\] failed/);
  assert.match(planResult, /- b \[solo\] skipped/);
  assert.equal(workerTasks.length, 2);
  assert.match(workerTasks[1], /previous attempt was not accepted:\nCheck `test -f never.txt` failed/);
});

test("pair: reviewer asks for a fix, the coder applies it, the reviewer approves", async () => {
  const root = tempDir("orch-pair");
  let reviews = 0;
  const client = routedClient((role, n, body) => {
    if (role === "orchestrator") return n === 0 ? plan([{ id: "p", goal: "write greet.txt saying Hello", strategy: "pair", check: "test -f greet.txt" }]) : { text: "Done." };
    if (role === "reviewer") {
      if (n > 0) return { text: "noop" };
      reviews++;
      return { text: reviews === 1 ? "It says hello in lowercase.\nVERDICT: CHANGES: capitalise Hello" : "Looks right.\nVERDICT: APPROVE" };
    }
    const task = String(body.messages[1].content);
    if (task.includes("capitalise Hello")) return n === 0 ? { calls: [{ name: "edit", args: { path: "greet.txt", old_text: "hello", new_text: "Hello" } }] } : n === 1 ? sh("cat greet.txt") : { text: "Fixed the capital." };
    return n === 0 ? edit("greet.txt", "hello\n") : n === 1 ? sh("cat greet.txt") : { text: "Wrote greet.txt." };
  });
  const { planResult } = await turn(root, client);
  assert.match(planResult, /1\/1 steps done[^]*approved in round 2/);
  assert.equal(readFileSync(join(root, "greet.txt"), "utf8"), "Hello\n");
  assert.equal(reviews, 2);
});

test("vote: three attempts in worktrees, the smallest passing patch lands in the real tree", async () => {
  const root = tempDir("orch-vote");
  spawnSync("git", ["init", "-q"], { cwd: root });
  writeFileSync(join(root, "README.md"), "x\n");
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "init", "--allow-empty"], { cwd: root });
  spawnSync("git", ["add", "."], { cwd: root });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "readme"], { cwd: root });
  let attempt = 0;
  const sizes = new Map<string, number>();
  const client = routedClient((role, n, body) => {
    if (role === "orchestrator") return n === 0 ? plan([{ id: "v", goal: "create answer.txt with 42", strategy: "vote", check: "grep -q 42 answer.txt" }]) : { text: "Voted." };
    const key = String(body.messages[0].content); // each worktree has its own system prompt (own root)
    if (!sizes.has(key)) sizes.set(key, ++attempt);
    const k = sizes.get(key)!;
    const content = k === 1 ? "41\n" : k === 2 ? "42 is the answer, long version\n" : "42\n"; // #1 fails the check, #3 is smallest
    return n === 0 ? edit("answer.txt", content) : n === 1 ? sh("cat answer.txt") : { text: `attempt ${k}` };
  });
  const { planResult } = await turn(root, client);
  assert.match(planResult, /1\/1 steps done[^]*2\/3 attempts passed/);
  assert.equal(readFileSync(join(root, "answer.txt"), "utf8").replace(/\r/g, ""), "42\n"); // git applies the patch with the user's own eol settings
  assert.equal(spawnSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).stdout.trim().split("\n").length, 1); // cleaned up
});

test("patchChanges counts lines per file", () => {
  const p = "diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@\n-a\n+b\n+c\ndiff --git a/y b/y\n+++ b/y\n+z\n";
  assert.deepEqual(patchChanges(p), [{ path: "x.txt", added: 2, removed: 1 }, { path: "y", added: 1, removed: 0 }]);
  assert.ok(!existsSync(join(tempDir("none"), "x")));
});

test("vote recognises test files, so it prefers attempts that left them alone", () => {
  for (const p of ["test.js", "test/a.js", "src/__tests__/x.ts", "lib/user.test.ts", "a_spec.rb", "tests/b.py"]) assert.ok(TEST_FILE.test(p), p);
  for (const p of ["src/testing.ts", "lib/contest.js", "latest.js", "spec.md.bak/x"]) assert.ok(!TEST_FILE.test(p), p);
});

test("vote works when the project is a subfolder of a git repo", async () => {
  const repo = tempDir("orch-vote-sub");
  const root = join(repo, "app");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("node", ["-e", "require('fs').mkdirSync('app');require('fs').writeFileSync('app/a.txt','a\\n')"], { cwd: repo });
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: repo });
  const client = routedClient((role, n) =>
    role === "orchestrator"
      ? n === 0 ? plan([{ id: "v", goal: "create b.txt with 7", strategy: "vote", check: "grep -q 7 b.txt" }]) : { text: "ok" }
      : n === 0 ? edit("b.txt", "7\n") : { text: "made b.txt" },
  );
  const { planResult, done } = await turn(root, client);
  assert.match(planResult, /1\/1 steps done/);
  assert.equal(readFileSync(join(root, "b.txt"), "utf8").replace(/\r/g, ""), "7\n");
  assert.ok(!existsSync(join(repo, "b.txt")));
  assert.deepEqual(done.changes.map((c) => c.path), ["b.txt"]);
});

test("background plans: run_plan returns at once, the plan reports when done, the main agent is never blocked", async () => {
  const root = tempDir("orch-bg");
  const started: string[] = [];
  let finished: Promise<string> | undefined;
  const bg = { next: () => "p1", signal: new AbortController().signal, start: (id: string, _s: unknown, p: Promise<string>) => { started.push(id); finished = p; } };
  const client = routedClient((role, n) =>
    role === "orchestrator"
      ? n === 0 ? plan([{ id: "s1", goal: "create x.txt", strategy: "solo", check: "test -f x.txt" }]) : { text: "Started it." }
      : n === 0 ? edit("x.txt", "1\n") : n === 1 ? sh("cat x.txt") : { text: "made x.txt" },
  );
  const cfg = { ...loadConfig(), orchestrate: true };
  const session = sessionFor(root, cfg);
  const events: AgentEvent[] = [];
  const t = Date.now();
  await runTurn({ cfg, client, model: "m", session, task: "go", gate: scriptedGate("deny").gate, background: bg, onEvent: (e) => events.push(e) });
  const planTool = events.find((e) => e.type === "tool_end" && e.name === "run_plan") as Extract<AgentEvent, { type: "tool_end" }>;
  assert.match(planTool.result, /^Started plan p1 in the background: s1/);
  assert.ok(events.some((e) => e.type === "done" && e.text === "Started it.")); // main turn ended without waiting (runTurn returned)
  assert.deepEqual(started, ["p1"]);
  assert.match(await finished!, /^1\/1 steps done/);
  assert.ok(events.some((e) => e.type === "agent" && e.id === "p1/s1" && e.name === "s1")); // unique key, short name
  assert.ok(Date.now() - t < 10_000);
});

test("a check that needs permission says so instead of blaming the code", async () => {
  const root = tempDir("orch-denied-check");
  const client = routedClient((role, n) =>
    role === "orchestrator"
      ? n === 0 ? plan([{ id: "s1", goal: "create y.txt", strategy: "solo", check: "node -e \"process.exit(0)\"" }]) : { text: "ok" }
      : n === 0 ? edit("y.txt", "1\n") : n === 1 ? sh("cat y.txt") : { text: "made y.txt" },
  );
  const { planResult } = await turn(root, client);
  assert.match(planResult, /check command was not allowed to run[^]*code may be fine/);
});

test("a step that pushed is never retried, even when its check fails", async () => {
  const root = tempDir("no-retry");
  let workers = 0;
  const client = routedClient((role, n, body) => {
    if (role === "orchestrator") return n === 0 ? plan([{ id: "rel", goal: "commit and push", strategy: "solo", check: "test -f never.txt" }]) : { text: "Reported." };
    if (n === 0) workers++;
    return n === 0 ? sh("git push nowhere 2>/dev/null; true") : { text: "Pushed." };
  });
  const cfg = { ...loadConfig(), orchestrate: true };
  const session = sessionFor(root, cfg);
  const events: AgentEvent[] = [];
  await runTurn({ cfg, client, model: "m", session, task: "release", gate: scriptedGate("auto").gate, onEvent: (e) => events.push(e) });
  const result = (events.find((e) => e.type === "tool_end" && e.name === "run_plan") as any).result;
  assert.equal(workers, 1);
  assert.match(result, /0\/1 steps done[^]*Not retried: the attempt ran `git push nowhere/);
});

test("the main agent can edit itself; tasks about another repository are noticed", () => {
  const cfg = { ...loadConfig(), orchestrate: true };
  assert.match(sessionFor(tempDir("main"), cfg).messages[0].content as string, /Change files only with the edit tool[^]*orchestrator/);
  const here = tempDir("here");
  const other = tempDir("other");
  mkdirSync(join(other, ".git"));
  assert.equal(namedRepo(here, `bump the version in ${other}.`), other);
  assert.equal(namedRepo(here, `bump the version in "${other}"`), other);
  assert.equal(namedRepo(here, "bump the version in src/app.ts"), undefined); // inside: fine
  assert.equal(namedRepo(here, `read notes from ${tempDir("plain")}`), undefined); // not a repository
});

for (const [maxAgents, expected] of [[0, 5], [2, 2]]) test(`subagents at once: ${maxAgents ? `at most ${maxAgents}, the others wait their turn` : "no limit by default, all start together"}`, async () => {
  const root = tempDir("orch-slots");
  let now = 0;
  let peak = 0;
  const inner = routedClient((role, n) =>
    role === "orchestrator"
      ? n === 0 ? plan(["a", "b", "c", "d", "e"].map((id) => ({ id, goal: `create ${id}.txt`, strategy: "solo", check: `test -f ${id}.txt` }))) : { text: "all done" }
      : n === 0 ? { calls: [{ name: "edit", args: { path: "", old_text: "", new_text: "1\n" } }] } : { text: "made it" },
  ) as any;
  // Every worker writes its own file (the goal names it); count requests in flight from workers.
  const client = {
    chat: { completions: { create: async (body: any) => {
      const worker = !String(body.messages[0]?.content ?? "").includes("orchestrator");
      if (worker) {
        now++;
        peak = Math.max(peak, now);
        await new Promise((r) => setTimeout(r, 40));
        now--;
        const goal = /create (\w)\.txt/.exec(String(body.messages[1]?.content ?? ""))?.[1];
        if (body.messages.filter((m: any) => m.role === "assistant").length === 0 && goal)
          return (async function* () { yield { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${goal}`, function: { name: "edit", arguments: JSON.stringify({ path: `${goal}.txt`, old_text: "", new_text: "1\n" }) } }] } }] }; })();
      }
      return inner.chat.completions.create(body);
    } } },
  } as never;
  const cfg = { ...loadConfig(), orchestrate: true, maxAgents };
  const events: AgentEvent[] = [];
  await runTurn({ cfg, client, model: "m", session: sessionFor(root, cfg), task: "go", gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e) });
  const result = (events.find((e) => e.type === "tool_end" && e.name === "run_plan") as Extract<AgentEvent, { type: "tool_end" }>).result;
  assert.match(result, /^5\/5 steps done/);
  assert.equal(peak, expected);
  assert.equal(events.some((e) => e.type === "agent" && /waiting for a free agent/.test(e.activity ?? "")), maxAgents > 0);
});
