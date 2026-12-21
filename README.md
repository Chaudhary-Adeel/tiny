# tiny-harness

**A minimal, model-agnostic coding agent for the terminal, built so that small open models do good work.**

[![Node.js](https://img.shields.io/badge/node-%E2%89%A522.18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](#license)

tiny-harness runs a coding agent against any OpenAI-compatible model: a local Ollama or LM Studio model, or a hosted
one (OpenRouter, OpenAI, Anthropic, DeepSeek). The harness does the work a weak model gets wrong: it checks every
edit, makes the agent verify its changes, stops loops, and keeps the prompt small and cache-friendly.

```
[0_0] tiny-harness · v0.1.0 · Muhammad Adeel (https://github.com/Chaudhary-Adeel/tiny)

 › make greet say Hello
   ✓ bash  tiny map  2 lines
   ✗ bash  cat ../secrets.txt  not allowed
   ✓ edit  src/app.ts  +1 −1
   ● Changes not verified yet: asked the agent to run a check.
   ✓ bash  grep -n Hello src/app.ts  1 line

   Done
   Updated greet in src/app.ts:
   • hi → Hello, …!

   changed  src/app.ts +1 −1
──────────────────────────────────────────────────────────────────────────────────
 › Ask for a change, or /help
 my-app · gemma:chat_model · ask                         13.7k tokens · 74% cached
```

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Usage](#usage)
- [How it works](#how-it-works)
- [Security and permissions](#security-and-permissions)
- [Development](#development)
- [License](#license)

## Features

- **Two tools only:** `bash` and `edit`, so the schema is small and a weak model has few ways to go wrong.
- **Guards in code, not in the prompt:** syntax check on every edit, a verify gate, a done gate, a trim pass, a doom-loop guard and stuck detection.
- **Token-saving by design:** a static, cacheable prompt, deduplicated output, outlines instead of huge files, saved long output and compaction.
- **Long runs:** no step limit, retries with backoff, background commands for servers and builds.
- **Several tasks at once:** each task in its own tab with its own conversation, folder and model; one list shows them all.
- **Orchestrator and subagents:** plans split into parallel steps (`solo`, `pair`, `vote`), with file claims so agents never edit the same file.
- **Shared project memory:** notes and plan status that every agent and every later session can read.
- **Permission gate:** actions outside the project, dangerous or opaque commands need your approval.
- **Any OpenAI-compatible provider:** local or hosted, switch with one command.

## Requirements

| Needed | Notes |
|---|---|
| [Node.js](https://nodejs.org) 22.18 or newer | `node --version` to check. npm 10 or newer comes with it. |
| git | To install from GitHub or GitLab, and for the agent's own git commands. On Windows, [Git for Windows](https://git-scm.com/download/win): the agent runs in its Git Bash. |
| A model | Local: [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai). Hosted: an API key for OpenRouter, OpenAI, Anthropic or DeepSeek. |
| Chrome or Edge (optional) | Only for `tiny browse`; the installed browser is used, nothing is downloaded. |

## Installation

Pick one way. Every way puts a `tiny` command on your `PATH`; check with `tiny help`.

### From GitHub with npm

```sh
npm install -g --install-links github:Chaudhary-Adeel/tiny
```

- `--install-links` makes npm copy the package into its global folder. Without it, a global install from git can
  leave `tiny` pointing at a temporary folder that npm has already deleted.
- The compiled `dist/` is committed, so nothing is built during the install: no install scripts, no dev dependencies.
- A branch or tag: add `#<name>`, for example `github:Chaudhary-Adeel/tiny#v0.1.0`.
- A private repository: use SSH (your SSH key must be added to GitHub):

  ```sh
  npm install -g --install-links git+ssh://git@github.com/Chaudhary-Adeel/tiny.git
  ```

### From GitLab with npm

The same command works with a GitLab repository. Replace `<namespace>` with your GitLab user or group:

```sh
# gitlab.com, public repository
npm install -g --install-links gitlab:<namespace>/tiny

# the same, as a full URL (also for a self-hosted GitLab)
npm install -g --install-links git+https://gitlab.com/<namespace>/tiny.git

# private repository: SSH, with your SSH key added to GitLab
npm install -g --install-links git+ssh://git@gitlab.com/<namespace>/tiny.git
```

For a branch or tag, add `#<name>` at the end. Prefer SSH for private repositories: a token written into an HTTPS URL
stays in your shell history.

### From the GitLab package registry

Publishing to GitLab's npm registry gives a ready-built package: no git, no build step and no extra flags when you
install it.

**Publish (once per version).** GitLab installs from the instance endpoint only for scoped names, so give the
package your namespace as its scope, then set the registry and a token in an `.npmrc` file next to `package.json`
(never commit the token itself):

```sh
npm pkg set name=@<namespace>/tiny-harness
```

```ini
# .npmrc
@<namespace>:registry=https://gitlab.com/api/v4/projects/<project_id>/packages/npm/
//gitlab.com/api/v4/projects/<project_id>/packages/npm/:_authToken=${GITLAB_TOKEN}
```

```sh
GITLAB_TOKEN=<token with api scope> npm publish
```

`<project_id>` is on the project's overview page in GitLab. For a self-hosted GitLab, use its domain instead of
`gitlab.com`.

**Install.**

```sh
npm config set @<namespace>:registry https://gitlab.com/api/v4/packages/npm/
# private project only: a token with read_api (or read_package_registry) scope
npm config set -- //gitlab.com/api/v4/packages/npm/:_authToken <token>
npm install -g @<namespace>/tiny-harness
```

### From npmjs.com

Once a version is published to the public npm registry (`npm publish`), installing is one command with no flags:

```sh
npm install -g tiny-harness
```

### From source (for development)

```sh
git clone https://github.com/Chaudhary-Adeel/tiny.git
cd tiny
npm install
npm link             # puts `tiny` on your PATH, pointing at this folder
```

From a clone you can also run the TypeScript directly, with no build: `npm start` (`node src/cli.ts`).

### With Docker

The container can reach only the project you mount. See [Run in a container](#run-in-a-container).

```sh
docker build -t tiny-harness .
```

### Update and uninstall

- **Update:** run the same install command again (add `#<tag>` for a specific version).
- **Uninstall:** `npm uninstall -g tiny-harness` (or `@<namespace>/tiny-harness`). Config, keys and per-project
  memory stay in `~/.tiny-harness`; delete that folder to remove them too.

### Troubleshooting

| Problem | Fix |
|---|---|
| `tiny: command not found` right after a git install | The install was made without `--install-links`. Uninstall and install again with it. |
| `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` | An old version without the build step is installed. Install again with one of the commands above. |
| `ENOTEMPTY` or `EPERM ... rmdir` on Windows | A failed earlier install left files that Windows still holds open. Stop any `node`/`tiny` process, close terminals and editors in that folder, delete `%APPDATA%\npm\node_modules\tiny-harness` (restart Windows if it will not go), then install again. |
| `tiny` is not found on Windows | Make sure npm's global folder (`npm prefix -g`) is on your `PATH`, then open a new terminal. |

## Quick start

```sh
ollama pull qwen2.5-coder:14b          # or any model your machine can run
tiny model ollama:qwen2.5-coder:14b
cd path/to/your/project
tiny                                   # opens the app in this folder
```

Hosted models: `tiny login openrouter`, then `tiny model openrouter:<model-id>`.
Any OpenAI-compatible server: `tiny connect mybox http://host:8000/v1 [--key]`.
Built-in providers: `ollama`, `lmstudio` (no key), `openrouter`, `openai`, `anthropic`, `deepseek`.

One task without the app: `tiny run "add a --verbose flag" --auto`.

## Usage

Full-screen app: answers render as markdown, each tool call is one line (details only on failure),
the mouse wheel or PgUp/PgDn scrolls, Esc stops the agent. To select text with the mouse hold Shift while dragging
(the app reports the wheel to itself, as full-screen terminal apps do).

### Several tasks at once

Every task can run in its own tab, at the same time as the others. Each tab has its own conversation, folder (`/cd`),
model (`/model`) and agents; a tab bar at the top shows them all once there is more than one.

| Key | Does |
|---|---|
| Ctrl+N or `/new [task]` | Open a new task tab (and start the task in it) |
| Ctrl+O or `/tasks` | The task list, one row per task: status, task, folder, model, running agents, time and tokens, with its last step under it. ↑/↓ choose, Enter opens, `n` new, `s` stops, `x` closes (twice for a running task), Esc back |
| Alt+1…9, Alt+←/→, `/tab <n>` | Switch tabs (Ctrl+←/→ too, where the terminal reports it) |
| `/close [n]` | Close a tab; a running task is stopped first |
| Esc | Stops the agents of the shown tab only; the other tabs keep running |
| Ctrl+C | Stops the shown tab; with nothing running there, quits (twice when other tabs still work) |

Tab markers: a spinner while it works, `?` when it waits for your permission, `✓` done, `✗` failed, `■` stopped,
`•` news you have not seen. A permission question only takes keys in its own tab: the status bar says
`task 2 needs you (Alt+2)`, so typing in one tab can never answer another tab's question. "Always" answers hold for
every tab until you quit. Tasks in the same folder share the board below: they see each other's file claims.

### Commands

`tiny help` in a terminal, `/help` in the app.

| Group | Commands |
|---|---|
| Session | `tiny`, `tiny run "<task>" [--auto]`, `/new [task]`, `/tasks`, `/tab <n>`, `/close [n]`, `/clear`, `/cd <folder>`, `/quit`, Esc stops the agent |
| Models | `model [provider:model]`, `models [provider]`, `providers` |
| Accounts | `login <provider>`, `logout <provider>`, `connect <name> <url> [--key]`, `disconnect <name>` |
| Agents | `agents [on\|off]` |
| Safety | `mode [ask\|auto\|deny]` |

Type `/` for the commands: Tab or Enter completes, ↑/↓ choose, and arguments complete too (`/model de` → `deepseek:`).

Models: every model you pick with `/model` is saved (the last 12). `/model` alone shows the active one and the saved
ones; `/models` shows them too, then asks every provider you can use (signed in, or local) for its models, the ones you
use first; `/models <provider>` lists all of that provider's models. `/model ` completes your saved models, and after
`/models` once, the provider's model ids too (`/model ollama:q` → `ollama:qwen2.5-coder:14b`).
↑/↓ on the prompt bring back what you typed before, per project and across restarts (`history.txt` in the project's
folder under `~/.tiny-harness`; API keys are never saved there). While subagents run, ↑/↓ on an empty prompt select one.

Start `tiny` in the project you want to change. A task that names another repository gets a hint to `/cd` there
first: from outside, every command needs a permission and the project's memory goes to the wrong place.

Built-in providers: `ollama`, `lmstudio` (no key), `openrouter`, `openai`, `anthropic`, `deepseek`.

### Agent-only commands

Inside the agent's shell only (`tiny help` does not list them): `tiny map`, `tiny find`, `tiny note`, `tiny notes`,
`tiny browse`, `tiny who`, `tiny msg`.

### Browser

`tiny browse <url|file> [--fill "sel=value"] [--click sel] [--wait ms|sel] [--shot file.png] [--text sel]`, inside the
agent's shell. One scripted visit per call; prints status, title, visible text, console errors and failed requests.
Uses the installed Edge or Chrome through `playwright-core`: no browser download.

### Images

Name an image file in a task (`the layout in shot.png is broken`) and it goes to the model with the text; so do
screenshots from `tiny browse --shot`. Only files inside the project, up to 5 MB (png, jpg, gif, webp). A model without
vision rejects them once; the harness then continues with text only.

## How it works

### How it keeps a weak model on track

| Mechanism | Where | What it does |
|---|---|---|
| Two tools only | `tools/` | `bash` and `edit`. A smaller schema per request, fewer choices for the model. |
| Exact-match edit | `tools/edit.ts` | Replace a snippet that must match once. No sed or heredoc mistakes. A snippet with wrong indentation, trailing spaces or plain newlines in a CRLF file still applies if it matches one place with whitespace ignored (re-indented to the file); a miss shows the closest lines, so the model does not read the file again. |
| Syntax check on edit | `tools/syntax.ts` | An edit that breaks the syntax of a JSON, TypeScript, JavaScript or Python file is refused with the parse error (unless the file was already broken). TypeScript is parsed in process by Node; nothing to install. |
| Verify gate | `core/agent.ts` | Changed files but ran nothing since? The agent is sent back once to check its work. Reading files back (`cat`, `grep`, `git diff`) does not count as a check. |
| Trim pass | `core/agent.ts` | After a checked change of 10+ lines, the agent is sent back once to review its own diff and cut what the task does not need; a trim that edits is checked again. Its report is kept. |
| Change ledger | `core/agent.ts` | Every turn ends with the files it touched: +/− lines for edits, and files bash created or changed (stray test files included). |
| Doom-loop guard | `core/agent.ts` | A third identical call with nothing changed since is blocked with a hint: back-to-back repeats and A,B,A,B loops (failing edit, `cat`, same edit). An edit, or a command that may change files, lets calls run again. |
| JSON repair | `core/agent.ts` | Fixes code fences and trailing commas in tool arguments. |
| Long runs | `core/agent.ts`, `core/session.ts` | No step limit by default (`maxIterations` in the config sets one; 0 is none). Rate limits, 5xx and network errors wait and retry with backoff (up to ~4 min). Past 1.5x `compactAt` the oldest messages are dropped, with a note to the agent. Stuck check: 40 steps in a row without a changed file get a nudge to change approach, 80 stop the agent as "stuck" (a subagent's stop is a failed step the orchestrator can replan). |
| Input | `ui/editor.ts` | Multi-line: Alt+Enter, Ctrl+J or `\` then Enter add a line; pasted text keeps its newlines. Alt+V (Ctrl+V where the terminal passes it) saves the clipboard image to `.tiny-paste/` and puts its path in the task, which sends it to the model. |
| Done gate | `core/agent.ts` | Before the main agent finishes a change it made itself, it is asked once to name, for each part of the task, the output that shows it is done. With a trim pass, in the same round trip. |
| Project instructions | `memory/notes.ts` | The nearest `AGENTS.md` (or `CLAUDE.md`), up to the git root, goes into the first task message (max 4,000 chars), not the system prompt: the cached prefix stays the same. |
| Working rules | `core/prompt.ts` | Think first, simplicity, surgical changes, verify, reuse before writing. |

### Agents: an orchestrator and subagents

With `agents on` (the default) the main agent has `bash`, `edit` and `run_plan`. Small or sequential work (a fix, a
release, a feature in a few files) it does itself: a subagent would only read the project again. Work that splits into
independent parts, or is large, it hands to `run_plan`; the harness runs the steps. Each step is a fresh subagent that
sees only its goal, so contexts stay small. A step that pushed, published or deleted is never retried, and `vote`
attempts may not do any of that.

In the app, plans run **in the background**: `run_plan` returns at once, the main agent tells you what started and
is free again. Ask it anything or start more work while the subagents run; when a plan ends its results come back
to the main agent as a message and it reports them. `tiny run` and the evals wait for plans instead.

| Strategy | What the harness does |
|---|---|
| `solo` | One worker, then the step's check command. On failure, one retry with the failure as feedback. |
| `pair` | Coder, then a reviewer that sees the diff and the check result and answers `VERDICT: APPROVE` or `CHANGES: …`. Up to 3 rounds; done only when approved **and** the check passes. |
| `vote` | Three workers at once, each in its own git worktree. The passing attempt with the smallest diff is applied. Falls back to solo outside git. |

Steps whose dependencies are done run in parallel. While they work the app shows a panel of the **active** agents
(finished ones leave; the header counts running, queued, done and failed), each with its strategy, goal, clock and
current action. **↑/↓ and Enter** switch the screen to that agent's own live conversation; **Esc** goes back to main.
Whatever you type while agents work is delivered to the agent on screen before its next step (to main otherwise).
Every finished step leaves a handoff note; `STATUS.md` tracks the plan. `agents off` gives one agent with `bash` and `edit`.

Agents run all at once by default; there is no queue. `agents max <n>` caps how many subagents work at a time across
every tab (the rest wait for a free one, and say so); `agents max off` removes the cap again.

Big projects stay responsive: after a bash command only files git reports as changed are checked (not the whole tree),
`tiny map <folder>` refreshes only that folder, the syntax check runs off the main thread, and the screen only draws the
messages that fit. On an 80,000-file repository eight parallel agents finish in about 8 s, where it took 33 s with
a 20 s freeze before.

### Shared memory

Per project, outside the project: `~/.tiny-harness/projects/<name>-<hash>/`.
`STATUS.md` (written by the harness) and `notes/INDEX.md` (one line per note) are given to every agent at the start
of a task; full notes are read on demand with `tiny notes <name>`. Agents add notes with `tiny note "<title>" <text>`.

### Several agents in one project

Parallel subagents, the tasks (tabs) of the app and several `tiny` sessions in the same folder share a board (outside the project):
- **Claims.** An agent that edits a file holds it until its run ends. Another agent that tries to edit it gets
  `Blocked: src/api.js is being changed by s1 · add the endpoint` and works on something else. Claims of a closed
  session are void.
- **Activity and messages.** Every edit is logged; agents can post `tiny msg "<text>"` and ask `tiny who`.
  Each task starts with who is changing what, and a running agent hears new changes between its steps.

Claims are taken atomically (create-only files), so two agents cannot both win the same file.
Limit: files changed through bash (scripts, generators) are logged at the end of a run but not claimed.

### Grammar-constrained repair

If a tool call's JSON is malformed, the same turn is requested again with that tool forced (`tool_choice`).
Servers with guided decoding (vLLM, llama.cpp, OpenAI) then produce arguments that match the tool's schema.
Where forcing is not allowed (DeepSeek and others in thinking mode), the model gets the JSON error as the tool result
and sends the call again.

### Saving tokens

| Technique | Effect |
|---|---|
| Static system prompt and tool list, append-only history | Same prefix every request, so provider prompt caches and local KV caches hit. The footer shows the cached share. |
| The cheapest lookup for the question | The prompt maps questions to tools: `tiny map` for layout, `tiny find` for a symbol, `grep` for exact text and non-code files, `sed -n` for a known range, git for state. Map and find come from a cached symbol index. |
| Output dedup | Re-running a command with identical output returns one line instead of the text again. |
| Big output degrades to the cheap view | Over 8,000 chars, `cat` of a whole source file returns its outline (every function with its line) and the first lines, with how to read a range: a big file costs about a fifth. Other long output keeps its start and end (where errors are) plus a hint to narrow it: `grep -l`, `--include`, `tiny find` or `tiny map`. The whole output is saved (last 20, outside the project) and its path given, so the agent greps it instead of running a slow command again. |
| Background commands | `bash` with `background: true` starts servers, watchers and long builds and returns at once with a log file that ends with `[exit N]`; jobs end with tiny. A start is not a check for the verify gate. |
| Compaction | Past `compactAt` (default 90,000 tokens, using the server's own count when it reports one), old tool output, the long arguments of old calls (an edit's snippets), long old replies, reasoning and images become short stubs; the words of a task stay. Call/result pairs and the last 6 results stay intact: one cache miss, then stable again. If the server still says the context is full, the harness compacts everything older and retries the step once. |
| Two-tool schema | Less schema text sent with every request. |
| Reasoning sent back | Providers that return `reasoning_content` (DeepSeek thinking mode, vLLM reasoning parsers) get it back on later turns, as DeepSeek requires with tools. Compaction shortens old reasoning; if a provider refuses that, the harness restores it whole and stops shortening. `npm run check:reasoning -- <provider:model>` tests a provider live. |
| Silent truncation detected | Some local servers (Ollama past its `num_ctx`) cut a long prompt without an error. When the server counts far fewer tokens than were sent, the session compacts to stay below what it kept. |
| Bounded memory | Agents read only the tail of the shared activity log; it rotates at 1 MB. The notes index lists the newest notes first, so the part that fits in the context is the recent part. |

Prompt caching depends on the provider: the footer's cached share shows whether it works. Anthropic's OpenAI-compatible
endpoint may not cache; if the share stays at 0 %, use a provider or server that does.

## Security and permissions

The agent works inside the folder you start it in. An action needs permission when it:
- touches a path outside the project (`../x`, `/etc`, `~`, `$HOME`, `C:\…`, also for `edit`),
- looks dangerous (`rm -rf`, `git push`, `sudo`, `curl | sh`, `npm publish`, …),
- hides its target (`node -e`, `python -c`, `bash -c`, `eval`, `powershell`).

| Mode | Behaviour |
|---|---|
| `ask` (app default) | Prompt each time: `y` once, `a` always for this session (covers the folder and everything under it), `n` deny. |
| `auto` | Allow without asking; each such action is still shown. |
| `deny` (`tiny run` default) | Refuse; the agent is told to stay inside the project. `tiny run --auto` switches to auto. |

The agent cannot widen its own permissions: inside its shell `tiny` runs only the agent commands (any other
`tiny` call is refused there), and the app keeps the mode in memory, so only your own `/mode` changes it.
Its shell has no stdin, and Esc or a timeout kills the whole process tree, so a stuck command cannot hang the app.

### Run in a container

**Limit:** this is analysis of the command text, not an OS sandbox. A command can still reach outside through
variables or generated paths. For untrusted or unattended work, run it in a container, where only the project is reachable:

```sh
docker build -t tiny-harness .
docker run -it --rm -v "$PWD:/work/$(basename "$PWD")" -w "/work/$(basename "$PWD")" \
  -v "$HOME/.tiny-harness:/root/.tiny-harness" tiny-harness            # add: run "<task>" --auto
```

Each project is mounted under its own name, so its notes and memory stay its own. A model server on your machine
is `host.docker.internal` from inside: `tiny connect host http://host.docker.internal:11434/v1`. No browser in the image.

## Development

```sh
npm test          # offline, no network
npm run eval      # the eval suite against the configured model
npm run typecheck # strict type check, no output
npm run compile   # compile src/ to dist/; commit dist/ with any change to src/
```

### Evals

`npm run eval [-- <filter>] [-- --solo]` (a developer tool, not a user command) runs `evals/*`: fixed tasks (fix a bug, implement from tests, find a fact among decoys,
a question about a function that does not exist, a multi-file rename, a browser task, a bug deep in a 2,000-line file) and long-run tasks: `many-files` (nine files,
one change across all of them), `plan-deps` (a module built on another), `release` (bump the version everywhere, CHANGELOG, commit) and `resume` (two fresh sessions:
the second knows only what the first left in the project notes). A task may set `prompts` instead of `prompt`
(one fresh session each). Compaction itself is covered by the unit tests. Each has a machine check; the agent's last reply is checked for the question tasks. The summary reports tokens per pass. Results are kept in `~/.tiny-harness/evals/history.jsonl`
and every run is compared with the last one for the same model and mode. `test/evals.test.ts` makes sure every
check fails without work and rejects hallucinated answers.

### Turning helpers off

For evals: `TINY_OFF=fuzzy,syntax,done,outfile,rules` turns those helpers off, so each one can be measured against
the same tasks.

### Project layout

```
src/
  cli.ts              entry point; each path imports only what it needs (tiny map runs in ~0.3 s)
  commands.ts         user commands, shared by the CLI and the app
  config.ts           config, API keys, providers, model resolution
  paths.ts            ~/.tiny-harness locations (dependency-free)
  core/agent.ts       the loop: stream, tools, guards, verify gate, change ledger, forced-tool repair
  core/orchestrator.ts  run_plan: dependency waves, solo / pair / vote, status and handoff notes
  core/run.ts         one turn: role prompt, tools and memory
  core/session.ts     conversation state, usage, compaction
  core/prompt.ts      system prompt
  safety/analyze.ts   what a command or path touches
  safety/permissions.ts  the gate: ask / auto / deny, session grants
  tools/              bash, edit, shell detection (Git Bash on Windows, found from any git.exe)
  codemap/            symbol index (cached per file) and map/find
  memory/notes.ts     shared notes and plan status
  memory/board.ts     claims, activity and messages between agents and sessions
  browser/browse.ts   tiny browse
  eval/               the eval runner (npm run eval) and the reasoning check
  ui/                 full-screen Ink app (tui), input editor, markdown renderer, one-line tool summaries, history
dist/                 compiled JavaScript (committed, so git installs need no build)
evals/                eval tasks: task.json + files/
test/                 node:test, no network
```

Everything tiny-harness stores lives in `~/.tiny-harness` (config, keys, per-project caches), never in your project.

## License

MIT © Muhammad Adeel
