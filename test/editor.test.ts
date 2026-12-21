import assert from "node:assert/strict";
import { test } from "node:test";
import { insertAt, moveLine } from "../src/ui/editor.ts";

test("a pasted block keeps its newlines (CRLF too) and the cursor lands after it", () => {
  assert.deepEqual(insertAt("ab", 1, "x\r\ny\nz"), { value: "ax\ny\nzb", cursor: 6 });
});

test("↑/↓ move between lines keeping the column; null at the edges", () => {
  const v = "hello\nhi\nworld";
  assert.equal(moveLine(v, 4, -1), null);
  assert.equal(moveLine(v, 4, 1), 8); // end of "hi"
  assert.equal(moveLine(v, 8, 1), 11); // col 2 of "world"
  assert.equal(moveLine(v, 11, -1), 8);
  assert.equal(moveLine(v, 14, 1), null);
});

test("a text that starts with a newline: column and line start are right at cursor 0", () => {
  assert.equal(moveLine("\nabc", 0, 1), 1);
  assert.equal(moveLine("\nabc", 0, -1), null);
});
