import assert from "node:assert/strict";
import { test } from "node:test";
import { tempDir } from "./helpers.ts";
import { browse, parseBrowse } from "../src/browser/browse.ts";

test("browse refuses files outside the project, on any drive, before opening a browser", async () => {
  const root = tempDir("browse");
  assert.match(await browse(root, ["file:///D:/secrets.txt"]), /^Refused/);
  assert.match(await browse(root, ["file:///C:/Windows/win.ini"]), /^Refused/);
  assert.match(await browse(root, ["file:///c/Windows/win.ini"]), /^Refused/);
  assert.match(String(parseBrowse([])), /^Usage/);
  assert.match(String(parseBrowse(["x.html", "--click"])), /incomplete/);
});
