import assert from "node:assert/strict";
import { test } from "node:test";
import "./helpers.ts";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers.ts";
import { asCommand, completions, help, runCommand } from "../src/commands.ts";
import { renderFind, renderMap } from "../src/codemap/query.ts";
import { cacheModels, loadConfig, savedModels } from "../src/config.ts";

const say = (line: string, secret = "") => runCommand(line, async () => secret);

test("connect / login / logout / disconnect, without touching the network", async () => {
  const out = await say("connect mybox http://127.0.0.1:9/v1 --key", "k1");
  assert.match(out, /Added mybox/);
  assert.match(out, /not reachable/); // port 9 is closed: reported, not thrown
  assert.match(await say("providers"), /mybox.*key saved.*custom/);
  assert.match(await say("login mybox"), /nothing saved/);
  assert.match(await say("logout mybox"), /Logged out/);
  assert.match(await say("logout mybox"), /No saved key/);
  assert.match(await say("connect ollama http://x"), /built-in/);
  assert.match(await say("connect bad notaurl"), /Not a valid/);
  assert.match(await say("disconnect mybox"), /Removed/);
});

test("model and mode are validated and saved", async () => {
  assert.match(await say("model ollama:qwen2.5-coder:7b"), /Model set/);
  assert.equal(loadConfig().model, "ollama:qwen2.5-coder:7b");
  assert.match(await say("model nowhere:x"), /Unknown provider/);
  assert.match(await say("model gpt-4o"), /provider:model/);
  assert.equal(loadConfig().permissionMode, "ask");
  assert.match(await say("mode auto"), /without asking/);
  assert.equal(loadConfig().permissionMode, "auto");
  assert.match(await say("mode yolo"), /must be one of/);
});

test("help is grouped, aligned and uses the right prefix", () => {
  const tui = help("tui");
  assert.match(tui, /^Session\n  \/new \[task\]/);
  assert.match(tui, /\n\nAccounts\n  \/login <provider>\s+Save an API key/);
  assert.match(help("cli"), /tiny run "<task>" \[--auto\]/);
  const cols = tui.split("\n").filter((l) => l.startsWith("  /")).map((l) => l.search(/\S+$|\s{2,}\S/));
  assert.equal(new Set(tui.split("\n").filter((l) => /^  \/\S/.test(l)).map((l) => l.length - l.trimStart().length)).size, 1);
  assert.ok(cols.length > 8);
});

test("map and find read the project (internal: the agent runs them through bash)", () => {
  const root = tempDir("cmd-code");
  writeFileSync(join(root, "m.py"), "class Shop:\n    def pay(self):\n        pass\n");
  assert.match(renderMap(root), /m\.py \(4 lines\)\n  class Shop:1  fn pay:2/);
  assert.match(renderFind(root, "pay"), /m\.py:2  fn pay/);
});

test("internal commands are not user commands", async () => {
  for (const c of ["map", "find x", "notes", "eval", "debt"]) assert.match(await runCommand(c, async () => "", "tui"), /Unknown command/);
  assert.doesNotMatch(help("tui"), /map|find|notes|eval|debt/);
});

test("the code map skips node_modules even in a git repo without .gitignore", async () => {
  const root = tempDir("cmd-git");
  spawnSync("git", ["init", "-q"], { cwd: root });
  mkdirSync(join(root, "node_modules/lib"), { recursive: true });
  writeFileSync(join(root, "node_modules/lib/x.js"), "function vendored() {}\n");
  writeFileSync(join(root, "app.js"), "function mine() { vendored() }\n");
  const map = renderMap(root);
  assert.match(map, /app\.js/);
  assert.doesNotMatch(map, /node_modules/);
  assert.match(renderFind(root, "vendored"), /No definition[^]*Mentioned in 1 file\(s\): app\.js/);
});

test("typos and bare words still reach the right command; real tasks go to the agent", async () => {
  assert.equal(asCommand("help/"), "help");
  assert.equal(asCommand("/help/"), "help");
  assert.equal(asCommand("help"), "help");
  assert.equal(asCommand("/model ollama:x"), "model ollama:x");
  assert.equal(asCommand("model/ ollama:x"), "model ollama:x");
  assert.equal(asCommand("map/ src"), null); // internal, not a user command
  assert.equal(asCommand("/hlep"), "hlep");
  assert.equal(asCommand("help me fix the login bug"), null); // a sentence is a task
  assert.equal(asCommand("fix it"), null);
  assert.equal(asCommand("explain src/cli.ts"), null);
  assert.match(await runCommand("hlep", async () => "", "tui"), /Did you mean \/help\?/);
  assert.match(await runCommand("modell", async () => "", "cli"), /Did you mean tiny model\?/);
});

test("completion: command names while typing, then the arguments it knows", () => {
  const providers = ["ollama", "openai", "deepseek"];
  const values = (line: string) => completions(line, providers).map((c) => c.value);
  assert.deepEqual(values("/mo"), ["/model ", "/models ", "/mode "]);
  assert.match(completions("/lo", providers)[0].hint, /^\/login <provider>\s+Save an API key/);
  assert.deepEqual(values("/cl"), ["/close ", "/clear"]); // no argument: no trailing space
  assert.deepEqual(values("/clear"), []); // typed in full
  assert.deepEqual(values("/model de"), ["/model deepseek:"]);
  assert.deepEqual(values("/login o"), ["/login ollama", "/login openai"]);
  assert.deepEqual(values("/mode "), ["/mode ask", "/mode auto", "/mode deny"]);
  assert.deepEqual(values("/agents o"), ["/agents on", "/agents off"]);
  assert.deepEqual(values("fix the /mo bug"), []); // not a command
  assert.deepEqual(values("/connect x "), []); // nothing known to offer
});

test("input history: per project, survives a restart, no blanks or repeats", async () => {
  const { addHistory, loadHistory } = await import("../src/ui/history.ts");
  const root = tempDir("history");
  let h = loadHistory(root);
  for (const line of ["fix the bug", "fix the bug", "  ", "/model deepseek:deepseek-flash"]) h = addHistory(root, h, line);
  assert.deepEqual(h, ["fix the bug", "/model deepseek:deepseek-flash"]);
  assert.deepEqual(loadHistory(root), h); // read back after a "restart"
  assert.deepEqual(loadHistory(tempDir("other-project")), []);
});

test("/model remembers the models you pick; /model and /models list them, the active one marked", async () => {
  await say("model ollama:first-model");
  await say("model openai:second-model");
  assert.deepEqual(savedModels(loadConfig()).slice(0, 2), ["openai:second-model", "ollama:first-model"]);
  const shown = await say("model");
  assert.match(shown, /Current model: openai:second-model/);
  assert.match(shown, /● openai:second-model  \(not logged in\)/);
  assert.match(shown, /◦ ollama:first-model/);
  const all = await say("models"); // ollama is not running here: reported, the saved list still shown
  assert.match(all, /Saved models[\s\S]*● openai:second-model[\s\S]*◦ ollama:first-model/);
  assert.match(all, /✗ ollama/);
  assert.match(all, /Not signed in: .*openai/);
  assert.match(await say("models nowhere"), /Unknown provider/);
});

test("completion: /model offers saved models first, then ids the provider listed last time", () => {
  cacheModels("ollama", ["qwen2.5-coder:14b", "qwen2.5-coder:7b", "llama3:8b"]);
  const providers = ["ollama", "openai"];
  const saved = ["openai:gpt-x", "ollama:llama3:8b"];
  const values = (line: string) => completions(line, providers, saved, (p) => (p === "ollama" ? ["qwen2.5-coder:14b", "qwen2.5-coder:7b", "llama3:8b"] : [])).map((c) => c.value);
  assert.deepEqual(values("/model "), ["/model openai:gpt-x", "/model ollama:llama3:8b", "/model ollama:", "/model openai:"]);
  assert.deepEqual(values("/model ollama:q"), ["/model ollama:qwen2.5-coder:14b", "/model ollama:qwen2.5-coder:7b"]);
  assert.match(completions("/model ", providers, saved)[0].hint, /\(active\)/);
});
