import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scriptedGate, tempDir } from "./helpers.ts";
import { bash } from "../src/tools/bash.ts";
import { edit } from "../src/tools/edit.ts";
import { truncate } from "../src/tools/types.ts";

test("edit: create, replace once, refuse ambiguous or missing, record changes", async () => {
  const root = tempDir("edit");
  const changes: string[] = [];
  const ctx = { root, gate: scriptedGate("deny").gate, recordChange: (p: string, a: number, r: number) => changes.push(`${p} +${a} -${r}`) };
  assert.match(await edit.run({ path: "a/b.txt", old_text: "", new_text: "x = 1\ny = 1\n" }, ctx), /Created/);
  assert.match(await edit.run({ path: "a/b.txt", old_text: "", new_text: "z" }, ctx), /already exists/);
  assert.match(await edit.run({ path: "a/b.txt", old_text: " = 1", new_text: " = 2" }, ctx), /matches 2 places/);
  assert.match(await edit.run({ path: "a/b.txt", old_text: "nope", new_text: "" }, ctx), /not found/);
  assert.match(await edit.run({ path: "a/b.txt", old_text: "y = 1", new_text: "y = $& $1" }, ctx), /\+1 −1/);
  assert.equal(readFileSync(join(root, "a/b.txt"), "utf8"), "x = 1\ny = $& $1\n"); // no regex replacement patterns
  assert.equal(changes.length, 2);
});

test("edit: outside the project goes through the gate", async () => {
  const root = tempDir("edit-root");
  const outside = join(tempDir("edit-out"), "f.txt");
  const denied = { root, gate: scriptedGate("ask", ["deny"]).gate };
  assert.match(await edit.run({ path: outside, old_text: "", new_text: "x" }, denied), /Permission denied.*outside the project/);
  const allowed = { root, gate: scriptedGate("ask", ["once"]).gate };
  assert.match(await edit.run({ path: outside, old_text: "", new_text: "x" }, allowed), /Created/);
});

test("bash: runs in the project, reports exit code, gate stops risky commands", async () => {
  const root = tempDir("bash");
  writeFileSync(join(root, "f.txt"), "hello");
  const ctx = { root, gate: scriptedGate("deny").gate };
  assert.match(await bash.run({ command: "cat f.txt" }, ctx), /hello\n\[exit 0\]/);
  assert.match(await bash.run({ command: "exit 3" }, ctx), /\[exit 3\]/);
  assert.match(await bash.run({ command: "rm -rf ." }, ctx), /Permission denied \(recursive or forced delete\).*cannot ask/);
  assert.match(await bash.run({ command: "cat ../x" }, ctx), /outside the project/);
});

test("truncate keeps head and tail", () => {
  const t = truncate("a".repeat(100) + "END", 50);
  assert.ok(t.startsWith("aaa") && t.endsWith("END") && t.includes("chars cut"));
});

test("bash: repeated identical output collapses to one line; tiny map/find work inside the shell, nothing else does", async () => {
  const root = tempDir("bash-dedup");
  writeFileSync(join(root, "a.ts"), "export function hello() {}\n" + "// filler\n".repeat(40));
  const ctx = { root, gate: scriptedGate("deny").gate, seen: new Map<string, string>() };
  const first = await bash.run({ command: "cat a.ts" }, ctx);
  assert.match(first, /filler/);
  assert.match(await bash.run({ command: "cat a.ts" }, ctx), /^Same output as your last run[^]*\[exit 0\]$/);
  assert.match(await bash.run({ command: "tiny map" }, ctx), /a\.ts \(42 lines\)\n  fn hello:1/);
  assert.match(await bash.run({ command: "tiny find hello" }, ctx), /a\.ts:1  fn hello/);
  assert.match(await bash.run({ command: "tiny mode auto" }, ctx), /only: tiny map/);
});

test("bash never hangs: timeout and abort kill the whole tree and return at once", async () => {
  const root = tempDir("bash-hang");
  const ctx = { root, gate: scriptedGate("auto").gate };
  // A grandchild that keeps the output pipe open after the shell is killed: the old code waited forever.
  let t = Date.now();
  const timedOut = await bash.run({ command: "sleep 30 & sleep 30; echo never", timeout_sec: 1 }, ctx);
  assert.match(timedOut, /\[killed: timeout 1s\]$/);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t}ms`);

  const ac = new AbortController();
  t = Date.now();
  const pending = bash.run({ command: "echo started; sleep 30" }, { ...ctx, signal: ac.signal });
  setTimeout(() => ac.abort(), 1500); // after the shell has started, even on a loaded Windows machine
  const aborted = await pending;
  assert.match(aborted, /started[^]*\[stopped by user\]$/);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t}ms`);
});

test("bash keeps memory bounded on huge output: head and tail survive", async () => {
  const root = tempDir("bash-big");
  const out = await bash.run({ command: "echo FIRST; seq 1 300000; echo LAST" }, { root, gate: scriptedGate("deny").gate });
  assert.match(out, /^FIRST/);
  assert.match(out, /LAST\n\[The middle was cut[^\]]*\]\n\[exit 0\]$/); // cut output says how to narrow it
  assert.ok(out.length < 20_000);
});

test("the agent cannot widen its own permissions from its shell", async () => {
  const root = tempDir("bash-escalate");
  const ctx = { root, gate: scriptedGate("auto").gate };
  const cli = new URL("../src/cli.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  for (const command of ["tiny mode auto", `node '${cli}' mode auto`, "unset -f tiny; node '" + cli + "' login openai"]) {
    const out = await bash.run({ command }, ctx);
    assert.match(out, /only: tiny|Not available to the agent/, command);
  }
});

test("edit understands Git Bash paths on Windows", { skip: process.platform !== "win32" }, async () => {
  const root = tempDir("edit-gitbash");
  const gitBash = "/" + root[0].toLowerCase() + root.slice(2).replace(/\\/g, "/");
  const out = await edit.run({ path: `${gitBash}/x.txt`, old_text: "", new_text: "hi" }, { root, gate: scriptedGate("deny").gate });
  assert.match(out, /Created x\.txt/);
  assert.equal(readFileSync(join(root, "x.txt"), "utf8"), "hi");
});

test("bash closes stdin: a command waiting for input fails fast", async () => {
  const t = Date.now();
  const out = await bash.run({ command: "cat; echo after" }, { root: tempDir("stdin"), gate: scriptedGate("deny").gate });
  assert.match(out, /after\n\[exit 0\]$/);
  assert.ok(Date.now() - t < 5000);
});

test("too much output: a big source file comes back as its outline, other output says how to narrow it", async () => {
  const { tooBig } = await import("../src/tools/bash.ts");
  const root = tempDir("big");
  mkdirSync(join(root, "src"));
  const body = (i: number) => Array.from({ length: 12 }, (_, j) => `  const v${j} = x * ${i} + ${j}; // step ${j}`).join("\n");
  const code = Array.from({ length: 300 }, (_, i) => `function f${i}(x) {\n${body(i)}\n  return v11;\n}\n`).join("\n");
  const lines = code.split("\n");
  writeFileSync(join(root, "src", "big.js"), code);
  const ctx = { root, gate: scriptedGate("deny").gate };

  const outline = await bash.run({ command: "cat src/big.js" }, ctx);
  assert.match(outline, new RegExp(`^src/big\\.js has ${lines.length} lines, too long to read whole`));
  assert.match(outline, new RegExp(`\\n\\s+${lines.indexOf("function f149(x) {") + 1}  fn f149\\n`)); // where each function is
  assert.match(outline, /Read the part you need: sed -n 'START,ENDp' src\/big\.js/);
  assert.ok(outline.length < code.length / 5, `${outline.length} vs ${code.length}`);
  assert.match(await bash.run({ command: "cd src && cat -n big.js" }, ctx), /^src\/big\.js has \d+ lines/); // the screenshot's habit

  assert.equal(tooBig(root, "cat src/big.js", "short"), null); // fits: untouched
  const long = "x\n".repeat(9000);
  assert.match(tooBig(root, "grep -rn x .", long)!, /\[Too many matches: list the files with grep -l/);
  assert.match(tooBig(root, "find . -type f", long)!, /\[Listing too long: tiny map/);
  assert.match(tooBig(root, "npm test", long)!, /\[The middle was cut/);
  writeFileSync(join(root, "notes.txt"), long);
  assert.match(tooBig(root, "cat notes.txt", long)!, /\[The middle was cut/); // no code inside: a plain cut
});

test("edit: a snippet with wrong indentation or trailing spaces still applies once, re-indented to the file", async () => {
  const root = tempDir("edit-loose");
  writeFileSync(join(root, "f.py"), "def f():\n    if x:\n        return 1\n    return 2\n");
  const ctx = { root, gate: scriptedGate("deny").gate };
  const r = await edit.run({ path: "f.py", old_text: "if x:  \n    return 1\n", new_text: "if x:\n    return 3\n" }, ctx);
  assert.match(r, /Matched ignoring whitespace/);
  assert.equal(readFileSync(join(root, "f.py"), "utf8"), "def f():\n    if x:\n        return 3\n    return 2\n");
  writeFileSync(join(root, "g.txt"), "  a\nb\n    a\n");
  assert.match(await edit.run({ path: "g.txt", old_text: "a", new_text: "c" }, ctx), /matches 2 places/);
  // A miss points at the closest lines instead of sending the model back to cat the file.
  writeFileSync(join(root, "h.js"), "const total = price * qty;\nconsole.log(total);\n");
  assert.match(await edit.run({ path: "h.js", old_text: "const totl = price * qty;", new_text: "x" }, ctx), /Closest lines in the file:\n\s+1  const total = price \* qty;/);
  process.env.TINY_OFF = "fuzzy";
  try {
    assert.match(await edit.run({ path: "f.py", old_text: "if x:  \n    return 3\n", new_text: "y" }, ctx), /not found/);
  } finally {
    delete process.env.TINY_OFF;
  }
});

test("edit: refuses a change that breaks the syntax (JSON, TypeScript, JavaScript), but not in a file already broken", async () => {
  const root = tempDir("edit-syntax");
  const ctx = { root, gate: scriptedGate("deny").gate };
  writeFileSync(join(root, "p.json"), '{ "a": 1 }\n');
  assert.match(await edit.run({ path: "p.json", old_text: '"a": 1', new_text: '"a": 1,' }, ctx), /not applied: this edit would break the syntax/);
  assert.equal(readFileSync(join(root, "p.json"), "utf8"), '{ "a": 1 }\n');
  writeFileSync(join(root, "m.ts"), "export const n: number = 1;\n");
  assert.match(await edit.run({ path: "m.ts", old_text: "= 1;", new_text: "= ;" }, ctx), /would break the syntax/);
  assert.match(await edit.run({ path: "m.ts", old_text: "= 1;", new_text: "= 2;" }, ctx), /Edited/);
  writeFileSync(join(root, "j.js"), "function f() {\n  return 1;\n}\n");
  assert.match(await edit.run({ path: "j.js", old_text: "}\n", new_text: "" }, ctx), /would break the syntax/);
  assert.match(await edit.run({ path: "new.json", old_text: "", new_text: "{ oops" }, ctx), /was not created/);
  writeFileSync(join(root, "broken.json"), "{ oops, \n");
  assert.match(await edit.run({ path: "broken.json", old_text: "oops,", new_text: "oops" }, ctx), /Edited/); // fixing step by step is allowed
});

test("bash: long output is saved whole; the agent can read that file without a permission", async () => {
  const root = tempDir("bash-outfile");
  const ctx = { root, gate: scriptedGate("deny").gate };
  const r = await bash.run({ command: "seq 1 20000" }, ctx);
  const file = /Full output: (\S+)/.exec(r)?.[1];
  assert.ok(file, r.slice(-300));
  assert.equal(readFileSync(file, "utf8").split("\n").length, 20000);
  assert.match(await bash.run({ command: `grep -c 5 ${file}` }, ctx), /^\d+\n\[exit 0\]$/); // deny mode, still allowed
});

test("bash: background jobs return at once and write a log that ends with the exit code", async () => {
  const root = tempDir("bash-bg");
  const ctx = { root, gate: scriptedGate("deny").gate };
  const t = Date.now();
  const r = await bash.run({ command: "echo hi; sleep 1; echo bye", background: true }, ctx);
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t}ms`);
  const log = /Log: (\S+)/.exec(r)![1];
  for (let i = 0; i < 50 && !/\[exit/.test(readFileSync(log, "utf8")); i++) await new Promise((d) => setTimeout(d, 100));
  assert.match(readFileSync(log, "utf8"), /hi\nbye\n\n\[exit 0\]/);
  assert.match(await bash.run({ command: "sudo whoami", background: true }, ctx), /Permission denied/); // the gate still applies
});

test("edit: a CRLF file takes a snippet sent with plain newlines and keeps its CRLF", async () => {
  const root = tempDir("edit-crlf");
  writeFileSync(join(root, "w.ts"), "const a = 1;\r\nconst b = 2;\r\n");
  const r = await edit.run({ path: "w.ts", old_text: "const a = 1;\nconst b = 2;\n", new_text: "const a = 1;\nconst b = 3;\n" }, { root, gate: scriptedGate("deny").gate });
  assert.match(r, /Edited/);
  assert.equal(readFileSync(join(root, "w.ts"), "utf8"), "const a = 1;\r\nconst b = 3;\r\n");
});
