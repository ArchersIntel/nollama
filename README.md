# Nollama

A desktop chat app for local [Ollama](https://ollama.com) models, and for any server with an OpenAI-compatible API, built so you can write your own **tools**, **skills** and **plugins** and use them with whatever model is loaded.

## Running it

Double-click **`start.bat`**. On the first run it installs the dependencies (needs [Node.js](https://nodejs.org)), then it opens the app. Run `start.bat --dev` to also open DevTools.

From a terminal you can instead use `npm install` once, then `npm start` (or `npm run dev`).

## Model providers

- **Ollama**: built in. It uses `http://127.0.0.1:11434` by default; you can change the host or turn it off in Settings. Only Ollama reports what each model supports (tools, vision, thinking).
- **OpenAI-compatible servers**: add them in **Settings → OpenAI-compatible providers**. There are presets for LM Studio, llama.cpp, vLLM, OpenRouter, OpenAI and Ollama's own `/v1` endpoint. **Test** lists the server's models. API keys are encrypted with Windows' protection for your user account (Electron `safeStorage`) and never sent back to the UI.

Models from every enabled provider appear in the model picker, grouped by provider. Tools, skills, plugins and MCP all work the same way with every provider. If a model or server rejects tool calls, the chat carries on without tools.

**Loop guard.** Small or modified models sometimes get stuck repeating the same sentence forever. Nollama watches the reply and the thinking as they stream in. When the same chunk of text (10+ characters) repeats 5+ times over 400+ characters, it stops that reply, keeps one copy, and says so. Short repeats like table cells or `=====` lines don't count. If you really want something repeated, ask for it in a code block or a file instead.

Everything you write lives in `~/.nollama` (`C:\Users\<you>\.nollama`). The app watches that folder and **hot-reloads** when you save a file. On first launch it copies in the examples from [examples/](examples/).

```
~/.nollama/
  tools/        one .js file per tool (or an array of tools)
  skills/       <name>/SKILL.md  (Markdown instructions)
  plugins/      <name>/plugin.json + index.js (+ skills/)
  mcp.json      MCP servers, same format as Claude's "mcpServers"
  data/         private storage for each plugin (ctx.dataDir)
  chats/        chat history (JSON)
  config.json   settings
```

In the app, **Extensions** lists everything that loaded, lets you turn each item on or off, shows load errors, lets you **test a tool** with your own JSON arguments, shows logs, and has **New…** to create a tool, skill or plugin from a template.

## Tools

A tool is a function the model can call. Any model with the `tools` capability can use them (shown as a chip next to the model picker).

```js
// ~/.nollama/tools/weather.js
module.exports = {
  name: 'get_weather',                       // letters, digits, _ and -
  description: 'Current weather for a city.', // the model reads this to decide when to call it
  parameters: {                               // JSON Schema for the arguments
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
  confirm: false,                             // true = ask the user before every call
  async run({ city }, ctx) {
    const r = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=3`, { signal: ctx.signal });
    return r.text();                          // string or any JSON value; throw to report an error
  },
};
```

To return images (for a vision model to look at), return `{ content: 'text', images: [base64, ...] }`.

When a tool has `confirm: true`, the approval dialog offers:
- **Allow once**
- **Allow `<tool>` for this chat**: that one tool stops asking in this chat.
- **Allow all … tools for this chat**: covers every tool from the same file, plugin or MCP server.

Approvals last until you close the app or start a new chat.

### Working folder

The folder button next to the role picks a **working folder** for the chat, like a project directory. The model is told about it and saves its scripts, notes and scratch files there:
- `read_file`, `write_file` and `list_directory` resolve relative paths inside it;
- `run_command` runs there;
- the coder plugin uses it as its project folder.

New chats start in the last folder you picked. Click × to stop using one. Plugins get it as `ctx.cwd`.

### Roles: focus a chat on one kind of work

Next to the model picker, **Role** picks what a chat can use. When a chat has a role:
- the model gets **only** that role's toolboxes, all loaded up front;
- the role's skills are loaded into the prompt from the start;
- other plugins' prompts and skills are left out;
- the role's extra instructions are added.

Small models stay on task, and prompts stay short (Pentester: 19 tools instead of 50).

Built-in roles: **General** (everything, on demand), **Chat only** (no tools), **Pentester**, **Coder**, **Plans & PDFs** and **Computer use**. Each has its own system prompt.

To add or edit a role, go to **Settings → Roles**. Each role has:
- **System prompt:** replaces the default system prompt for chats in that role. Leave it empty to use the default.
- **Tools:**
  - all tools, loaded on demand; or
  - only what you tick: whole toolboxes, or open a toolbox and tick single tools (e.g. all of `bugbounty`, but only `ssh_connect` and `ssh_run` from `ssh`).
- **Skills to load at the start.**
- **Remote hosts:** your machines for that role, each a name, `user@host[:port]` and an optional private key file (e.g. your Kali box for Pentester). In a chat with the role:
  - the model is told them;
  - `ssh_connect` with the name uses that user, address and key, with no `~/.ssh/config` entry needed;
  - the bug-bounty scope guard treats them as your own boxes, not targets.

  Host keys are still checked against `known_hosts`, and there are no passwords: use a key, or the ssh-agent for keys with a passphrase.

**Duplicate** starts a new role from an existing one, and **Add role** starts from scratch.

In `config.json` a role looks like this:

```json
{
  "id": "pentester", "name": "Pentester",
  "toolboxes": ["bugbounty"], "tools": ["ssh_connect", "ssh_run"],
  "skills": ["bugbounty-companion"], "systemPrompt": "…",
  "hosts": [{ "name": "kali", "host": "user@192.168.1.50", "key": "C:\\Users\\you\\.ssh\\id_ed25519_kali" }]
}
```

`"toolboxes": null` means all tools.

The role is saved with each chat, and new chats start with the last role you picked. Plugin hooks, like the bug-bounty scope guard, run in every role.

### Toolboxes: tools load on demand

Sending every tool's definition with every message uses up a small model's context: 50 tools is about 6,700 tokens. So once there are more than 12 tools, Nollama sends the model a short catalogue of **toolboxes** instead, one line each: every plugin, every file in `tools/`, every MCP server. The model opens a toolbox with the built-in `load_tools` when it needs one, and that toolbox stays loaded for the rest of the chat.

- Loading a plugin's skill (e.g. `coding`, `building-plans`) opens that plugin's toolbox automatically.
- If the model calls a tool from the catalogue without loading it first, the tool is loaded and run anyway.

**Settings → Tool loading** switches between this (*Auto*), *Always on demand*, and *Send every tool with every message*.

A file can also export an array of tools, or a function `(ctx) => tool | tool[]`.

## Skills

A skill is a Markdown file of instructions. The app lists every skill's name and description in the system prompt and gives the model a built-in `load_skill` tool, so the model pulls in the full text only when a task needs it. This works the same way as Claude's skills.

```markdown
---
name: code-review
description: Review a diff for bugs and risky changes.
always: false     # true = always include the full text in the system prompt
---

# Code review
1. ...
```

You can also invoke a skill yourself by typing `/` in the chat box. That injects the skill into your message, so it works even with models that cannot call tools.

## Plugins

A plugin is a folder that bundles tools, skills, a system prompt addition, hooks and MCP servers.

```
plugins/my-plugin/
  plugin.json    { "name", "version", "description", "main": "index.js", "mcpServers": { ... } }
  index.js
  skills/<name>/SKILL.md
```

```js
module.exports = {
  async activate(ctx) {},        // on load and on every hot reload
  async deactivate() {},
  systemPrompt: '...',           // or (ctx) => string, recomputed for every model call
  tools: [ /* same shape as above */ ],
  hooks: {
    beforeChat(messages, ctx)  { return messages; },  // change what is sent to the model
    afterResponse(message, ctx) {},                   // see each assistant message
    beforeToolCall({ name, args }, ctx) { return { name, args }; },  // or { name, args, block: 'reason' } to refuse the call
    afterToolCall(result, ctx) { return result; },
    afterRun(chat, ctx) {},                           // the reply is finished (or was stopped)
  },
};
```

`module.exports` can also be a function `(ctx) => plugin` (async is fine).

### The `ctx` object

| Field | What it is |
| --- | --- |
| `ctx.name` | plugin (or tool) name |
| `ctx.dataDir` | a private folder for this plugin, `~/.nollama/data/<name>` |
| `ctx.settings` | `config.json` → `pluginSettings.<name>` |
| `ctx.log / warn / error` | write to the Logs tab |
| `ctx.llm.chat({ messages, provider?, model?, tools? })` | one-off, non-streaming chat with any provider (defaults to the current chat's provider and model). Returns Ollama's shape: `{ message: { content, tool_calls } }`. Useful for sub-agents or summarising. |
| `ctx.llm.listModels(provider?)` | models from one provider, or all of them |
| `ctx.llm.providers()` | configured providers (no keys) |
| `ctx.ollama.chat(body)` | older name for `ctx.llm.chat`, kept for compatibility |
| `ctx.callTool(name, args)` | call any other registered tool (this skips the tool's `confirm` prompt; plugins are trusted code) |
| `ctx.listTools()` | every loaded tool: name, description, source, confirm, enabled |
| `ctx.reloadExtensions()` | reload now instead of waiting for the file watcher; returns `{ errors }` |
| `ctx.chatId`, `ctx.model`, `ctx.signal` | set during a chat; `signal` aborts when the user presses Stop |
| `ctx.cwd` | the chat's working folder, if one is set (resolve relative paths and run commands there) |
| `ctx.stop()` | end the whole reply (for example when a failsafe trips) |
| `ctx.app.minimize() / restore() / isMinimized()` | move the Nollama window out of the way and back |
| `ctx.require(id)`, `ctx.import(id)` | load a package installed with Nollama (`import` for ES-module-only packages) |

The [notes plugin](examples/plugins/notes/index.js) shows all of this in about 80 lines.

## Toolsmith: the model writes its own tools

The bundled [toolsmith plugin](examples/plugins/toolsmith/) gives the model `create_tool`, `test_tool`, `read_tool` and `delete_tool`, plus a `toolsmith` skill on how to write a good tool. Ask for something like *"make yourself a tool that converts CSV files to JSON"*. The model writes the tool, you approve it, and it loads straight away, so the model can use it in the same chat.

How it stays safe:
- `create_tool` and `delete_tool` always ask you first, and the dialog shows the code.
- The code is syntax-checked before saving. If the tool then fails to load, the change is undone and the error goes back to the model so it can fix the code.
- Generated files start with `// @toolsmith`. Toolsmith only changes or deletes files with that line, so your own tools are safe. Delete the line from a file to take it over yourself.
- `test_tool` only runs tools toolsmith made that don't ask first, so it can't be used to skip an approval.
- Deleted tools go to `~/.nollama/data/toolsmith/trash`.

The approval is the real safety check: a tool runs as normal Node code with your permissions. Read the code before you click Allow, and check whether `confirm` should be `true`.

## Computer: the model uses your PC (Windows)

The bundled [computer plugin](examples/plugins/computer/) lets the model see your screen and use the mouse and keyboard, like a person would:

| Tool | What it does |
| --- | --- |
| `screenshot` | an image of one monitor (by default the one with the active window), with a labelled 100 px grid and the mouse pointer marked |
| `mouse_click`, `mouse_drag`, `mouse_scroll` | mouse input at pixel positions in the latest screenshot |
| `keyboard_type`, `keyboard_press` | type any text (Unicode), press keys and shortcuts like `ctrl+s`, `alt+tab`, `win+r` |
| `list_windows`, `focus_window` | see open windows and bring one to the front |
| `list_ui_elements`, `click_ui_element` | numbered buttons, fields and links from Windows' accessibility info. Much more reliable than clicking coordinates for small models. |
| `wait` | wait for something to load, then take a screenshot |

Every action returns a fresh screenshot, so the model can check what happened. To save context, only the newest 3 tool images are sent to the model (`keepToolImages` in `config.json`). It needs a model with **vision**, such as `gemma4:12b`.

How you stay in control:
- **Approval.** The first computer action in each chat asks you. Click **Allow all computer tools for this chat** to stop being asked until you start a new chat.
- **Ctrl+Alt+Esc** stops the chat from any app.
- **Failsafe.** Push the mouse into the top-left corner of your desktop and every input action is refused and the chat stops.
- The Nollama window minimizes while the model works (so it isn't in the screenshots). It comes back when the reply ends or when it needs your approval.
- **Privacy:** screenshots go to the chat's model. With Ollama they stay on your PC; with a cloud provider your screen is uploaded.

Settings go in `config.json` under `pluginSettings.computer`: `maxWidth` (1280), `quality` (70), `grid` (true), `settleMs` (700), `screenshotAfter` (true), `minimizeNollama` (true).

It works through a small C# helper ([helper/NollamaPc.cs](examples/plugins/computer/helper/NollamaPc.cs)) that PowerShell compiles when it starts. There's nothing to install, and nothing is downloaded.

## Bug bounty companion

The bundled [bugbounty plugin](examples/plugins/bugbounty/) turns Nollama into a hacking companion for labs (TryHackMe, Hack The Box) and bug bounties (HackerOne, Bugcrowd). It works with the ssh plugin on a Kali box. Its `bugbounty-companion` skill tells the model to:
- explain each command as it runs it;
- check your own playbook first;
- keep files in `~/engagements/<name>/` on Kali;
- respect program rules (rate limits, no DoS, minimal proof of concept);
- write HackerOne-style reports.

| Tool | What it does |
| --- | --- |
| `engagement_set`, `engagement_use`, `engagement_show` | the current room or program: in-scope and out-of-scope targets (IPs, CIDRs, hosts, `*.domain`) and rules. Setting or changing scope always asks you. |
| `scope_check` | is this target in scope? |
| `playbook_save`, `playbook_search` | your techniques, saved as Markdown in `~/.nollama/data/bugbounty/playbook/`. Ask *"what was my SMB enumeration?"* and it finds yours. |
| `finding_log`, `findings_show` | flags, credentials and vulnerabilities with evidence, per engagement, for reports |

**Scope guard.** Before any `ssh_run`, `ssh_terminal`, `code_run` or `run_command`, the plugin reads the IPs, ranges and hostnames in the command:
- A target outside the active engagement's scope is refused.
- Pointing an attack tool (nmap, ffuf, sqlmap, curl…) at anything with no engagement active is refused.
- Package sources (GitHub, kali.org, PyPI…) and your own SSH boxes are always allowed.

The model can't widen its own scope, because every scope change needs your approval. Look-alike domains such as `acme.com.evil.io` don't match `*.acme.com`, and out-of-scope entries win over wildcards.

## SSH: work on other computers

The bundled [ssh plugin](examples/plugins/ssh/) lets the model log in to other machines and use them: Linux, macOS or Windows (OpenSSH server). Ask something like *"SSH into myserver and check why nginx won't start"*.

| Tool | What it does |
| --- | --- |
| `ssh_hosts` | hosts from your `~/.ssh/config`, and the open sessions |
| `ssh_connect` | opens a session (host alias, or `user@host:port`) and reports the OS, user, shell and whether sudo / admin is available |
| `ssh_run` | runs a command (bash on Linux/macOS, PowerShell on Windows); `cd` carries over between commands; timeout per command |
| `ssh_read`, `ssh_write` | read and write remote text files (SFTP) |
| `ssh_upload`, `ssh_download` | copy files between this PC and the remote machine |
| `ssh_terminal` | a live terminal for interactive programs: send keys like `y{enter}` or `{ctrl+c}` and read the screen |
| `ssh_disconnect` | closes a session |

It uses your existing SSH setup:
- the `Host` entries in `~/.ssh/config` (`HostName`, `User`, `Port`, `IdentityFile`);
- your keys (`id_ed25519`, `id_ecdsa`, `id_rsa`) and the Windows OpenSSH agent.

Safety:
- There's no password login: a password would go through the chat to the model. Use a key, and add keys that have a passphrase to the ssh-agent.
- Host keys are checked against `~/.ssh/known_hosts`, like `ssh` does. A host you've never connected to is refused until you run `ssh user@host` yourself once and accept its fingerprint (or set `acceptNewHosts`). A changed host key is always refused.
- Running commands, writing or copying files, connecting and the terminal all ask first. Use **Allow `ssh_run` for this chat** to stop being asked for commands.
- `ProxyJump` isn't supported yet.

Settings (`pluginSettings.ssh`): `acceptNewHosts` (false), `timeoutSec` (120), `maxOutputChars` (12000).

## Coder: small coding jobs

The bundled [coder plugin](examples/plugins/coder/) turns the model into a small coding assistant for one project folder per chat. Ask something like *"The tests in C:\code\invoice-tool fail, fix it"* or *"add a --csv option to my script in C:\scripts\report"*.

| Tool | What it does |
| --- | --- |
| `code_workspace` | sets the chat's project folder and returns its layout, project type, scripts and git status |
| `code_list`, `code_search` | find files by pattern, and search their text (skips node_modules, .git, build output) |
| `code_read` | a file with line numbers, in ranges for long files |
| `code_edit` | replaces exact text (or a line range); tolerant of copied line numbers, Windows line endings and indentation slips |
| `code_write` | creates a file, or replaces one already read |
| `code_run` | runs a command in the project folder (PowerShell), with a timeout and trimmed output |
| `code_diff`, `code_undo` | review changes (git diff), and undo the last change made in this chat |

It's built around the ways small models go wrong:
- Files must be read before they're changed.
- Writes only land inside the project folder.
- Every change is backed up for `code_undo` and syntax-checked (node, python, PowerShell, JSON when available).
- The `coding` skill tells the model to keep changes small, run the tests, and hand jobs that are too big or failing repeatedly back to you for a bigger model.

Changing files and running commands ask first; **Allow all coder tools for this chat** covers the rest of the chat. Settings (`pluginSettings.coder`): `defaultWorkspace`, `maxReadLines` (300), `maxOutputChars` (12000), `runTimeoutSec` (120).

## PDF: reading building plans

The bundled [pdf plugin](examples/plugins/pdf/) lets a vision model read PDFs the way a person reads a plan set: look at the whole sheet, then zoom in.

| Tool | What it does |
| --- | --- |
| `pdf_info` | pages, sheet sizes, and each sheet's number and title (e.g. `A-101 / FIRST FLOOR PLAN`) |
| `pdf_view` | a page as an image with a labelled grid (A–H × 1–5). Zoom with `region: "C3"`, `"B2:D4"` or a quarter cell `"C3b"`; zoomed views also list the exact text in view. `ocr: true` reads text that is part of a picture. |
| `pdf_text` | the text layer with grid positions; `query` searches every page and shows the rest of each hit's table row |
| `pdf_table` | a schedule read into rows and columns from its ruled borders, found by title (`"ROOFTOP"`, `"EXHAUST FAN"`); with no title it lists a page's tables |
| `pdf_count_tags` | counts tags on a plan and the number under each (diffuser type + CFM), with totals |
| `pdf_measure` | real lengths from the drawing's scale: finds runs drawn as two parallel lines (ducts, walls, pipes) and gives each one's length and width; can measure around a label (`near`), or between two points |

Its `building-plans` skill tells the model how to read drawings: find the right sheet, zoom before reading small print, read schedules as tables, count tags with the tool, measure with the scale, and cite the sheet and cell for every fact.

- Scanned pages are read with Windows' built-in OCR (Windows 10/11, nothing to install). OCR can misread characters, so the tools say when text came from it.
- Rendering uses `pdfjs-dist` and `@napi-rs/canvas`, which `start.bat` installs. Plugins can load packages that ship with Nollama through `ctx.require(id)` / `ctx.import(id)`.
- Settings (`pluginSettings.pdf`): `maxWidth` (1280), `quality` (85), `gridCells` (8), `maxDpi` (600), `maxTextLines` (300), `ocr` (true), `annotations` (true: draw comments and markups on page images).

## MCP servers

Put servers in `~/.nollama/mcp.json`, in the same format Claude uses:

```json
{
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:/projects"] },
    "remote":     { "url": "http://localhost:8000/mcp", "headers": { "Authorization": "Bearer ..." } }
  }
}
```

Their tools show up as `<server>__<tool>`. Plugins can declare servers in `plugin.json` under `mcpServers` too.

## Safety

Tools and plugins run as ordinary Node code with your user's permissions. Only install ones you trust. Mark anything that changes files, runs commands or sends data with `confirm: true` so the app asks you first, as the example `write_file` and `run_command` tools do.

## Layout of this repo

- [src/main/main.js](src/main/main.js): Electron window and IPC
- [src/main/chat.js](src/main/chat.js): the agent loop (stream → tool calls → results → repeat)
- [src/main/extensions.js](src/main/extensions.js): loader, registry, hooks, hot reload
- [src/main/mcp.js](src/main/mcp.js): MCP client
- [src/main/providers.js](src/main/providers.js): provider registry (Ollama + OpenAI-compatible)
- [src/main/ollama.js](src/main/ollama.js): Ollama HTTP client
- [src/main/openai.js](src/main/openai.js): OpenAI-compatible client, converts to and from Ollama's message format
- [start.bat](start.bat): launcher
- [src/main/scaffold.js](src/main/scaffold.js): "New…" templates
- [src/renderer/](src/renderer/): the UI (plain HTML/CSS/JS, no build step)

## License

[MIT](LICENSE)
