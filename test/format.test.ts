import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeTool } from "../src/ui/format.ts";

test("tool lines: short on success, show the error tail on failure", () => {
  assert.deepEqual(summarizeTool("bash", '{"command":"npm test"}', "ok\nall good\n[exit 0]"), { ok: true, name: "bash", target: "npm test", meta: "2 lines" });
  const bad = summarizeTool("bash", '{"command":"npm run build"}', "x\nsrc/a.ts(3,1): error TS1005\n[exit 2]");
  assert.equal(bad.ok, false);
  assert.equal(bad.meta, "exit 2");
  assert.match(bad.detail!, /TS1005/);
  assert.deepEqual(summarizeTool("edit", '{"path":"src/a.ts"}', "Edited src/a.ts (+3 −1 lines)."), { ok: true, name: "edit", target: "src/a.ts", meta: "+3 −1" });
  assert.deepEqual(summarizeTool("bash", '{"command":"rm -rf /"}', "Permission denied (x)."), { ok: false, name: "bash", target: "rm -rf /", meta: "not allowed" });
  assert.equal(summarizeTool("bash", '{"command":"cat a"}', "Same output as your last run.\n[exit 0]").meta, "same output as before");
  assert.deepEqual(summarizeTool("run_plan", JSON.stringify({ steps: [{}, {}] }), "Started plan p3 in the background: s1, s2."), { ok: true, name: "plan", target: "2 steps", meta: "p3 · running in the background" });
  assert.equal(summarizeTool("bash", JSON.stringify({ command: "# look deeper\nls -F src  # list" }), "a\n[exit 0]").target, "ls -F src");
});
