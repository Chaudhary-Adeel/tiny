export const MODES = ["ask", "auto", "deny"];
/**
 * ask  - prompt the user for anything outside the project, dangerous or opaque ("always" remembers it for the session)
 * auto - allow everything without prompting (still reported to the UI)
 * deny - refuse anything that would need a prompt (headless default: nobody is there to answer)
 */
export function createGate(opts) {
    const session = opts.granted ?? new Set(); // reason keys the user said "always" to
    return {
        grants: () => [...session],
        async check(req) {
            const open = req.reasons.filter((r) => !isGranted(session, r.key));
            if (!req.reasons.length)
                return { allowed: true, by: "inside" };
            if (!open.length)
                return { allowed: true, by: "session" };
            const mode = opts.mode();
            if (mode === "auto") {
                opts.onAutoAllow?.(req);
                return { allowed: true, by: "mode" };
            }
            if (mode === "deny")
                return { allowed: false, by: "mode" };
            const answer = await opts.ask({ ...req, reasons: open });
            if (answer === "always")
                open.forEach((r) => session.add(r.key));
            return { allowed: answer !== "deny", by: "user" };
        },
    };
}
// "outside:C:/x" also covers everything under C:/x.
function isGranted(session, key) {
    if (session.has(key))
        return true;
    if (!key.startsWith("outside:"))
        return false;
    const norm = (k) => k.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const k = norm(key);
    return [...session].some((g) => g.startsWith("outside:") && k.startsWith(norm(g) + "/"));
}
export const denialMessage = (req, d) => `Permission denied (${req.reasons.map((r) => r.detail).join("; ")}). ` +
    (d.by === "mode"
        ? "This run cannot ask the user. Stay inside the project folder, or tell the user what you need and why."
        : "The user said no. Stay inside the project folder or ask the user how to proceed.");
