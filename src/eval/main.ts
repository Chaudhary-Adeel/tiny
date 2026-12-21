// Developer entry point: npm run eval [-- <filter>] [-- --solo]. Not a user command.
import { runEvals } from "./run.ts";

const args = process.argv.slice(2);
const filter = args.find((a) => !a.startsWith("--"));
console.log(await runEvals({ filter, solo: args.includes("--solo"), onResult: (r) => console.error(`${r.pass ? "✓" : "✗"} ${r.name} (${r.steps} steps, ${r.seconds}s)`) }));
