// Static analysis of a tool action: which permission reasons does it raise?
// shortcut: this reads the command text, it does not sandbox the process. A command can still hide its target
// (variables, generated paths, symlinks). For untrusted work, run tiny inside a container or VM.
import { isAbsolute, relative, resolve } from "node:path";
import { outDir } from "../paths.ts";

export type ReasonKind = "outside" | "danger" | "opaque";
export type Reason = { kind: ReasonKind; detail: string; key: string }; // key: what an "always allow" remembers

const DANGER: [RegExp, string][] = [
  [/\brm\s+(\S+\s+)*?(-\w*[rRf]\w*|--recursive|--force)\b/, "recursive or forced delete"],
  [/\bgit(\s+-[cC]\s+\S+)*\s+(push|reset\s+--hard|clean\s+-\w*f|checkout\s+--\s|branch\s+-D)/, "git history or remote change"],
  [/\b(sudo|su|shutdown|reboot|mkfs|diskpart|format)\b|\bdd\s+if=/, "system-level command"],
  [/\b(curl|wget|iwr|Invoke-WebRequest)\b[^|]*\|\s*(ba|z)?sh\b|\biex\b/i, "runs code downloaded from the internet"],
  [/\b(chmod|chown)\s+-R\b/, "recursive permission change"],
  [/\b(npm|pnpm|yarn)\s+publish\b/, "publishes a package"],
];

// Commands whose real target the text does not show: inline interpreters and shells inside the shell.
const OPAQUE: [RegExp, string][] = [
  [/\b(node|deno|bun)\s+(-e|--eval|-p|--print)\b/, "inline JavaScript"],
  [/\b(python3?|py|perl|ruby|php)\s+(-\w*[ce]\b|-)/, "inline script"],
  [/\b(ba|z|da)?sh\s+-\w*c\b|\beval\b/, "nested shell"],
  [/\b(powershell|pwsh)(\.exe)?\b|\bcmd(\.exe)?\s+\/c\b/i, "Windows shell"],
];

// Harmless targets outside the project that every shell uses.
const ALWAYS_OK = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "nul"]);

// Git Bash spells C:\x as /c/x.
export function toNative(p: string): string {
  const m = process.platform === "win32" && /^\/([a-zA-Z])(\/|$)(.*)$/.exec(p);
  return m ? `${m[1]}:/${m[3]}` : p;
}

// The path of a file:// URL. "/C:/x" is the drive path C:/x only on Windows; elsewhere it is the folder /C:.
export const fileUrlPath = (pathname: string): string =>
  process.platform === "win32" ? decodeURIComponent(pathname).replace(/^\/([a-zA-Z]:)/, "$1") : decodeURIComponent(pathname);

export function isInside(root: string, p: string): boolean {
  const rel = relative(root, resolve(root, toNative(p)));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const looksLikePath = (w: string) =>
  w.startsWith("/") || w.startsWith("~") || w.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(w) ||
  /(^|[\\/])\.\.([\\/]|$)/.test(w) || /\$\{?(HOME|USERPROFILE)\b|%\w+%/i.test(w);

// Path-looking words in a shell command: absolute, home-relative, climbing out with "..", file:// URLs,
// and paths glued to a short flag (-o/etc/x, -I../include).
export function pathsIn(command: string): string[] {
  const words = command
    .replace(/(["'])(.*?)\1/g, " $2 ") // unquote
    .split(/[\s;|&<>()`]+|(?<=^|\s)\w+=|--[\w-]+=/) // split on shell syntax, VAR=, --flag=
    .filter(Boolean);
  const out: string[] = [];
  for (const w of words) {
    const file = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(w);
    if (file) out.push(fileUrlPath(file[1]));
    else if (/^[a-z][\w+.-]*:\/\//i.test(w)) continue; // web URL
    else if (/^-[A-Za-z]+./.test(w) && !w.startsWith("--")) {
      const glued = w.replace(/^-[A-Za-z]+/, "");
      if (looksLikePath(glued)) out.push(glued);
    } else if (!w.startsWith("-") && looksLikePath(w)) out.push(w);
  }
  // A bare `cd`, `cd ~` or `cd -` leaves the project without naming a path.
  if (/(^|[;&|(\n]\s*)cd(\s+(~|-))?\s*($|[;&|)\n])/.test(command)) out.push("~");
  return out;
}

export function outsideReasons(root: string, paths: string[]): Reason[] {
  return paths
    .filter((p) => !ALWAYS_OK.has(p.toLowerCase()) && !(isAbsolute(toNative(p)) && isInside(outDir(root), p)))
    .filter((p) => /[~$%]/.test(p[0] ?? "") || /\$\{?(HOME|USERPROFILE)|%\w+%/i.test(p) || !isInside(root, p))
    .map((p) => {
      const full = /^[~$%]/.test(p) ? p : resolve(root, toNative(p));
      return { kind: "outside" as const, detail: `outside the project: ${p}`, key: `outside:${full}` };
    });
}

// Drop shell comments so words inside them ("# powershell writes UTF-16") raise nothing.
// Quote-aware on purpose: in `echo "x #"; rm -rf /` the # is inside quotes and the rm must stay visible.
export function stripComments(command: string): string {
  let out = "";
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === "\\" && quote !== "'") out += c + (command[++i] ?? "");
      else {
        if (c === (quote === "$" ? "'" : quote)) quote = "";
        out += c;
      }
    } else if (c === "$" && command[i + 1] === "'") {
      quote = "$"; // ANSI-C quote: ends at ', but \' inside does not end it
      out += "$'";
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else if (c === "\\") {
      out += c + (command[++i] ?? "");
    } else if (c === "#" && (i === 0 || /\s/.test(command[i - 1]))) {
      while (i < command.length && command[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return out;
}

// Relative paths resolve against root: the bash tool always starts there.
export function analyzeCommand(root: string, raw: string): Reason[] {
  const command = stripComments(raw);
  const reasons = outsideReasons(root, pathsIn(command));
  for (const [re, label] of DANGER) if (re.test(command)) reasons.push({ kind: "danger", detail: label, key: `danger:${label}` });
  for (const [re, label] of OPAQUE) if (re.test(command)) reasons.push({ kind: "opaque", detail: `${label}: its target cannot be checked`, key: `opaque:${label}` });
  return reasons;
}
