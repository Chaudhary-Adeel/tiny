// Shared test setup. Import this first: it points TINY_HOME at a temp folder before config.ts loads.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGate, type Answer, type Mode } from "../src/safety/permissions.ts";

process.env.TINY_HOME = mkdtempSync(join(tmpdir(), "tiny-home-")); // never touch the real ~/.tiny-harness

export const tempDir = (name: string) => mkdtempSync(join(tmpdir(), `tiny-${name}-`));

// A gate with a scripted user. `asked` records every prompt the user would have seen.
export function scriptedGate(mode: Mode, answers: Answer[] = []) {
  const asked: string[] = [];
  const autoAllowed: string[] = [];
  const gate = createGate({
    mode: () => mode,
    ask: async (req) => {
      asked.push(req.action);
      return answers.shift() ?? "deny";
    },
    onAutoAllow: (req) => autoAllowed.push(req.action),
  });
  return { gate, asked, autoAllowed };
}

// A fake OpenAI client that streams scripted turns, then repeats the last one.
export function fakeClient(turns: Array<{ text?: string; calls?: Array<{ name: string; args: object | string }> }>, requests: any[] = []) {
  let i = 0;
  return {
    baseURL: "fake://",
    chat: {
      completions: {
        create: async (body: any) => {
          requests.push(body);
          const turn = turns[Math.min(i++, turns.length - 1)];
          return (async function* () {
            if (turn.text) yield { choices: [{ delta: { content: turn.text } }] };
            for (const [index, c] of (turn.calls ?? []).entries())
              yield { choices: [{ delta: { tool_calls: [{ index, id: `c${i}_${index}`, function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) } }] } }] };
          })();
        },
      },
    },
  } as never;
}

type Turn = { text?: string; calls?: Array<{ name: string; args: object | string }> };

// A fake client that answers by role: route(body) picks the turn from the request itself, so parallel
// subagents get consistent answers. turnOf counts the assistant turns already in that conversation.
export function routedClient(route: (role: "orchestrator" | "worker" | "reviewer", turnOf: number, body: any) => Turn) {
  return fakeClientFrom((body) => {
    const sys = String(body.messages[0]?.content ?? "");
    const firstUser = String(body.messages.find((m: any) => m.role === "user")?.content ?? "");
    const role = sys.includes("orchestrator") ? "orchestrator" : firstUser.startsWith("You review") ? "reviewer" : "worker";
    return route(role, body.messages.filter((m: any) => m.role === "assistant").length, body);
  });
}

export function fakeClientFrom(next: (body: any) => Turn) {
  return {
    baseURL: "fake://",
    chat: {
      completions: {
        create: async (body: any) => {
          const turn = next(body);
          return (async function* () {
            if (turn.text) yield { choices: [{ delta: { content: turn.text } }] };
            for (const [index, c] of (turn.calls ?? []).entries())
              yield { choices: [{ delta: { tool_calls: [{ index, id: `c${Math.random().toString(36).slice(2, 8)}`, function: { name: c.name, arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args) } }] } }] };
          })();
        },
      },
    },
  } as never;
}
