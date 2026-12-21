// The app, driven like a terminal: keys in, frames out, against a local OpenAI-compatible server.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { tempDir } from "./helpers.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let server: Server;

// "slow ..." streams for ~1.5 s; "needs-perm ..." asks to read a file outside the project, then reports the result.
before(async () => {
  server = createServer(async (req, res) => {
    if (req.url?.endsWith("/models")) {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ object: "list", data: [{ id: "m1", object: "model" }, { id: "m2", object: "model" }] }));
    }
    let body = "";
    for await (const c of req) body += c;
    const j = JSON.parse(body);
    const last = j.messages.at(-1);
    const user = [...j.messages].reverse().find((m: { role: string }) => m.role === "user");
    const task = String(typeof user.content === "string" ? user.content : user.content[0].text).split("Task: ").pop()!;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (/needs-perm/.test(task) && last.role !== "tool") {
      send({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command: "ls /" }) } }] }, "tool_calls");
    } else {
      const words = [...(/slow/.test(task) ? Array(15).fill("·") : []), last.role === "tool" ? `tool-result:${String(last.content).slice(0, 18)}` : `answer:${task.slice(0, 20)}`];
      for (const w of words) {
        send({ content: `${w} ` });
        await sleep(100);
      }
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  writeFileSync(join(process.env.TINY_HOME!, "config.json"), JSON.stringify({
    model: "fake:m1", orchestrate: false, providers: { fake: { baseURL: `http://127.0.0.1:${port}/v1`, needsKey: false } },
  }));
});
after(() => {
  open.forEach((stop) => stop());
  server.closeAllConnections(); // the model client keeps connections alive
  server.close();
});

const open: Array<() => void> = []; // a failed assertion must not leave an app (and its timers) running
after(() => open.forEach((stop) => stop()));

async function app() {
  const { startTui } = await import("../src/ui/tui.ts");
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  let out = "";
  const stdout = Object.assign(new PassThrough(), { isTTY: false, columns: 120, rows: 30, write: (s: string) => ((out += s), true) });
  const ink = startTui(tempDir("tui"), { stdin, stdout, debug: true, patchConsole: false } as never);
  open.push(() => ink.unmount());
  await sleep(200);
  return {
    async type(text: string, enter = true) {
      for (const ch of text) stdin.write(ch), await sleep(3);
      if (enter) stdin.write("\r");
      await sleep(250);
    },
    async key(seq: string, wait = 250) {
      stdin.write(seq);
      await sleep(wait);
    },
    // Wait for a frame that matches (the network answers when it answers), up to 5 s.
    async until(re: RegExp) {
      for (let t = 0; t < 50 && !re.test(out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")); t++) await sleep(100);
      return this.frame();
    },
    frame: () => {
      const s = out;
      out = "";
      return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    },
    stop: () => ink.unmount(),
  };
}

test("several tasks run at once in tabs; the task list shows each one; Esc stops only the shown task", async () => {
  const a = await app();
  await a.type("slow first");
  await a.key("\x0e"); // Ctrl+N: a new task tab
  await a.type("slow second");
  await a.key("\x0f"); // Ctrl+O: every task
  let f = a.frame();
  assert.match(f, /TASKS\s+2 open\s+\S 2 working/);
  assert.match(f, /1\s+\S\s+working\s+slow first/);
  assert.match(f, /2\s+\S\s+working\s+slow second/);
  await a.key("\x1b"); // close the list
  await a.key("\x1b"); // stop task 2 (shown)
  await a.key("\x0f");
  f = a.frame();
  assert.match(f, /1\s+\S\s+working\s+slow first/);
  assert.match(f, /2\s+■\s+stopped\s+slow second/);
  await sleep(1600);
  await a.key("\x0f");
  await a.key("\x0f");
  assert.match(a.frame(), /1\s+✓\s+done\s+slow first/);
  a.stop();
});

test("a permission prompt of a background task never takes the keys typed in another tab", async () => {
  const a = await app();
  await a.type("needs-perm list the root");
  await a.key("\x0e");
  a.frame(); // only what is drawn from here on
  await a.type("no and yes are words", false); // "n" and "y" would answer the prompt if it listened here
  let f = a.frame();
  assert.match(f, /task 1 needs you \(Alt\+1\)/);
  assert.doesNotMatch(f, /Allow bash\?/);
  await a.key("\x15"); // Ctrl+U: clear the line
  await a.key("\x1b1"); // Alt+1: to the asking task
  assert.match(a.frame(), /Allow bash\?[\s\S]*outside the project/);
  await a.key("y");
  await sleep(600);
  f = a.frame();
  assert.match(f, /tool-result:(?!Permission denied)/);
  a.stop();
});

test("a long conversation: the oldest message is still reached by scrolling up", async () => {
  const a = await app();
  for (let i = 0; i < 25; i++) await a.type(`task number ${i}`);
  await sleep(500);
  a.frame();
  for (let i = 0; i < 120; i++) await a.key("\x1b[5~", 15); // PgUp
  await sleep(300);
  assert.match(a.frame(), /› task number 0\b/);
  a.stop();
});

test("/models lists the active model and the provider's models; /close closes a tab", async () => {
  const a = await app();
  await a.type("/models");
  let f = await a.until(/✓ fake/);
  assert.match(f, /● fake:m1/);
  assert.match(f, /✓ fake\s+2 model\(s\)[\s\S]*fake:m2/);
  await a.key("\x0e");
  await a.type("/close");
  await a.key("\x0f");
  f = a.frame();
  assert.match(f, /TASKS\s+1 open/);
  a.stop();
});
