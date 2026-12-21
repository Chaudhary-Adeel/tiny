import assert from "node:assert/strict";
import { test } from "node:test";
import "./helpers.ts";
import { itemLines, windowItems } from "../src/ui/tui.ts";

const reply = (id: number, lines: number) => ({ id, kind: "assistant" as const, text: Array(lines).fill("some text").join("\n") });

test("only the newest items that fill the screen are laid out; a wider window reaches the oldest", () => {
  const items = Array.from({ length: 500 }, (_, i) => reply(i, 30));
  const shown = windowItems(items, 120, 100);
  assert.ok(shown.length >= 3 && shown.length <= 5, String(shown.length)); // ~100 lines of 31-line replies
  assert.equal(shown.at(-1)!.id, 499);
  assert.equal(windowItems(items, 120, 1e9).length, 500);
  assert.equal(windowItems([], 120, 100).length, 0);
});

test("item height counts wrapping and margins, and tool lines are one line", () => {
  assert.equal(itemLines({ id: 0, kind: "tool", ok: true, name: "bash", target: "ls", meta: "" }, 120), 1);
  assert.equal(itemLines({ id: 0, kind: "assistant", text: "x".repeat(228) }, 120), 3); // 2 wrapped lines + margin
  assert.equal(itemLines({ id: 0, kind: "notice", text: "short" }, 120), 1);
});
