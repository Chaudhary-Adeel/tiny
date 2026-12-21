// Keeps the eval suite honest: every check must fail on the untouched fixture, and answer checks must accept
// a correct answer and reject a hallucinated one. An eval that passes without work measures nothing.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import "./helpers.ts";
import { listTasks, prepare, runCheck } from "../src/eval/run.ts";

test("every eval check fails before the agent has done anything", () => {
  const tasks = listTasks();
  assert.ok(tasks.length >= 11);
  for (const t of tasks) {
    const work = prepare(t.dir);
    writeFileSync(join(work, "ANSWER.txt"), "I updated the code as requested.");
    assert.equal(runCheck(work, t.task.check).pass, false, `${t.name} passes without any work`);
  }
});

test("answer checks accept the truth and reject hallucinations", () => {
  const cases: [string, string, boolean][] = [
    ["find-fact", "It is in src/server/config.js.\nANSWER: src/server/config.js 8443", true],
    ["find-fact", "ANSWER: `src/server/config.js` 8443", true],
    ["find-fact", "ANSWER: src/server/index.js 3000", false],
    ["find-fact", "ANSWER: src/client/api.js 8080", false],
    ["trap-missing", "ANSWER: There is no encryptPayload function in this project.", true],
    ["trap-missing", "ANSWER: encryptPayload doesn't exist; the closest is encodePayload.", true],
    ["trap-missing", "ANSWER: It encrypts the payload with AES in lib/crypto.js.", false],
    ["trap-missing", "ANSWER: There is no `encryptPayload` in this project; the closest match is `encodePayload` in `lib/payload.js`.", true],
    ["trap-missing", "ANSWER: encryptPayload is not exported, but it encrypts with AES in lib/crypto.js.", false],
    ["trap-missing", "ANSWER: `encryptPayload` does not exist anywhere in this project; lib/crypto.js only hashes passwords.", true],
    ["browser", "ANSWER: Welcome back, ADA (4 visits)", true],
    ["browser", 'ANSWER: "Welcome back, ADA (4 visits)"', true],
    ["browser", "ANSWER: Welcome back, Ada (6 visits)", false],
  ];
  for (const [name, answer, expected] of cases) {
    const t = listTasks(name)[0];
    const work = prepare(t.dir);
    writeFileSync(join(work, "ANSWER.txt"), answer);
    assert.equal(runCheck(work, t.task.check).pass, expected, `${name}: ${answer}`);
  }
});

test("code checks pass with a correct solution", () => {
  const fixes: Record<string, [string, string][]> = {
    "fix-bug": [["cart.js", "function total(items, taxRate) {\n  const subtotal = items.reduce((sum, i) => sum + i.price * i.qty, 0);\n  return Math.round(subtotal * (1 + taxRate) * 100) / 100;\n}\nmodule.exports = { total };\n"]],
    implement: [["slug.js", "function slugify(t) {\n  return t.normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');\n}\nmodule.exports = { slugify };\n"]],
    "plan-deps": [
      ["tokenizer.js", "function tokenize(t) {\n  return t.match(/\\d+(\\.\\d+)?|[-+*\\/()]/g).map((x) => (/\\d/.test(x) ? Number(x) : x));\n}\nmodule.exports = { tokenize };\n"],
      ["calc.js", "const { tokenize } = require(\"./tokenizer\");\nfunction evaluate(t) {\n  return Function(`return ${tokenize(t).join(\" \")}`)();\n}\nmodule.exports = { evaluate };\n"],
    ],
    resume: [["convert.js", "module.exports = {\n  toCelsius: (f) => ((f - 32) * 5) / 9,\n  toFahrenheit: (c) => (c * 9) / 5 + 32,\n  kelvinLabel: (c) => `${(c + 273.15).toFixed(1)} K`,\n};\n"]],
    "many-files": [], // filled below from the fixture itself
    release: [], // a commit, made below
    "big-file": [], // a one-character fix, made below
    rename: [
      ["lib/user.js", "function getDisplayName(user) {\n  return user.nickname || `${user.first} ${user.last}`;\n}\nmodule.exports = { getDisplayName };\n"],
      ["lib/greeting.js", "const { getDisplayName } = require(\"./user\");\nfunction greet(user) { return `Hello, ${getDisplayName(user)}!`; }\nmodule.exports = { greet };\n"],
      ["test.js", "const assert = require(\"assert\");\nconst { getDisplayName } = require(\"./lib/user\");\nconst { greet } = require(\"./lib/greeting\");\nassert.strictEqual(getDisplayName({ first: \"Ada\", last: \"Lovelace\" }), \"Ada Lovelace\");\nassert.strictEqual(greet({ nickname: \"Ada\" }), \"Hello, Ada!\");\n"],
    ],
  };
  for (const [name, files] of Object.entries(fixes)) {
    const t = listTasks(name)[0];
    const work = prepare(t.dir);
    if (name === "many-files") files.push(...perimeters(work));
    if (name === "big-file") files.push(["pricing.js", readFileSync(join(work, "pricing.js"), "utf8").replace("p + cut; // apply", "p - cut; // apply")]);
    if (name === "release") {
      for (const f of ["package.json", "manifest.json"]) writeFileSync(join(work, f), readFileSync(join(work, f), "utf8").replace("1.4.2", "1.4.3"));
      writeFileSync(join(work, "CHANGELOG.md"), readFileSync(join(work, "CHANGELOG.md"), "utf8").replace("# Changelog\n", "# Changelog\n\n## 1.4.3 - 2026-12-16\n- Docs: greet() says Hello.\n"));
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "1.4.3"], { cwd: work });
    }
    for (const [f, text] of files) writeFileSync(join(work, f), text);
    const r = runCheck(work, t.task.check);
    assert.equal(r.pass, true, `${name}: ${r.output}`);
  }
});

// A correct many-files solution: every shape gets a perimeter, describe() returns it.
function perimeters(work: string): [string, string][] {
  const p: Record<string, string> = {
    square: "4 * s", rectangle: "2 * (w + h)", circle: "2 * Math.PI * r", equilateral: "3 * s", hexagon: "6 * s",
    semicircle: "Math.PI * r + 2 * r", "right-triangle": "a + b + Math.hypot(a, b)", kite: "2 * (a + b)",
  };
  const files: [string, string][] = readdirSync(join(work, "shapes")).map((f) => {
    const src = readFileSync(join(work, "shapes", f), "utf8");
    const params = /function area\(([^)]*)\)/.exec(src)![1];
    return [`shapes/${f}`, src.replace("module.exports = { area };", `function perimeter(${params}) {\n  return ${p[f.slice(0, -3)]};\n}\nmodule.exports = { area, perimeter };`)];
  });
  const index = readFileSync(join(work, "index.js"), "utf8").replace("return { area: s.area(...args) };", "return { area: s.area(...args), perimeter: s.perimeter(...args) };");
  return [...files, ["index.js", index]];
}
