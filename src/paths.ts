// Where tiny-harness keeps its files. Dependency-free on purpose: the fast `tiny map` path imports it.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const HOME = process.env.TINY_HOME ?? join(homedir(), ".tiny-harness");

// Ablation switch for evals: TINY_OFF=fuzzy,syntax,done,outfile,rules turns those helpers off, so each one must
// earn its place against the same tasks.
export const off = (feature: string): boolean => (process.env.TINY_OFF ?? "").split(",").map((s) => s.trim()).includes(feature);

// Per-project cache folder, outside the project: ~/.tiny-harness/projects/<name>-<hash>
export const projectDirPath = (root: string) =>
  join(HOME, "projects", `${basename(root)}-${createHash("sha1").update(root.toLowerCase()).digest("hex").slice(0, 6)}`);

export function projectDir(root: string): string {
  const dir = projectDirPath(root);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// Command output too long for the context, and background job logs: the agent reads these with grep, tail or sed -n,
// so they count as inside the project for permissions.
export const outDir = (root: string) => join(projectDirPath(root), "out");
