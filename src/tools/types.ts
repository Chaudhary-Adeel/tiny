import type { ChatCompletionFunctionTool } from "openai/resources/chat/completions";
import type { Who } from "../memory/board.ts";
import type { Gate } from "../safety/permissions.ts";

export type ToolCtx = {
  root: string; // the project folder; tools start here and should stay here
  memoryRoot?: string; // where notes and the board live, when root is a temporary worktree
  gate: Gate;
  signal?: AbortSignal;
  who?: Who; // which agent this is, for claims and the shared activity log
  seen?: Map<string, string>; // bash command -> last output the agent saw; lets repeats cost one line
  recordChange?: (path: string, added: number, removed: number, verified?: boolean) => void;
};

export type Tool = {
  def: ChatCompletionFunctionTool;
  run: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<string>;
};

// Keep the start and the end of long output: errors usually sit at the end.
export function truncate(s: string, max = 8000): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.3);
  return `${s.slice(0, head)}\n... [${s.length - max} chars cut] ...\n${s.slice(s.length - (max - head))}`;
}
