# tiny-harness: what is missing and what to build next

Research notes, December 2026. Goal: the best coding harness for small open models, judged by three rules:

1. **Minimal.** Every feature must pay for itself. No new tool unless the shell cannot do the job.
2. **Saves tokens.** Measure cost per *solved* task, not per request.
3. **Best outcome.** A change ships only if the evals improve or hold at lower cost.

> Status: P0 (items 1–6) is implemented on this branch: fuzzy edit, syntax check on edit, long output saved to a file,
> background commands, the done gate and `AGENTS.md`. Each can be turned off for evals with `TINY_OFF`.

---

## 1. What the field has learned (2024–2026)

| Finding | Source | What it means for tiny |
|---|---|---|
| The harness alone moves scores a lot. LangChain went from 52.8 to 66.5 on Terminal-Bench 2.0 with the model fixed; the gains came from self-verification, local-context onboarding, loop detection and a "reasoning sandwich". | LangChain, Feb 2026 | tiny's verify gate and doom-loop guard are on the right track. Add a completion check against the task and per-phase reasoning. |
| Heavy harnesses cost 3–5x more per task while accuracy was within 2% of a ~100-line harness. Multi-subagent "committees" added noise-level gains at up to 8x cost. | Berkeley HarnessTax / Surge AI, via yage.ai, Nov 2026 | Keep the tool list and prompt small. Use subagents only for genuinely parallel work (tiny already says this). |
| Cheap plumbing wins: write long command output to a file with a short preview, move slow commands to the background instead of killing them, append-only summarisation that keeps the prefix cache. Together about a third lower cost per run. | FireFlash, Terminal-Bench 4.0 | Three concrete, minimal changes for tiny (see P1). |
| An end-of-turn completion check and test-first spec clarification were the only workflow add-ons with clear gains. | yage.ai summary | Turn the verify gate into a "done?" check against the original task. |
| Predefined tools help models that are weak at bash; bash-capable models do as well with bash only, at lower cost. Planning helps weaker models' accuracy and mostly saves cost for strong ones. Context management matters most at small windows (35.7-point gap at 32k, 2.7 at 128k). | Empirical Study of Harness Design, Sept 2026 | Small models with 32k context are exactly tiny's target: compaction quality is the biggest lever. Offer a short plan step for weak models. |
| A small model reached 61.6% on Terminal-Bench 2.0 with: one loop, a 3–5 step plan tool, few tools, output capped with head+tail, **fuzzy patch matching** (exact → trailing-space-stripped → all-space-stripped), transport retries, one nudge after a stall, deadline countdowns as user messages. Fuzzy matching "removed most patch failures". | Barakhov, May 2026 | Fuzzy fallback in `edit` is the cheapest big win for small models. |
| SWE-agent: run a linter on every edit and refuse edits that break syntax; give a windowed file viewer instead of raw `cat`. | SWE-agent (NeurIPS 2024) | Lint-on-edit fits tiny's `edit` tool with zero extra tools. |
| Edit format matters by model size: search/replace is best for strong models; modified udiff variants were best for smaller models. Function-call edits did worse than plain-text formats in Aider's tests. | Diff-XYZ (JetBrains), Aider | Keep exact-match edit as default, add an eval comparing an optional udiff mode on small models. |
| Long-running work: compaction is not enough. Use an initializer session that writes a progress file, a JSON feature list (models overwrite JSON less) and a git commit; each later session makes incremental progress and leaves a clean state. Main failure: a later session sees progress and declares the job done. | Anthropic, "Effective harnesses for long-running agents" | tiny's `STATUS.md` + notes are close; add a machine-checked task list and "not done until every item passes". |
| Harnesses converged on: shell-centric tools, shorter prompts, session storage with resume after crash, mid-turn input queued to step boundaries, one loop service serving several front ends, enforcement in code not prompts, trace every step. | Arize, Dec 2026 | tiny has most of the first half; missing are durable sessions, a shared loop service and traces. |
| Repo maps: Aider ranks symbols with tree-sitter + personalised PageRank to fit a token budget. | Aider | `tiny map` exists; rank it by relevance to the files in play instead of printing everything. |
| `AGENTS.md` is the cross-tool convention for project instructions, read from the nearest directory. | agents.md | Read it; cheap and expected by users. |
| OS sandboxes: Codex uses Seatbelt (macOS) and Landlock + seccomp (Linux), network off by default in workspace-write mode. | OpenAI Codex docs | tiny's README admits its gate is text analysis only. |

---

## 2. Gap list: what tiny does not have yet

Ranked by (outcome gain × token saving) ÷ complexity. **P0 = do first.**

### P0: small changes, large effect (done)

1. **Fuzzy fallback in `edit`.** If the exact snippet does not match, retry with trailing whitespace stripped, then
   with leading/trailing whitespace per line stripped; accept only if exactly one match. On failure, return the
   3 closest lines with line numbers so the model can fix the snippet without `cat`-ing the file again.
   *Saves:* failed-edit loops, which are the most common small-model waste.
2. **Lint/parse on edit.** After each edit, run a fast syntax check for the file type (`node --check`, `tsc --noEmit`
   on that file if cheap, `python -m py_compile`, `go vet` …, chosen by extension, configurable). If syntax broke,
   reject the edit and return the error. *Saves:* the whole "broke the file, ran tests, read error, re-read file" cycle.
3. **Long output to file + preview.** Output over the cap is saved to `.tiny/out/<n>.txt` (outside the project, in
   `~/.tiny-harness`), and the model gets head + tail + the path. It can `grep`/`sed -n` the file instead of
   re-running the command. *Saves:* re-runs of slow commands.
4. **Background commands.** `bash` gets an optional `background: true` (or a timeout that detaches instead of
   killing): returns a job id; `tiny job <id>` shows status/tail. Builds, dev servers and test suites stop being
   killed half-way. Ban `sleep` polling in the prompt.
5. **Completion check ("done gate").** When the agent says it is finished, the harness asks once: "List each
   requirement from the task and the command/output that proves it." No new tool; one extra short turn. Evidence
   shows this is the best-value workflow add-on.
6. **Read `AGENTS.md`** (nearest to cwd, then parents) into the first user message, capped. Not into the system
   prompt, so the cache prefix stays identical across projects.

### P1: long-running tasks

7. **Durable sessions.** Append every message to `~/.tiny-harness/projects/<p>/sessions/<id>.jsonl` as it happens.
   `tiny resume [--last|<id>]` rebuilds the session after a crash, closed terminal or reboot. Today a crash loses
   the conversation; only notes survive.
8. **Task ledger for long runs.** For tasks the orchestrator plans, write `tasks.json` (id, goal, check command,
   status). A step is `done` only when its check passes, and the main agent cannot report "finished" while any
   item is not done. Fixes the "declares victory early" failure.
9. **Smarter compaction for small windows.** Current behaviour drops the oldest messages past 1.5x `compactAt`.
   Instead, staged: (a) elide old tool output (already done), (b) then replace the dropped span with a short
   *structured* summary (task, decisions, files changed, open problems, next step) written by the same model,
   appended, never rewriting the prefix. The 2026 study found "elide first, summarise second" the cheapest
   strategy with equal success. Make `compactAt` default to a fraction of the model's real context (e.g. 60%) instead
   of a fixed 90k, since a 32k local model never reaches 90k.
10. **Budget awareness.** Inject short countdown messages as *user* messages (not system prompt, keeps cache):
    "step 60 of 80", "~20k tokens of context left", "time left 10 min" when a limit is set.
11. **Stuck detection that counts progress, not just file changes.** 40 steps without a changed file also fires on
    legitimate investigation. Count "new information" too: a command with new output, a test count that changed.
12. **Reasoning sandwich / role models.** Config `models: { plan, code, verify }`. Use the stronger or higher-reasoning
    setting for planning and verification, the cheap one for implementation. LangChain's single-model version of
    this was worth several points over "max reasoning everywhere", which timed out.

### P2: multi-project and multi-chat

Today: one memory dir per project, one prompt history per project, a shared claims board, `/cd` to switch.
What is missing for many projects and many chats at once:

13. **Named chats per project.** `tiny chats` lists sessions in this project (title, last active, tokens, status);
    `/new`, `/resume <id>`, `/fork <id>` (copy history into a new chat, like Codex `thread/fork`). Each chat keeps its
    own conversation file (item 7) but shares project notes and claims.
14. **One background service, many front ends.** A small `tiny serve` daemon (Unix socket) owns all running
    sessions across projects. The TUI, `tiny run` and a future editor plugin are just clients. Benefits: plans keep
    running when the terminal closes, `tiny ps` shows every running agent in every project, and one place enforces
    claims and rate limits for the provider. Keep it optional: without the daemon, tiny works as today.
15. **Worktree per chat (opt-in).** `tiny --worktree` starts a chat in its own git worktree/branch, so two chats in one
    repo never fight over files; merging back is a normal git merge. `vote` already uses worktrees, so the code exists.
16. **Global inbox.** When a background plan in project A finishes while you are in project B, show a one-line
    notice and keep its report waiting in A's chat.
17. **User-level notes.** `~/.tiny-harness/notes/` for preferences that apply to every project (style, test habits),
    indexed like project notes and loaded the same way.
18. **Claim files changed by bash.** The README lists this as a known limit. Snapshot `git status --porcelain` (or
    mtimes for non-git) before and after each bash call and claim what changed.

### P3: safety and trust

19. **Opt-in OS sandbox.** Linux: `bwrap`/Landlock with the project writable, home read-only, network off unless
    allowed. macOS: `sandbox-exec` profile. Falls back to today's text analysis when unavailable. This turns
    `auto` mode from "trust the regexes" into an enforced boundary.
20. **Checkpoints / undo.** Before each turn, snapshot changed files (cheap: `git stash create` in git repos, copies
    otherwise). `/undo` restores the last turn's files. Lets users run `auto` mode with confidence.
21. **Secret guard on output.** Mask values that look like API keys in tool output before they go to the model or logs.

### P4: measurement (needed to prove any of the above)

22. **Traces.** Write each step (prompt tokens, cached tokens, tool, duration, result size, guard that fired) to
    `trace.jsonl`. `tiny trace` summarises: where tokens went, which guard fired most, failed edits.
23. **Cost per solved task** as the main eval number, next to pass rate.
24. **External benchmark slice.** A runner for a fixed 20–30 task subset of Terminal-Bench 2.x or SWE-bench Lite in
    Docker, so changes are compared with published harnesses, not only tiny's own evals.
25. **Ablation flags.** Every guard (verify gate, trim pass, doom-loop, fuzzy edit, lint-on-edit) gets an off switch
    for evals, so each one has to earn its place.

---

## 3. Things *not* to add (they cost tokens without proven gains)

- **More tools** (`read_file`, `list_files`, `grep` as tools). Harnesses are moving to shell-only; tiny's two-tool
  design is already the leaner choice. Exception: only if an eval shows a specific small model cannot use bash for it.
- **MCP servers loaded by default.** Tool schemas sent on every request break the "small static prefix" rule. If MCP is
  added, load it lazily: one `tiny mcp <server> <tool> <json>` agent command, schemas fetched on demand.
- **Multi-agent review committees** for ordinary tasks. Keep `pair`/`vote` as explicit strategies only.
- **Long "be careful/be thorough" prompts.** Behaviour should be enforced in code (gates), not in prose.
- **A vector database / embeddings index.** `tiny find` + ranked `tiny map` + `grep` cover lookups at far lower cost.

---

## 4. Long-running tasks: assessment

| Area | Today (per README) | Verdict |
|---|---|---|
| Unlimited steps, retries with backoff for 429/5xx | Yes | Good |
| Compaction | Elides old output; hard-drops oldest past 1.5x `compactAt` | Good for big windows; lossy for 32k models (item 9) |
| Memory across sessions | `STATUS.md`, notes index, handoff notes | Good base; no machine-checked task list (item 8) |
| Crash / closed terminal | Conversation lost; notes survive | Gap (item 7) |
| Slow commands | Killed at timeout | Gap (item 4) |
| "Declared done too early" | Verify gate checks that *something* ran | Partial (items 5, 8) |
| Stuck detection | 40/80 steps without file changes | Too coarse (item 11) |
| Cost visibility | Cached share in footer, tokens per eval pass | Partial (items 22, 23) |

**Overall:** strong for tasks that fit in one sitting (the verify gate, trim pass, doom-loop guard and cache-friendly
prompt are already ahead of most open harnesses). For multi-hour or multi-day work, the weak points are durability
(no resume), lossy compaction on small windows, killed long commands, and no hard "done" definition.

## 5. Suggested order of work

1. P0 items 1–6 (one PR each, each with an eval before/after).
2. Traces + cost-per-solved-task (22, 23), so P1 changes can be measured.
3. Durable sessions + resume (7), then named chats/fork (13).
4. Task ledger and staged compaction (8, 9), budget messages (10).
5. Daemon, worktree-per-chat, inbox (14–16) once sessions are durable.
6. Sandbox and checkpoints (19, 20).

## Sources

- LangChain, *Improving Deep Agents with harness engineering* (Feb 2026): https://www.langchain.com/blog/improving-deep-agents-with-harness-engineering
- *An Empirical Study of Harness Design for Coding Agents* (Sept 2026): https://www.alphaxiv.org/abs/2609.20804
- *Why agent harnesses keep getting more complex — and which tricks work* (Nov 2026): https://yage.ai/share/agent-harness-tricks-benchmark-en-20261109.md
- Barakhov, *How far can a small coding model go with a better harness* (May 2026): https://dev.to/dmitry_barakhov/how-far-can-a-small-coding-model-go-with-a-better-harness-18lb
- Arize, *The evolution of the internals of coding agent harnesses*: https://arize.com/blog/the-evolution-of-the-internals-of-coding-agent-harnesses
- Anthropic, *Effective harnesses for long-running agents*: https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents
- SWE-agent ACI: https://princeton-nlp.github.io/SWE-agent/background/aci
- Diff-XYZ benchmark (edit formats by model size): https://arxiv.org/html/2510.12487v2
- Aider edit formats: https://aider.chat/docs/llms/editing-format.html ; repo map: https://deepwiki.com/Aider-AI/aider/4.1-repository-mapping
- Agentic Harness Engineering (Terminal-Bench 2, 69.7 → 77.0): https://arxiv.org/html/2604.25850v2
- Codex sandboxing: https://developers.openai.com/codex/concepts/sandboxing ; app-server threads (start/resume/fork): https://developers.openai.com/codex/app-server
- AGENTS.md: https://github.com/coder/agents.md
