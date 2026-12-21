import assert from "node:assert/strict";
import { test } from "node:test";
import { scriptedGate, tempDir } from "./helpers.ts";
import { analyzeCommand, isInside, pathsIn, stripComments } from "../src/safety/analyze.ts";

const root = tempDir("root");
const kinds = (cmd: string) => analyzeCommand(root, cmd).map((r) => r.kind);

test("analyze: commands that stay in the project raise nothing", () => {
  for (const cmd of ["cat src/a.ts", "npm test 2>/dev/null", "grep -rn foo . | head", "curl -s https://example.com/a/b", "ls -la ./src", `cat "${root}/x.txt"`])
    assert.deepEqual(kinds(cmd), [], cmd);
});

test("analyze: leaving the project is flagged, however it is spelled", () => {
  for (const cmd of ["cat ../secret", "cat /etc/passwd", "ls ~", "ls ~/Documents", "echo $HOME/x", "cp a.txt --target-directory=/tmp/x", "OUT=/tmp/x make", "type %USERPROFILE%\\x", "cd .. && ls"])
    assert.ok(kinds(cmd).includes("outside"), cmd);
});

test("analyze: dangerous and opaque commands are flagged", () => {
  assert.deepEqual(kinds("rm -rf build"), ["danger"]);
  assert.deepEqual(kinds("git push origin main"), ["danger"]);
  assert.deepEqual(kinds("git status"), []);
  assert.deepEqual(kinds(`node -e "require('fs').rmSync('x')"`), ["opaque"]);
  assert.deepEqual(kinds("python3 -c 'print(1)'"), ["opaque"]);
  assert.deepEqual(kinds("powershell Remove-Item x"), ["opaque"]);
  assert.deepEqual(kinds("node script.js"), []);
});

test("isInside handles Git Bash paths on Windows", { skip: process.platform !== "win32" }, () => {
  const gitBash = "/" + root[0].toLowerCase() + root.slice(2).replace(/\\/g, "/");
  assert.ok(isInside(root, gitBash + "/src"));
  assert.ok(!isInside(root, "/c/Windows"));
  assert.deepEqual(pathsIn(`ls ${gitBash}/src`), [`${gitBash}/src`]);
});

test("gate ask: 'once' asks again, 'always' covers the folder and everything under it", async () => {
  const { gate, asked } = scriptedGate("ask", ["once", "always"]);
  const req = (p: string) => ({ tool: "bash", action: `cat ${p}`, reasons: analyzeCommand(root, `cat ${p}`) });
  assert.equal((await gate.check(req("/opt/a"))).allowed, true);
  assert.equal((await gate.check(req("/opt/a"))).allowed, true);
  assert.equal(asked.length, 2); // "once" did not stick
  assert.equal((await gate.check(req("/opt/a/deeper/file"))).by, "session");
  assert.equal((await gate.check(req("cat src/x"))).by, "inside");
  assert.equal((await gate.check(req("/opt/abc"))).allowed, false); // sibling with a shared prefix is not covered
});

test("gate deny refuses without asking; gate auto allows and reports", async () => {
  const deny = scriptedGate("deny", ["always"]);
  const r = { tool: "bash", action: "rm -rf x", reasons: analyzeCommand(root, "rm -rf x") };
  assert.deepEqual(await deny.gate.check(r), { allowed: false, by: "mode" });
  assert.equal(deny.asked.length, 0);
  const auto = scriptedGate("auto");
  assert.deepEqual(await auto.gate.check(r), { allowed: true, by: "mode" });
  assert.deepEqual(auto.autoAllowed, ["rm -rf x"]);
});

test("comments raise nothing, but a # inside quotes cannot hide what follows", () => {
  assert.deepEqual(kinds("# maybe powershell writes UTF-16 here\nnode test.js"), []);
  assert.deepEqual(kinds("npm test  # see /etc/hosts for why"), []);
  assert.deepEqual(kinds('echo "x #" ; rm -rf build'), ["danger"]);
  assert.deepEqual(kinds("echo 'a # b' && cat /etc/passwd"), ["outside"]);
  assert.deepEqual(kinds("echo a\\#b ; git push"), ["danger"]);
  assert.equal(stripComments("a#b # c"), "a#b \n");
});

test("review findings: hidden escapes are caught", () => {
  // $'...' can contain \' ; the rest of the command must stay visible
  assert.ok(kinds("echo $'\\' #'; rm -rf ~").includes("danger"));
  // bare cd, cd ~, cd - leave the project
  for (const cmd of ["cd; cat .ssh/id_rsa", "cd && ls", "cd ~ ; ls", "cd -"]) assert.ok(kinds(cmd).includes("outside"), cmd);
  assert.deepEqual(kinds("cd src && ls"), []);
  // file:// URLs and paths glued to flags
  assert.ok(kinds("curl file:///C:/Users/x/.ssh/id_rsa").includes("outside"));
  assert.ok(kinds("sort -o/etc/passwd a.txt").includes("outside"));
  assert.ok(kinds("gcc -I../include main.c").includes("outside"));
  assert.deepEqual(kinds("curl -s https://example.com/x"), []);
  assert.deepEqual(kinds("ls -la"), []);
  // more delete and git spellings
  assert.ok(kinds("rm -R build").includes("danger"));
  assert.ok(kinds("rm --recursive build").includes("danger"));
  assert.ok(kinds("rm build -rf").includes("danger"));
  assert.ok(kinds("git -C . push").includes("danger"));
  assert.deepEqual(kinds("rm build.log"), []);
});
