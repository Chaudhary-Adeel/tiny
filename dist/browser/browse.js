// `tiny browse <url> [actions]`: one browser run, for testing web apps. Uses the Edge or Chrome already
// installed (playwright-core, no browser download). Stateless on purpose: each call is a full scripted visit.
//   <url> may be a project file path (index.html), a file:// URL inside the project, or a web address.
//   --fill <selector>=<value>   --click <selector>   --wait <ms|selector>   --shot <file.png>   --text <selector>
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isInside } from "../safety/analyze.js";
import { truncate } from "../tools/types.js";
export function parseBrowse(argv) {
    const [url, ...rest] = argv;
    if (!url)
        return 'Usage: tiny browse <url> [--fill "sel=value"] [--click sel] [--wait ms|sel] [--shot file.png] [--text sel]';
    const actions = [];
    for (let i = 0; i < rest.length; i += 2) {
        const kind = rest[i]?.replace(/^--/, "");
        if (!["fill", "click", "wait", "shot", "text"].includes(kind) || rest[i + 1] === undefined)
            return `Unknown or incomplete option: ${rest[i]}`;
        actions.push({ kind, arg: rest[i + 1] });
    }
    return { url, actions };
}
export async function browse(root, argv) {
    const parsed = parseBrowse(argv);
    if (typeof parsed === "string")
        return parsed;
    // A project file ("index.html", "dist/app.html") opens as a file URL; anything else without a scheme is http.
    if (!/^[a-z]+:/i.test(parsed.url))
        parsed.url = existsSync(resolve(root, parsed.url)) ? pathToFileURL(resolve(root, parsed.url)).href : `http://${parsed.url}`;
    if (!allowedUrl(root, parsed.url))
        return "Refused: file:// URL outside the project folder.";
    let pw;
    try {
        pw = await import("playwright-core");
    }
    catch {
        return "Browser support is missing: run npm install in the tiny-harness folder.";
    }
    let browser;
    for (const channel of ["msedge", "chrome", undefined]) {
        try {
            browser = await pw.chromium.launch({ channel, headless: true });
            break;
        }
        catch { }
    }
    if (!browser)
        return "No browser found: install Edge or Chrome.";
    const log = [];
    try {
        const page = await browser.newPage();
        page.on("console", (m) => m.type() === "error" && log.push(`console error: ${m.text()}`));
        page.on("pageerror", (e) => log.push(`page error: ${e.message}`));
        page.on("requestfailed", (r) => log.push(`request failed: ${r.url()} (${r.failure()?.errorText})`));
        page.on("response", (r) => r.status() >= 400 && log.push(`HTTP ${r.status()}: ${r.url()}`));
        const res = await page.goto(parsed.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
        let scope = "body";
        for (const a of parsed.actions) {
            if (a.kind === "fill") {
                const eq = a.arg.indexOf("=");
                await page.fill(a.arg.slice(0, eq), a.arg.slice(eq + 1), { timeout: 10_000 });
            }
            else if (a.kind === "click") {
                await page.click(a.arg, { timeout: 10_000 });
                await page.waitForLoadState("domcontentloaded").catch(() => { });
            }
            else if (a.kind === "wait") {
                if (/^\d+$/.test(a.arg))
                    await page.waitForTimeout(Number(a.arg));
                else
                    await page.waitForSelector(a.arg, { timeout: 10_000 });
            }
            else if (a.kind === "shot") {
                const file = resolve(root, a.arg);
                if (!isInside(root, file))
                    return "Refused: screenshot path outside the project folder.";
                if (!allowedUrl(root, page.url()))
                    return "Refused: the page navigated to a file outside the project folder.";
                await page.screenshot({ path: file, fullPage: true });
                log.push(`screenshot saved: ${relative(root, file)}`);
            }
            else
                scope = a.arg;
        }
        // A project page can script its way to file:///C:/Users/... ; never print a file from outside.
        if (!allowedUrl(root, page.url()))
            return "Refused: the page navigated to a file outside the project folder.";
        const found = await page.$(scope);
        if (!found)
            log.push(`no element matches "${scope}"`);
        const text = found ? (await found.innerText()).replace(/\n{3,}/g, "\n\n").trim() : "";
        return [
            `${res?.status() ?? "?"} ${page.url()}  "${await page.title()}"`,
            ...log.slice(0, 20),
            "",
            truncate(text || "(no visible text)", 4000),
        ].join("\n");
    }
    catch (e) {
        return [`Error: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`, ...log.slice(0, 10)].join("\n");
    }
    finally {
        await browser.close();
    }
}
// file:// only inside the project (any drive letter, Git Bash /c/ too); web URLs are fine.
function allowedUrl(root, url) {
    if (!url.startsWith("file:"))
        return true;
    const p = decodeURIComponent(new URL(url).pathname).replace(/^\/([a-zA-Z]:)/, "$1");
    return isInside(root, p);
}
