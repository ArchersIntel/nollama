// Extension registry: loose tools, skills, plugins and MCP servers, with hot reload.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { createRequire } = require('module');
const { pathToFileURL } = require('url');
// Resolves packages from Nollama's own node_modules, for plugins that live in ~/.nollama.
const appRequire = createRequire(path.join(__dirname, '..', '..', 'package.json'));
const store = require('./store');
const providers = require('./providers');
const mcp = require('./mcp');

const { DIRS } = store;

class Extensions extends EventEmitter {
  constructor() {
    super();
    this.tools = new Map();   // name -> tool record
    this.skills = new Map();  // name -> skill record
    this.plugins = new Map(); // name -> plugin record
    this.mcpServers = new Map(); // name -> { status, error, toolCount, source }
    this.errors = [];
    this.logs = [];
    this.currentModel = '';
    this.currentProvider = 'ollama';
    this._reloadTimer = null;
    this._watchers = [];
    this.app = { minimize() {}, restore() {}, isMinimized: () => false };
  }

  // ---------- logging ----------
  log(source, level, ...args) {
    const text = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : safeJson(a))).join(' ');
    const entry = { t: Date.now(), source, level, text };
    this.logs.push(entry);
    if (this.logs.length > 1000) this.logs.splice(0, this.logs.length - 1000);
    this.emit('log', entry);
  }

  isEnabled(kind, name) {
    return !store.getConfig().disabled.includes(`${kind}:${name}`);
  }

  // ---------- context handed to plugins and tools ----------
  makeCtx(owner, extra = {}) {
    const dataDir = path.join(DIRS.data, owner.replace(/[^\w.-]/g, '_'));
    fs.mkdirSync(dataDir, { recursive: true });
    const cfg = store.getConfig();
    const self = this;
    return {
      name: owner,
      homeDir: DIRS.home,
      dataDir,
      settings: cfg.pluginSettings?.[owner] || {},
      log: (...a) => self.log(owner, 'info', ...a),
      warn: (...a) => self.log(owner, 'warn', ...a),
      error: (...a) => self.log(owner, 'error', ...a),
      // One-shot (non-streaming) chat with any provider. Defaults to the chat's current provider and model.
      // Returns Ollama's response shape: { message: { role, content, tool_calls } }.
      llm: {
        chat: ({ provider, ...body }) => providers.chatOnce(provider || extra.provider || self.currentProvider, { model: self.currentModel, ...body }, extra.signal),
        listModels: (provider) => (provider ? providers.listModels(provider) : providers.listAllModels()),
        providers: () => providers.all().map(({ id, name, type, baseUrl }) => ({ id, name, type, baseUrl })),
      },
      // Older name, kept for compatibility.
      get ollama() { return { host: cfg.ollamaHost, chat: this.llm.chat, listModels: () => providers.listModels('ollama') }; },
      // Call any other registered tool by name.
      callTool: (name, args) => self.runTool(name, args || {}, { ...extra, caller: owner }),
      // Every loaded tool (name, description, source, enabled). `source` is e.g. "tools/x.js", "plugin:notes", "mcp:server".
      listTools: () => [...self.tools.values()].map((t) => ({ name: t.name, description: t.description, source: t.source, confirm: t.confirm, enabled: self.isEnabled('tool', t.name) })),
      // Control the Nollama window, e.g. get it out of the way of screenshots.
      app: {
        minimize: () => self.app.minimize(),
        restore: () => self.app.restore(),
        isMinimized: () => self.app.isMinimized(),
      },
      // Load a package installed with Nollama itself (its package.json), e.g. ctx.require('marked').
      require: Object.assign((id) => appRequire(id), { resolve: (id) => appRequire.resolve(id) }),
      // Same for ES-module-only packages: `await ctx.import('pdfjs-dist/legacy/build/pdf.mjs')`.
      import: (id) => import(pathToFileURL(appRequire.resolve(id)).href),
      // Reload all extensions now (instead of waiting for the file watcher) and report load errors.
      reloadExtensions: async () => {
        clearTimeout(self._reloadTimer);
        await self.load();
        return { errors: self.errors.slice() };
      },
      ...extra,
    };
  }

  // ---------- loading ----------
  // Loads are queued so a file-watcher reload and an explicit reload never interleave.
  load() {
    const run = (this._loading || Promise.resolve()).catch(() => {}).then(() => this._load());
    this._loading = run;
    return run;
  }

  async _load() {
    store.ensureDirs();
    await this._unloadPlugins();
    this.tools.clear();
    this.skills.clear();
    this.plugins.clear();
    this.errors = [];
    purgeRequireCache(DIRS.home);

    this._registerBuiltins();
    this._loadLooseTools();
    this._loadSkillsFrom(DIRS.skills, 'user');
    await this._loadPlugins();
    await this._loadMcp();
    this.emit('changed');
  }

  _registerBuiltins() {
    this.addTool({
      name: 'load_skill',
      description: 'Load the full instructions of a skill by name. Call this before doing a task that one of the listed skills covers.',
      parameters: { type: 'object', properties: { name: { type: 'string', description: 'Skill name' } }, required: ['name'] },
      run: async ({ name }, ctx) => {
        const s = this.skills.get(name);
        if (!s || !this.isEnabled('skill', name)) return `No skill named "${name}". Available: ${this.enabledSkills().map((x) => x.name).join(', ') || 'none'}`;
        // A plugin's skill is about its tools: open that toolbox too, to save the model a step.
        let note = '';
        if (s.source.startsWith('plugin:') && typeof ctx.openToolboxes === 'function') {
          const r = ctx.openToolboxes([s.source.slice(7)]);
          if (r.opened.length) note = `\n\n(The ${r.opened.join(', ')} tools are now loaded: ${r.tools.join(', ')}.)`;
        }
        return renderSkill(s) + note;
      },
    }, 'builtin', { hidden: () => this.enabledSkills().filter((s) => !s.always).length === 0 });

    this.addTool({
      name: 'load_tools',
      description: 'Load a toolbox from the list in your instructions so you can use its tools. Loaded tools stay available for the rest of the chat.',
      parameters: { type: 'object', properties: { toolbox: { type: 'string', description: 'Toolbox name (several: separate with commas).' } }, required: ['toolbox'] },
      run: async ({ toolbox }, ctx) => {
        if (typeof ctx.openToolboxes !== 'function') return 'All tools are already available.';
        const r = ctx.openToolboxes(String(toolbox || '').split(/[,;]+/));
        const parts = [];
        if (r.opened.length) parts.push(`Loaded ${r.opened.join(', ')}. You can use these tools now: ${r.tools.join(', ')}.`);
        if (r.already.length) parts.push(`Already loaded: ${r.already.join(', ')}.`);
        if (r.unknown.length) parts.push(`No toolbox named ${r.unknown.map((u) => `"${u}"`).join(', ')}. Toolboxes: ${[...this.toolboxes().keys()].join(', ')}.`);
        return parts.join('\n');
      },
    }, 'builtin');
  }

  _loadLooseTools() {
    for (const file of safeReaddir(DIRS.tools)) {
      if (!/\.(c?js)$/.test(file)) continue;
      const full = path.join(DIRS.tools, file);
      try {
        let mod = require(full);
        if (typeof mod === 'function' && !mod.run) mod = mod(this.makeCtx(path.parse(file).name));
        for (const t of [].concat(mod.tools || mod)) this.addTool(t, `tools/${file}`);
      } catch (e) {
        this._error(`tools/${file}`, e);
      }
    }
  }

  _loadSkillsFrom(dir, source) {
    for (const entry of safeReaddir(dir)) {
      const full = path.join(dir, entry);
      let file = null;
      if (entry.toLowerCase().endsWith('.md')) file = full;
      else if (isDir(full) && fs.existsSync(path.join(full, 'SKILL.md'))) file = path.join(full, 'SKILL.md');
      if (!file) continue;
      try {
        const { meta, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        const name = String(meta.name || path.basename(file === full ? entry.replace(/\.md$/i, '') : entry));
        if (this.skills.has(name)) throw new Error(`Duplicate skill name "${name}"`);
        this.skills.set(name, {
          name,
          description: String(meta.description || firstLine(body)),
          always: meta.always === true,
          body,
          dir: path.dirname(file),
          file,
          source,
        });
      } catch (e) {
        this._error(`${source}:${entry}`, e);
      }
    }
  }

  async _loadPlugins() {
    for (const dirName of safeReaddir(DIRS.plugins)) {
      const dir = path.join(DIRS.plugins, dirName);
      if (!isDir(dir)) continue;
      const manifestFile = path.join(dir, 'plugin.json');
      const manifest = store.readJson(manifestFile, null) || { name: dirName };
      const name = manifest.name || dirName;
      const record = { name, dir, manifest, version: manifest.version || '', description: manifest.description || '', tools: [], skills: [], error: null, instance: null };
      this.plugins.set(name, record);
      if (!this.isEnabled('plugin', name)) continue;

      // Skills bundled with the plugin
      const before = new Set(this.skills.keys());
      this._loadSkillsFrom(path.join(dir, 'skills'), `plugin:${name}`);
      record.skills = [...this.skills.keys()].filter((k) => !before.has(k));

      const mainFile = path.join(dir, manifest.main || 'index.js');
      if (!fs.existsSync(mainFile)) continue;
      try {
        const ctx = this.makeCtx(name);
        let mod = require(mainFile);
        if (typeof mod === 'function') mod = await mod(ctx);
        record.instance = mod || {};
        if (typeof record.instance.activate === 'function') await record.instance.activate(ctx);
        for (const t of record.instance.tools || []) {
          this.addTool(t, `plugin:${name}`);
          record.tools.push(t.name);
        }
      } catch (e) {
        record.error = e.message;
        this._error(`plugin:${name}`, e);
      }
    }
  }

  async _unloadPlugins() {
    for (const p of this.plugins.values()) {
      try { await p.instance?.deactivate?.(); } catch (e) { this.log(`plugin:${p.name}`, 'error', e); }
    }
  }

  async _loadMcp() {
    const servers = {};
    const fileCfg = store.readJson(store.MCP_FILE, {}).mcpServers || {};
    for (const [n, c] of Object.entries(fileCfg)) servers[n] = { ...c, source: 'mcp.json' };
    for (const p of this.plugins.values()) {
      if (!this.isEnabled('plugin', p.name)) continue;
      for (const [n, c] of Object.entries(p.manifest.mcpServers || {})) {
        servers[n] = { ...c, cwd: c.cwd || p.dir, source: `plugin:${p.name}` };
      }
    }
    const enabled = Object.fromEntries(Object.entries(servers).filter(([n]) => this.isEnabled('mcp', n)));
    await mcp.sync(enabled, (n, lvl, ...a) => this.log(`mcp:${n}`, lvl, ...a));

    this.mcpServers.clear();
    for (const [n, c] of Object.entries(servers)) {
      const state = mcp.state(n);
      this.mcpServers.set(n, { name: n, source: c.source, transport: c.url ? 'http' : 'stdio', status: this.isEnabled('mcp', n) ? state.status : 'disabled', error: state.error, tools: [] });
      if (state.status !== 'connected') continue;
      for (const t of state.tools) {
        const toolName = `${n}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
        this.addTool({
          name: toolName,
          description: t.description || '',
          parameters: t.inputSchema || { type: 'object', properties: {} },
          run: (args, ctx) => mcp.callTool(n, t.name, args, ctx.signal),
        }, `mcp:${n}`);
        this.mcpServers.get(n).tools.push(toolName);
      }
    }
  }

  addTool(t, source, extra = {}) {
    try {
      if (!t || typeof t.name !== 'string' || typeof t.run !== 'function') throw new Error('A tool needs a string `name` and a `run(args, ctx)` function');
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(t.name)) throw new Error(`Invalid tool name "${t.name}" (use letters, digits, _ and -)`);
      if (this.tools.has(t.name)) throw new Error(`Duplicate tool name "${t.name}" (already from ${this.tools.get(t.name).source})`);
      this.tools.set(t.name, {
        name: t.name,
        description: t.description || '',
        parameters: t.parameters || { type: 'object', properties: {} },
        confirm: !!t.confirm,
        run: t.run,
        source,
        ...extra,
      });
    } catch (e) {
      this._error(source, e);
    }
  }

  _error(source, e) {
    this.errors.push({ source, message: e.message });
    this.log(source, 'error', e);
  }

  // ---------- queries ----------
  enabledSkills() {
    return [...this.skills.values()].filter((s) => this.isEnabled('skill', s.name));
  }

  enabledTools() {
    return [...this.tools.values()].filter((t) => this.isEnabled('tool', t.name) && !(t.hidden && t.hidden()));
  }

  // Does a role allow this tool? Roles with `toolboxes: null` allow everything. Otherwise: whole toolboxes
  // (`toolboxes`) plus single tools picked by name (`tools`), and the built-ins except load_tools.
  roleAllows(role, t) {
    if (!role || !Array.isArray(role.toolboxes)) return true;
    const box = this.toolboxOf(t);
    if (!box) return t.name !== 'load_tools';
    return role.toolboxes.includes(box) || (role.tools || []).includes(t.name);
  }

  // Plugins a role touches: whole toolboxes, or plugins one of whose tools it picked.
  rolePlugins(role) {
    if (!role || !Array.isArray(role.toolboxes)) return null;
    const out = new Set(role.toolboxes);
    for (const name of role.tools || []) { const t = this.tools.get(name); const box = this.toolboxOf(t); if (box) out.add(box); }
    return out;
  }

  // `open`: null = send every tool (and hide load_tools); a Set of toolbox names = built-ins plus those toolboxes.
  // `role`: a restricted role: only what it allows, and no load_tools.
  toolDefs(open = null, role = null) {
    const restricted = role && Array.isArray(role.toolboxes);
    return this.enabledTools()
      .filter((t) => {
        if (restricted) return this.roleAllows(role, t);
        const box = this.toolboxOf(t);
        return open ? !box || open.has(box) : t.name !== 'load_tools';
      })
      .map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
  }

  // ---------- toolboxes: tools are loaded on demand, a group at a time ----------
  // A toolbox is everything from one plugin, one file in tools/, or one MCP server. Built-ins are always loaded.
  toolboxOf(t) {
    if (!t || t.source === 'builtin') return null;
    if (t.source.startsWith('plugin:')) return t.source.slice(7);
    if (t.source.startsWith('mcp:')) return t.source.slice(4);
    if (t.source.startsWith('tools/')) return path.parse(t.source).name;
    return t.source;
  }

  toolboxes() {
    const boxes = new Map();
    for (const t of this.enabledTools()) {
      const name = this.toolboxOf(t);
      if (!name) continue;
      if (!boxes.has(name)) {
        const plugin = t.source.startsWith('plugin:') ? this.plugins.get(name) : null;
        boxes.set(name, { name, description: plugin?.description || (t.source.startsWith('mcp:') ? `Tools from the ${name} MCP server.` : ''), tools: [] });
      }
      boxes.get(name).tools.push(t);
    }
    for (const b of boxes.values()) {
      // Loose tool files and MCP servers have no description of their own: use their tools' first sentences.
      if (!b.description) b.description = b.tools.map((t) => (t.description || t.name).split(/(?<=\.)\s/)[0]).join(' ').slice(0, 160);
    }
    return boxes;
  }

  // Resolve names the model gives (toolbox or tool names, any case) to toolbox names.
  findToolboxes(names) {
    const boxes = this.toolboxes();
    const found = new Set(), unknown = [];
    for (const raw of [].concat(names)) {
      const n = String(raw || '').trim().replace(/^["']|["']$/g, '');
      if (!n) continue;
      const box = [...boxes.keys()].find((b) => b.toLowerCase() === n.toLowerCase())
        || this.toolboxOf([...this.tools.values()].find((t) => t.name.toLowerCase() === n.toLowerCase()));
      if (box && boxes.has(box)) found.add(box); else unknown.push(n);
    }
    return { found: [...found], unknown, boxes };
  }

  enabledPlugins() {
    return [...this.plugins.values()].filter((p) => p.instance && this.isEnabled('plugin', p.name));
  }

  async buildSystemPrompt(base, ctxExtra) {
    const parts = [];
    if (base?.trim()) parts.push(base.trim());
    // A role limits everything to its toolboxes: other plugins' prompts and skills are left out.
    const role = ctxExtra?.role && Array.isArray(ctxExtra.role.toolboxes) ? ctxExtra.role : null;
    const plugins = this.rolePlugins(role);
    const inRole = (source) => !role || (source.startsWith('plugin:') && plugins.has(source.slice(7)));
    // Older roles have `prompt` (extra instructions added to the system prompt); newer ones `systemPrompt`.
    if (ctxExtra?.role?.prompt?.trim()) parts.push(ctxExtra.role.prompt.trim());
    if (ctxExtra?.cwd) {
      parts.push(`Working folder for this chat: ${ctxExtra.cwd}\n` +
        'Relative paths and commands in your file and shell tools start there. Save scripts, notes, downloads and scratch files in it (make subfolders as you like), and don\'t write outside it unless the user asks.');
    }
    for (const p of this.enabledPlugins()) {
      if (role && !plugins.has(p.name)) continue;
      const sp = p.instance.systemPrompt;
      try {
        const text = typeof sp === 'function' ? await sp(this.makeCtx(p.name, ctxExtra)) : sp;
        if (text) parts.push(String(text).trim());
      } catch (e) { this.log(`plugin:${p.name}`, 'error', e); }
    }
    // On-demand tools: list the toolboxes (names and one line each) instead of every tool's full definition.
    if (ctxExtra?.lazyTools) {
      const open = new Set(ctxExtra.openBoxes || []);
      const boxes = [...this.toolboxes().values()];
      if (boxes.length) {
        parts.push(
          'Tools come in toolboxes. Only the toolboxes marked (loaded) can be used right now. To use a tool from another toolbox, first call `load_tools` with the toolbox name; it then stays loaded for this chat. Don\'t load toolboxes you don\'t need.\n' +
          boxes.map((b) => `- ${b.name}${open.has(b.name) ? ' (loaded)' : ''}: ${b.description} [${b.tools.map((t) => t.name).join(', ')}]`).join('\n'),
        );
      }
    }
    // In a role: its own skills are loaded in full now; the other skills it may use are those of its plugins
    // (plus your own skills folder's skills only if the role names them).
    const preload = new Set(role?.skills || []);
    const skills = this.enabledSkills().filter((s) => !role || preload.has(s.name) || inRole(s.source));
    for (const s of skills.filter((s) => s.always || preload.has(s.name))) parts.push(renderSkill(s));
    const onDemand = skills.filter((s) => !s.always && !preload.has(s.name));
    if (onDemand.length) {
      parts.push(
        'You have skills: packaged instructions for specific tasks. When a request matches a skill, call the `load_skill` tool with its name first, then follow the instructions it returns.\n' +
        onDemand.map((s) => `- ${s.name}: ${s.description}`).join('\n'),
      );
    }
    return parts.join('\n\n');
  }

  async runHook(hook, value, ctxExtra) {
    for (const p of this.enabledPlugins()) {
      const fn = p.instance.hooks?.[hook];
      if (typeof fn !== 'function') continue;
      try {
        const out = await fn(value, this.makeCtx(p.name, ctxExtra));
        if (out !== undefined) value = out;
      } catch (e) { this.log(`plugin:${p.name}`, 'error', `hook ${hook} failed:`, e); }
    }
    return value;
  }

  // Text-only result, used by ctx.callTool and older callers.
  async runTool(name, args, ctxExtra = {}) {
    return (await this.runToolRich(name, args, ctxExtra)).text;
  }

  // { text, images }. A tool returns images by returning { content: string, images: [base64, ...] }.
  async runToolRich(name, args, ctxExtra = {}) {
    const t = this.tools.get(name);
    if (!t) throw new Error(`Unknown tool "${name}"`);
    if (!this.isEnabled('tool', name)) throw new Error(`Tool "${name}" is disabled`);
    const owner = t.source.startsWith('plugin:') ? t.source.slice(7) : name;
    const ctx = this.makeCtx(owner, ctxExtra);
    const timeoutMs = store.getConfig().toolTimeoutMs || 60000;
    let timer;
    const result = await Promise.race([
      Promise.resolve().then(() => t.run(args || {}, ctx)),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`Tool timed out after ${timeoutMs} ms`)), timeoutMs); }),
    ]).finally(() => clearTimeout(timer));
    if (result && typeof result === 'object' && Array.isArray(result.images) && typeof result.content === 'string') {
      return { text: result.content, images: result.images.filter((x) => typeof x === 'string' && x.length) };
    }
    return { text: typeof result === 'string' ? result : result === undefined ? '(no output)' : safeJson(result, 2), images: [] };
  }

  // Summary for the renderer.
  snapshot() {
    const cfg = store.getConfig();
    const on = (k, n) => !cfg.disabled.includes(`${k}:${n}`);
    return {
      home: DIRS.home,
      tools: [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters, confirm: t.confirm, source: t.source, toolbox: this.toolboxOf(t), enabled: on('tool', t.name) })),
      toolboxes: [...this.toolboxes().values()].map((b) => ({ name: b.name, description: b.description, tools: b.tools.map((t) => t.name) })),
      skills: [...this.skills.values()].map((s) => ({ name: s.name, description: s.description, always: s.always, source: s.source, file: s.file, enabled: on('skill', s.name) })),
      plugins: [...this.plugins.values()].map((p) => ({ name: p.name, version: p.version, description: p.description, dir: p.dir, tools: p.tools, skills: p.skills, error: p.error, hooks: Object.keys(p.instance?.hooks || {}), enabled: on('plugin', p.name) })),
      mcp: [...this.mcpServers.values()],
      errors: this.errors,
    };
  }

  // ---------- hot reload ----------
  watch() {
    for (const dir of [DIRS.tools, DIRS.skills, DIRS.plugins]) {
      try {
        this._watchers.push(fs.watch(dir, { recursive: true }, (_e, file) => {
          if (file && /node_modules|\.git[\\/]|~$|\.tmp$/.test(file)) return;
          this.scheduleReload();
        }));
      } catch (e) { this.log('nollama', 'warn', `Cannot watch ${dir}:`, e.message); }
    }
    try { this._watchers.push(fs.watch(store.MCP_FILE, () => this.scheduleReload())); } catch {}
  }

  scheduleReload() {
    clearTimeout(this._reloadTimer);
    this._reloadTimer = setTimeout(() => {
      this.log('nollama', 'info', 'Extensions changed on disk, reloading');
      this.load().catch((e) => this.log('nollama', 'error', e));
    }, 400);
  }

  async shutdown() {
    for (const w of this._watchers) w.close();
    await this._unloadPlugins();
    await mcp.sync({}, () => {});
  }
}

// ---------- helpers ----------
function renderSkill(s) {
  return `<skill name="${s.name}" dir="${s.dir}">\n${s.body.trim()}\n</skill>`;
}

function parseFrontmatter(text) {
  text = text.replace(/^﻿/, '');
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else if (v === 'true' || v === 'false') v = v === 'true';
    meta[kv[1]] = v;
  }
  return { meta, body: text.slice(m[0].length) };
}

function firstLine(s) { return (s.split('\n').find((l) => l.trim() && !l.startsWith('#')) || '').trim().slice(0, 200); }
function safeReaddir(d) { try { return fs.readdirSync(d); } catch { return []; } }
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch { return false; } }
function safeJson(v, indent) { try { return JSON.stringify(v, null, indent); } catch { return String(v); } }
function purgeRequireCache(root) {
  const r = path.resolve(root).toLowerCase();
  for (const k of Object.keys(require.cache)) if (k.toLowerCase().startsWith(r)) delete require.cache[k];
}

module.exports = new Extensions();
module.exports.parseFrontmatter = parseFrontmatter;
