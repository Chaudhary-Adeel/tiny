import { bash } from "./bash.js";
import { edit } from "./edit.js";
// Two tools on purpose: a smaller schema in every request, and fewer choices for a weak model.
// Reading, searching and the code map all go through bash.
export const WORKER_TOOLS = [bash, edit];
