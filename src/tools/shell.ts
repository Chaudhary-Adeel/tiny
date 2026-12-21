// Which shell the bash tool runs. On Windows, plain "bash" on PATH is often WSL; prefer Git Bash next to git.exe.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

export type Shell = { file: string; args: (command: string) => string[]; name: "bash" | "powershell" };

function findShell(): Shell {
  const bash = (file: string): Shell => ({ file, args: (c) => ["-c", c], name: "bash" });
  if (process.env.TINY_SHELL) return bash(process.env.TINY_SHELL);
  if (process.platform !== "win32") return bash("/bin/bash");

  // git.exe can sit in Git\cmd, Git\bin or Git\mingw64\bin: walk up from each one to the Git root and use its bin\bash.exe.
  const gits = spawnSync("where.exe", ["git"], { encoding: "utf8" }).stdout?.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) ?? [];
  const candidates = gits.flatMap((g) => [1, 2, 3].map((up) => join(dirname(g), ...Array(up).fill(".."), "bin", "bash.exe")));
  const found = [...candidates, "C:\\Program Files\\Git\\bin\\bash.exe"].find(existsSync);
  if (found) return bash(found);
  return { file: "powershell.exe", args: (c) => ["-NoProfile", "-Command", c], name: "powershell" };
}

export const SHELL = findShell();
