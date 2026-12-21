import { bash } from "./bash.ts";
import { edit } from "./edit.ts";
import type { Tool } from "./types.ts";

// Two tools on purpose: a smaller schema in every request, and fewer choices for a weak model.
// Reading, searching and the code map all go through bash.
export const WORKER_TOOLS: Tool[] = [bash, edit];
export type { Tool, ToolCtx } from "./types.ts";
