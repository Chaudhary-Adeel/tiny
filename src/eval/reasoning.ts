// Live check, needs a key: does a provider that returns reasoning (DeepSeek thinking mode, vLLM reasoning parsers)
// accept old reasoning shortened by compaction, and does it require it at all?
//   npm run check:reasoning -- deepseek:deepseek-flash
// Not part of npm test: it calls the real API (three small requests).
import { loadConfig, resolveModel } from "../config.ts";

const spec = process.argv[2] ?? loadConfig().model;
const { client, model } = resolveModel(loadConfig(), spec);
const tools = [{
  type: "function" as const,
  function: { name: "add", description: "Add two numbers", parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } },
}];
const ask = async (messages: unknown[]) => (await client.chat.completions.create({ model, messages: messages as never, tools })).choices[0].message as Record<string, any>;

// A small puzzle, so the model actually thinks before the tool call (trivial asks can come back with empty reasoning).
const task = { role: "user", content: "A shop sells pens at 3 for 7 euros. Work out what 12 pens cost, then use the add tool to add that to 15, and tell me the total in one sentence." };
const first = await ask([task]);
if (typeof first.reasoning_content !== "string") { // an empty string still counts: the provider has the field
  console.log(`${spec} returned no reasoning_content: nothing to check, compaction does not touch reasoning here.`);
  process.exit(0);
}
if (!first.tool_calls?.length) {
  console.log(`${spec} answered without calling the tool; run the check again.`);
  process.exit(1);
}
const history = (reasoning?: string) => [
  task,
  { role: "assistant", content: first.content ?? null, tool_calls: first.tool_calls, ...(reasoning !== undefined && { reasoning_content: reasoning }) },
  ...first.tool_calls.map((c: { id: string }) => ({ role: "tool", tool_call_id: c.id, content: "5" })),
];
const attempt = async (label: string, reasoning?: string) => {
  try {
    const r = await ask(history(reasoning));
    console.log(`accepted  ${label}: ${r.tool_calls?.length ? `calls ${r.tool_calls.map((c: any) => `${c.function.name}(${c.function.arguments})`).join(", ")}` : String(r.content ?? "").slice(0, 80)}`);
    return true;
  } catch (e) {
    console.log(`rejected  ${label}: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    return false;
  }
};

console.log(`${spec}: ${first.reasoning_content.length} chars of reasoning on the tool turn${first.reasoning_content ? "" : " (empty: run again for a fuller test)"}`);
const full = await attempt("full reasoning sent back");
const shortened = await attempt("shortened reasoning (what compaction sends)", `[compacted: ${first.reasoning_content.length} chars]`);
const omitted = await attempt("reasoning left out", undefined);
console.log(
  !full ? "Even the full history was rejected: check the model id and key."
  : shortened ? "Compaction may shorten old reasoning for this provider: it saves tokens on long runs."
  : "This provider wants old reasoning unchanged. The harness detects that on the first refusal, restores it and keeps it whole.",
);
if (!omitted) console.log("Leaving reasoning out is refused, as the docs say: the harness sends it back on every turn.");
process.exit(full ? 0 : 1);
