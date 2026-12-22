import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeClient, fakeClientFrom, scriptedGate, tempDir } from "./helpers.ts";
import { mayWrite, onlyLooks, parseArgs, runAgent, type AgentEvent } from "../src/core/agent.ts";
import { addTask, compact, newSession, restoreReasoning, trimOldest } from "../src/core/session.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { WORKER_TOOLS } from "../src/tools/index.ts";

async function run(turns: Parameters<typeof fakeClient>[0], maxIterations = 10) {
  const events: AgentEvent[] = [];
  const session = newSession(tempDir("agent"));
  session.messages.push({ role: "user", content: "go" });
  await runAgent({
    client: fakeClient(turns), model: "m", session, tools: WORKER_TOOLS, maxIterations, compactAt: 1e9,
    gate: scriptedGate("deny").gate,
    onEvent: (e) => events.push(e),
  });
  const messages = session.messages as any[];
  return { events, messages, done: events.at(-1) as Extract<AgentEvent, { type: "done" }> };
}

test("parseArgs repairs fences and trailing commas, rejects junk", () => {
  assert.deepEqual(parseArgs('```json\n{"a":1,}\n```'), { a: 1 });
  assert.match(String(parseArgs("{oops")), /not valid JSON/);
});

test("every tool call gets its result; repeats and A,B,A,B loops are blocked until a file changes", async () => {
  const a = { calls: [{ name: "bash", args: { command: "echo hi" } }] };
  const b = { calls: [{ name: "bash", args: { command: "ls" } }] };
  const write = { calls: [{ name: "edit", args: { path: "w.txt", old_text: "", new_text: "x" } }] };
  const { events, messages, done } = await run([a, b, a, b, a, write, a, { text: "done" }]);
  const results = events.flatMap((e) => (e.type === "tool_end" ? [e.result] : []));
  assert.match(results[0], /hi/);
  assert.match(results[4], /Blocked/); // third echo with nothing changed
  assert.match(results[6], /hi/); // a file changed: allowed again
  // Commands that may change files (install, generators) let a check run again; the same command back-to-back does not.
  const sh = (command: string) => ({ calls: [{ name: "bash", args: { command } }] });
  const t = sh("node -v");
  const rerun = await run([t, sh("node --version"), t, sh("npm --version"), t, t, t, { text: "done" }]);
  const r = rerun.events.flatMap((e) => (e.type === "tool_end" ? [e.result] : []));
  assert.equal(r.slice(0, 6).some((x) => /Blocked/.test(x)), false);
  assert.match(r[6], /Blocked/);
  for (const m of messages.filter((m) => m.tool_calls))
    for (const c of m.tool_calls) assert.ok(messages.some((t) => t.role === "tool" && t.tool_call_id === c.id));
  assert.equal(done.stoppedBy, "model");
});

test("verify gate: changing files then stopping gets one nudge; the ledger lists the change", async () => {
  const { events, done } = await run([
    { calls: [{ name: "edit", args: { path: "a.txt", old_text: "", new_text: "hi\n" } }] },
    { text: "all done" },                                    // claims done without checking
    { calls: [{ name: "bash", args: { command: "cat a.txt" } }] },
    { text: "verified: cat shows hi" },
  ]);
  assert.equal(events.filter((e) => e.type === "notice" && /not verified/.test(e.text)).length, 1);
  assert.equal(done.text, "verified: cat shows hi");
  assert.deepEqual(done.changes, [{ path: "a.txt", added: 1, removed: 0 }]);
});

test("reading is not verifying; running is", () => {
  for (const c of ["cat a.txt", "grep -n x src/a.ts | head -5", "cd src && ls", "git diff # check", "sed -n '1,9p' f"]) assert.equal(onlyLooks(c), true, c);
  for (const c of ["npm test", "node test.js", "cat a.txt && npm run build", "sed -i s/a/b/ f", "python app.py"]) assert.equal(onlyLooks(c), false, c);
});

test("verify gate nudges only once, and the iteration limit stops a loop", async () => {
  const stubborn = await run([{ calls: [{ name: "edit", args: { path: "b.txt", old_text: "", new_text: "x" } }] }, { text: "done" }]);
  assert.equal(stubborn.events.filter((e) => e.type === "notice" && /not verified/.test(e.text)).length, 1);
  assert.equal(stubborn.done.stoppedBy, "model");
  const loop = await run([{ calls: [{ name: "bash", args: { command: "echo x" } }] }], 2);
  assert.equal(loop.done.stoppedBy, "guardrail");
});

test("compaction stubs old tool output, keeps call/result pairs and recent results, clears the dedup memory", () => {
  const s = newSession(tempDir("compact"));
  for (let i = 0; i < 10; i++) {
    const args = i === 0 ? JSON.stringify({ path: "big.ts", old_text: "", new_text: "y".repeat(3000) }) : "{}";
    s.messages.push({ role: "assistant", content: null, tool_calls: [{ id: `t${i}`, type: "function", function: { name: i === 0 ? "edit" : "bash", arguments: args } }] });
    s.messages.push({ role: "tool", tool_call_id: `t${i}`, content: "x".repeat(5000) });
  }
  s.seen.set("cmd", "out");
  const before = s.messages.length;
  assert.equal(compact(s, 1e9), 0); // under budget: untouched
  assert.ok(compact(s, 2_500) > 0);
  const tools = s.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
  assert.equal(s.messages.length, before);
  assert.equal(tools.filter((t) => t.startsWith("[compacted")).length, 4);
  assert.equal(tools.slice(-6).every((t) => t.length === 5000), true);
  assert.equal(s.seen.size, 0);
  const firstCall = JSON.parse((s.messages[1] as any).tool_calls[0].function.arguments); // old edit arguments: stubbed, still JSON
  assert.equal(firstCall.path, "big.ts");
  assert.match(firstCall.new_text, /^\[compacted: 3000 chars\]$/);
});

test("context overflow: compact and retry the step once instead of ending the run", async () => {
  const session = newSession(tempDir("overflow"));
  session.messages.push({ role: "user", content: "go" });
  for (let i = 0; i < 8; i++) {
    session.messages.push({ role: "assistant", content: null, tool_calls: [{ id: `o${i}`, type: "function", function: { name: "bash", arguments: "{}" } }] });
    session.messages.push({ role: "tool", tool_call_id: `o${i}`, content: "z".repeat(1000) });
  }
  let calls = 0;
  const client = fakeClientFrom(() => {
    if (calls++ === 0) throw new Error("This model's maximum context length is 8192 tokens");
    return { text: "ok" };
  });
  const events: AgentEvent[] = [];
  await runAgent({ client, model: "m", session, tools: WORKER_TOOLS, maxIterations: 3, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e) });
  const done = events.at(-1) as Extract<AgentEvent, { type: "done" }>;
  assert.equal(done.text, "ok");
  assert.ok(events.some((e) => e.type === "notice" && /Context window full/.test(e.text)));
});

test("files written by bash show up in the change ledger", async () => {
  const { done } = await run([
    { calls: [{ name: "bash", args: { command: "echo temp > scratch.js" } }] },
    { calls: [{ name: "edit", args: { path: "real.txt", old_text: "", new_text: "x\n" } }] },
    { calls: [{ name: "bash", args: { command: "cat real.txt" } }] },
    { text: "done" },
  ]);
  assert.deepEqual(done.changes.map((c) => `${c.path}${c.via ? " via bash" : ""}`).sort(), ["real.txt", "scratch.js via bash"]);
});

test("compaction trusts the server's token count when it has one", () => {
  const s = newSession(tempDir("compact-usage"));
  s.messages.push({ role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "bash", arguments: "{}" } }] });
  s.messages.push({ role: "tool", tool_call_id: "a", content: "y".repeat(1000) });
  for (let i = 0; i < 6; i++) s.messages.push({ role: "tool", tool_call_id: `r${i}`, content: "recent" });
  assert.equal(compact(s, 90_000), 0); // small by estimate
  s.lastPromptTokens = 95_000; // but the server says it is big
  assert.ok(compact(s, 90_000) > 0);
  assert.equal(s.lastPromptTokens, undefined);
});

test("malformed tool JSON: the same turn is asked again with that tool forced (grammar-constrained on capable servers)", async () => {
  const requests: any[] = [];
  const session = newSession(tempDir("forced"));
  session.messages.push({ role: "user", content: "go" });
  const events: AgentEvent[] = [];
  await runAgent({
    client: fakeClient([{ calls: [{ name: "bash", args: '{"command": "echo hi"' }] }, { calls: [{ name: "bash", args: { command: "echo hi" } }] }, { text: "ok" }], requests),
    model: "m", session, tools: WORKER_TOOLS, maxIterations: 5, compactAt: 1e9, gate: scriptedGate("deny").gate,
    onEvent: (e) => events.push(e),
  });
  assert.equal(requests[0].tool_choice, undefined);
  assert.deepEqual(requests[1].tool_choice, { type: "function", function: { name: "bash" } });
  assert.ok(events.some((e) => e.type === "tool_end" && /hi/.test(e.result)));
  assert.ok(events.some((e) => e.type === "notice" && /schema enforced/.test(e.text)));
});

test("trim pass: after a checked change of 10+ lines, one review of the diff; the report survives it", async () => {
  const big = { calls: [{ name: "edit", args: { path: "big.js", old_text: "", new_text: "x\n".repeat(12) } }] };
  const check = { calls: [{ name: "bash", args: { command: "node --version" } }] };
  const { events, done } = await run([big, check, { text: "Added big.js; node ran." }, { text: "Nothing needs to go." }]);
  assert.equal(events.filter((e) => e.type === "notice" && /review its diff/.test(e.text)).length, 1);
  assert.equal(done.text, "Added big.js; node ran.\n\nNothing needs to go.");
  const docs = await run([{ calls: [{ name: "edit", args: { path: "CHANGELOG.md", old_text: "", new_text: "x\n".repeat(40) } }] }, check, { text: "done" }]);
  assert.equal(docs.events.some((e) => e.type === "notice" && /review its diff/.test(e.text)), false); // docs: nothing to trim
  const small = await run([{ calls: [{ name: "edit", args: { path: "s.txt", old_text: "", new_text: "x\n" } }] }, check, { text: "done" }]);
  assert.equal(small.events.some((e) => e.type === "notice" && /review its diff/.test(e.text)), false);
});

test("reasoning_content is sent back with its turn (DeepSeek thinking mode requires it), and only when given", async () => {
  const requests: any[] = [];
  let n = 0;
  const client = {
    baseURL: "fake://",
    chat: { completions: { create: async (body: any) => {
      requests.push(structuredClone(body));
      const first = n++ === 0;
      return (async function* () {
        if (first) {
          yield { choices: [{ delta: { reasoning_content: "need the version" } }] };
          yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "r1", function: { name: "bash", arguments: '{"command":"node --version"}' } }] } }] };
        } else yield { choices: [{ delta: { content: "done" } }] };
      })();
    } } },
  } as never;
  const session = newSession(tempDir("reasoning"));
  session.messages.push({ role: "user", content: "go" });
  await runAgent({ client, model: "m", session, tools: WORKER_TOOLS, maxIterations: 3, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: () => {} });
  const assistants = requests[1].messages.filter((m: any) => m.role === "assistant");
  assert.equal(assistants[0].reasoning_content, "need the version");
  assert.equal("reasoning_content" in (session.messages.at(-1) as object), false); // the plain final answer carries none
});

const PNG = Buffer.from("89504e470d0a1a0a", "hex"); // enough of a PNG for these tests
const hasImage = (body: any) => body.messages.some((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url"));

test("images: a task that names an image sends it; a model without vision falls back to text and goes on", async () => {
  const root = tempDir("vision");
  writeFileSync(join(root, "shot.png"), PNG);
  const session = newSession(root);
  addTask(session, "what is wrong in shot.png and ../outside.png?", "");
  const sent: boolean[] = [];
  const client = fakeClientFrom((body) => {
    sent.push(hasImage(body));
    if (hasImage(body)) throw new Error("400 This model does not support image input");
    return { text: "ok" };
  });
  const events: AgentEvent[] = [];
  await runAgent({ client, model: "m", session, tools: WORKER_TOOLS, maxIterations: 3, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e) });
  assert.deepEqual(sent, [true, false]);
  assert.equal((events.at(-1) as any).text, "ok");
  assert.ok(session.noVision);
  assert.equal((session.messages[1].content as any[]).filter((p) => p.type === "image_url").length, 0);
});

test("images: a tiny browse screenshot reaches the model as an image after the tool results", async () => {
  const root = tempDir("shot");
  writeFileSync(join(root, "page.png"), PNG);
  const requests: any[] = [];
  const session = newSession(root);
  session.messages.push({ role: "user", content: "check the page" });
  await runAgent({
    client: fakeClient([{ calls: [{ name: "bash", args: { command: "echo 'screenshot saved: page.png'" } }] }, { text: "looks fine" }], requests),
    model: "m", session, tools: WORKER_TOOLS, maxIterations: 3, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: () => {},
  });
  const msgs = session.messages as any[];
  const last = msgs.at(-2); // after the tool result, before the final answer
  assert.equal(msgs.at(-3).role, "tool");
  assert.equal(last.role, "user");
  assert.match(last.content[0].text, /page\.png/);
  assert.match(last.content[1].image_url.url, /^data:image\/png;base64,/);
});

test("a server that silently cuts the prompt is detected, and the session compacts below what it kept", async () => {
  const session = newSession(tempDir("cut"));
  session.messages.push({ role: "user", content: "go" });
  for (let i = 0; i < 8; i++) {
    session.messages.push({ role: "assistant", content: null, tool_calls: [{ id: `k${i}`, type: "function", function: { name: "bash", arguments: "{}" } }] });
    session.messages.push({ role: "tool", tool_call_id: `k${i}`, content: "q".repeat(6000) });
  }
  let n = 0;
  const client = {
    baseURL: "fake://",
    chat: { completions: { create: async () => (async function* () {
      if (n++ === 0) yield { choices: [{ delta: { tool_calls: [{ index: 0, id: "x", function: { name: "bash", arguments: '{"command":"echo hi"}' } }] } }] };
      else yield { choices: [{ delta: { content: "done" } }] };
      yield { choices: [], usage: { prompt_tokens: 4096, completion_tokens: 5 } }; // what Ollama keeps of a 12k prompt
    })() } },
  } as never;
  const events: AgentEvent[] = [];
  await runAgent({ client, model: "m", session, tools: WORKER_TOOLS, maxIterations: 3, compactAt: 90_000, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e) });
  assert.equal(session.limit, Math.floor(4096 * 0.8));
  assert.ok(events.some((e) => e.type === "notice" && /cut the prompt/.test(e.text)));
  assert.ok(events.some((e) => e.type === "notice" && /Context compacted/.test(e.text)));
});

test("compaction also shrinks old replies, old reasoning and old images, never the words of a task", () => {
  const s = newSession(tempDir("compact-all"));
  s.messages.push({ role: "user", content: [{ type: "text", text: "fix the layout" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] });
  s.messages.push({ role: "assistant", content: "r".repeat(5000), reasoning_content: "t".repeat(3000) } as any);
  for (let i = 0; i < 8; i++) {
    s.messages.push({ role: "assistant", content: null, tool_calls: [{ id: `a${i}`, type: "function", function: { name: "bash", arguments: "{}" } }] });
    s.messages.push({ role: "tool", tool_call_id: `a${i}`, content: "o".repeat(300) });
  }
  assert.ok(compact(s, 10) > 0);
  assert.deepEqual(s.messages[1].content, [{ type: "text", text: "fix the layout" }, { type: "text", text: "[image compacted]" }]);
  const reply = s.messages[2] as any;
  assert.match(reply.content, /^r{500}\[compacted: 4500 chars more\]$/);
  assert.equal(reply.reasoning_content, "[compacted: 3000 chars]");
  assert.equal(compact(s, 10), 0); // nothing left to shrink: stable, no second cache miss
});

test("shortened reasoning that a provider refuses is restored whole, and never shortened again", async () => {
  const session = newSession(tempDir("keep-reasoning"));
  session.messages.push({ role: "user", content: "go" });
  session.messages.push({ role: "assistant", content: null, reasoning_content: "w".repeat(3000), tool_calls: [{ id: "z0", type: "function", function: { name: "bash", arguments: "{}" } }] } as any);
  session.messages.push({ role: "tool", tool_call_id: "z0", content: "o".repeat(300) });
  for (let i = 1; i < 8; i++) {
    session.messages.push({ role: "assistant", content: null, tool_calls: [{ id: `z${i}`, type: "function", function: { name: "bash", arguments: "{}" } }] });
    session.messages.push({ role: "tool", tool_call_id: `z${i}`, content: "o".repeat(300) });
  }
  const shortened = (body: any) => body.messages.some((m: any) => String(m.reasoning_content ?? "").startsWith("[compacted"));
  const seen: boolean[] = [];
  const client = fakeClientFrom((body) => {
    seen.push(shortened(body));
    if (shortened(body)) throw new Error("400 Invalid reasoning_content in message 1");
    return { text: "ok" };
  });
  const events: AgentEvent[] = [];
  await runAgent({ client, model: "m", session, tools: WORKER_TOOLS, maxIterations: 3, compactAt: 10, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e) });
  assert.deepEqual(seen, [true, false]);
  assert.equal((events.at(-1) as any).text, "ok");
  assert.equal((session.messages[2] as any).reasoning_content, "w".repeat(3000));
  compact(session, 10); // still over budget: everything else may shrink, the reasoning may not
  assert.equal((session.messages[2] as any).reasoning_content, "w".repeat(3000));
  assert.equal(restoreReasoning(session), 0); // nothing left to restore: an unrelated reasoning error is not retried forever
});

test("no step limit: a stuck run is nudged at 40 steps and stopped as stuck at 80", async () => {
  const session = newSession(tempDir("stuck"));
  session.messages.push({ role: "user", content: "go" });
  let n = 0;
  const events: AgentEvent[] = [];
  await runAgent({
    client: fakeClientFrom(() => ({ calls: [{ name: "bash", args: { command: `echo ${n++}` } }] })),
    model: "m", session, tools: WORKER_TOOLS, maxIterations: 0, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e),
  });
  const done = events.at(-1) as Extract<AgentEvent, { type: "done" }>;
  assert.equal(done.stoppedBy, "guardrail");
  assert.match(done.text, /^Stuck/);
  assert.equal(events.filter((e) => e.type === "notice" && /nudged/.test(e.text)).length, 1);
});

test("a rate limit waits and retries the step instead of ending the run", async () => {
  const session = newSession(tempDir("retry"));
  session.messages.push({ role: "user", content: "go" });
  let calls = 0;
  const events: AgentEvent[] = [];
  await runAgent({
    client: fakeClientFrom(() => {
      if (calls++ === 0) throw Object.assign(new Error("429 rate limit"), { status: 429 });
      return { text: "ok" };
    }),
    model: "m", session, tools: WORKER_TOOLS, maxIterations: 0, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e),
  });
  assert.equal((events.at(-1) as any).text, "ok");
  assert.ok(events.some((e) => e.type === "notice" && /retrying in/.test(e.text)));
});

test("trimOldest drops the oldest steps, keeps the task, never splits a call from its result", () => {
  const s = newSession(tempDir("trim"));
  s.messages.push({ role: "user", content: "the task" });
  for (let i = 0; i < 20; i++) {
    s.messages.push({ role: "assistant", content: null, tool_calls: [{ id: `t${i}`, type: "function", function: { name: "bash", arguments: "{}" } }] });
    s.messages.push({ role: "tool", tool_call_id: `t${i}`, content: "x".repeat(400) });
  }
  const dropped = trimOldest(s, 1000);
  assert.ok(dropped > 0);
  const m = s.messages as any[];
  assert.equal(m[1].content, "the task");
  assert.match(m[2].content, /dropped/);
  assert.equal(m[3].role, "assistant");
  assert.equal(m.at(-1).tool_call_id, "t19");
});

test("edits that flip a file back and forth do not count as progress: the stuck stop still comes", async () => {
  const session = newSession(tempDir("flip"));
  session.messages.push({ role: "user", content: "go" });
  writeFileSync(join(session.root, "f.txt"), "A\n");
  let n = 0;
  const events: AgentEvent[] = [];
  await runAgent({
    client: fakeClientFrom(() => {
      const [from, to] = n++ % 2 ? ["B", "A"] : ["A", "B"];
      return { calls: [{ name: "edit", args: { path: "f.txt", old_text: from, new_text: to } }] };
    }),
    model: "m", session, tools: WORKER_TOOLS, maxIterations: 0, compactAt: 1e9, gate: scriptedGate("deny").gate, onEvent: (e) => events.push(e),
  });
  assert.match((events.at(-1) as any).text, /^Stuck/);
});

test("done gate: after its own checked change the main agent confirms each part of the task, once", async () => {
  const small = { calls: [{ name: "edit", args: { path: "s.txt", old_text: "", new_text: "x\n" } }] };
  const check = { calls: [{ name: "bash", args: { command: "node --version" } }] };
  const { events, done } = await run([small, check, { text: "Wrote s.txt." }, { text: "s.txt: done, node ran." }]);
  assert.equal(events.filter((e) => e.type === "notice" && /confirm each part/.test(e.text)).length, 1);
  assert.equal(done.text, "Wrote s.txt.\n\ns.txt: done, node ran.");
  const looked = await run([check, { text: "Node is installed." }]); // no change: nothing to confirm
  assert.equal(looked.events.some((e) => e.type === "notice" && /confirm each part/.test(e.text)), false);
  process.env.TINY_OFF = "done";
  try {
    const off = await run([small, check, { text: "Wrote s.txt." }]);
    assert.equal(off.done.text, "Wrote s.txt.");
  } finally {
    delete process.env.TINY_OFF;
  }
});

test("a background start is not a check: the verify gate still asks", async () => {
  const write = { calls: [{ name: "edit", args: { path: "w.txt", old_text: "", new_text: "x" } }] };
  const bg = { calls: [{ name: "bash", args: { command: "echo serving", background: true } }] };
  const { events } = await run([write, bg, { text: "done" }]);
  assert.equal(events.filter((e) => e.type === "notice" && /not verified/.test(e.text)).length, 1);
});

test("mayWrite: looking commands that write through a redirect, tee or -i still count as writing", () => {
  for (const c of ["echo x > a.txt", "cat a >> b", "grep x a | tee out.txt", "find . -name '*.tmp' -delete", "sed -i 's/a/b/' f", "npm test"]) assert.ok(mayWrite(c), c);
  for (const c of ["cat a.txt", "ls 2>/dev/null", "grep -rn x src 2>&1", "git status", "tiny map src"]) assert.ok(!mayWrite(c), c);
});

test("a reply with nothing in it (aborted before the first word, or empty) stays out of the history: DeepSeek answers 400 to it", async () => {
  for (const abort of [true, false]) {
    const session = newSession(tempDir("empty"));
    session.messages.push({ role: "user", content: "go" });
    const stop = new AbortController();
    const client = {
      baseURL: "fake://",
      chat: { completions: { create: async () => (async function* () { if (abort) stop.abort(); })() } }, // the SDK ends an aborted stream without an error
    } as never;
    const events: AgentEvent[] = [];
    await runAgent({ client, model: "m", session, tools: WORKER_TOOLS, maxIterations: 10, compactAt: 1e9, gate: scriptedGate("deny").gate, signal: stop.signal, onEvent: (e) => events.push(e) });
    assert.equal((events.at(-1) as Extract<AgentEvent, { type: "done" }>).stoppedBy, abort ? "aborted" : "model");
    assert.deepEqual(session.messages.map((m) => m.role), ["system", "user"]);
  }
});
