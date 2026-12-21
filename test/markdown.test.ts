import assert from "node:assert/strict";
import { test } from "node:test";
process.env.FORCE_COLOR = "1"; // before ink loads: colour support is decided at import time
const { renderToString } = await import("ink");
const { markdown, plain } = await import("../src/ui/markdown.ts");

// Render to a string the way the terminal would show it; text has styling stripped, raw keeps it.
async function show(md: string): Promise<{ text: string; raw: string }> {
  const raw = renderToString(markdown(md) as never, { columns: 80 });
  return { text: raw.replace(/\x1b\[[0-9;]*m/g, ""), raw };
}

test("markers are removed and styled, not printed", async () => {
  const { text, raw } = await show("## Fixed\nChanged **math.ts**: `a - b` → `a + b`.\n- one\n- [x] done\n1. first\n> note\n[docs](https://x.dev)");
  assert.match(text, /^Fixed\nChanged math\.ts: a - b → a \+ b\.\n• one\n☑ done\n1\. first\n│ note\ndocs \(https:\/\/x\.dev\)/);
  assert.doesNotMatch(text, /\*\*|`|##/);
  assert.match(raw, /\x1b\[1m/); // bold is applied
});

test("code fences keep their content verbatim; tables align", async () => {
  const { text } = await show("```ts\nconst x = **not bold**;\n```\n| File | Lines |\n|---|---|\n| **a.ts** | 3 |\n| bb.ts | 120 |");
  assert.match(text, /ts\n│ const x = \*\*not bold\*\*;/);
  const rows = text.split("\n").filter((l) => l.includes("│ ") && /File|a\.ts|bb\.ts/.test(l));
  assert.equal(new Set(rows.map((r) => r.indexOf("│"))).size, 1);
});

test("half-streamed markdown does not break", async () => {
  const { text } = await show("Working on **the fix");
  assert.match(text, /Working on \*\*the fix/);
  assert.equal(plain("**a** `b` [c](d)"), "a b c");
});
