// The permission gate. Every tool action that raises a Reason passes through here, and only here.
import type { Reason } from "./analyze.ts";

export type Mode = "ask" | "auto" | "deny";
export const MODES: Mode[] = ["ask", "auto", "deny"];
export type Answer = "once" | "always" | "deny";

export type PermissionRequest = { tool: string; action: string; reasons: Reason[] };
export type Decision = { allowed: boolean; by: "inside" | "mode" | "session" | "user" };

export type Gate = {
  check: (req: PermissionRequest) => Promise<Decision>;
  grants: () => string[];
};

/**
 * ask  - prompt the user for anything outside the project, dangerous or opaque ("always" remembers it for the session)
 * auto - allow everything without prompting (still reported to the UI)
 * deny - refuse anything that would need a prompt (headless default: nobody is there to answer)
 */
export function createGate(opts: {
  mode: () => Mode; // read on every check, so /mode takes effect immediately
  ask: (req: PermissionRequest) => Promise<Answer>;
  onAutoAllow?: (req: PermissionRequest) => void;
  granted?: Set<string>; // share "always" answers between gates (the app's tasks); default: this gate's own
}): Gate {
  const session = opts.granted ?? new Set<string>(); // reason keys the user said "always" to

  return {
    grants: () => [...session],
    async check(req) {
      const open = req.reasons.filter((r) => !isGranted(session, r.key));
      if (!req.reasons.length) return { allowed: true, by: "inside" };
      if (!open.length) return { allowed: true, by: "session" };

      const mode = opts.mode();
      if (mode === "auto") {
        opts.onAutoAllow?.(req);
        return { allowed: true, by: "mode" };
      }
      if (mode === "deny") return { allowed: false, by: "mode" };

      const answer = await opts.ask({ ...req, reasons: open });
      if (answer === "always") open.forEach((r) => session.add(r.key));
      return { allowed: answer !== "deny", by: "user" };
    },
  };
}

// "outside:C:/x" also covers everything under C:/x.
function isGranted(session: Set<string>, key: string): boolean {
  if (session.has(key)) return true;
  if (!key.startsWith("outside:")) return false;
  const norm = (k: string) => k.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const k = norm(key);
  return [...session].some((g) => g.startsWith("outside:") && k.startsWith(norm(g) + "/"));
}

export const denialMessage = (req: PermissionRequest, d: Decision): string =>
  `Permission denied (${req.reasons.map((r) => r.detail).join("; ")}). ` +
  (d.by === "mode"
    ? "This run cannot ask the user. Stay inside the project folder, or tell the user what you need and why."
    : "The user said no. Stay inside the project folder or ask the user how to proceed.");
