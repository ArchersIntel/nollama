const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const store = require('./store');
const providers = require('./providers');
const openai = require('./openai');
const ext = require('./extensions');
const chat = require('./chat');
const scaffold = require('./scaffold');

let win = null;
const pendingConfirms = new Map(); // id -> { resolve, chatId, source }
const chatAllowances = new Map();  // chatId -> Set of "tool:<name>" / "source:<source>" the user allowed for the rest of the chat
const STOP_KEY = 'Control+Alt+Escape';

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 720,
    minHeight: 500,
    title: 'Nollama',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Open external links in the user's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); }
  });
  if (process.argv.includes('--dev')) win.webContents.openDevTools({ mode: 'detach' });
}

// Copy the bundled examples into ~/.nollama the first time the app runs.
function seedExamples() {
  const marker = path.join(store.DIRS.home, '.seeded');
  if (fs.existsSync(marker)) return;
  const src = path.join(__dirname, '..', '..', 'examples');
  for (const sub of ['tools', 'skills', 'plugins']) {
    const from = path.join(src, sub);
    if (fs.existsSync(from)) fs.cpSync(from, path.join(store.DIRS.home, sub), { recursive: true, force: false, errorOnExist: false });
  }
  fs.writeFileSync(marker, new Date().toISOString());
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (_e, ...args) => fn(...args));
}

function registerIpc() {
  handle('config:get', () => store.getConfig());
  handle('config:set', (patch) => {
    const cfg = store.setConfig(patch);
    if ('disabled' in patch || 'pluginSettings' in patch) ext.scheduleReload();
    return cfg;
  });

  handle('models:list', () => providers.listAllModels());
  handle('models:show', (provider, name) => providers.showModel(provider, name));

  // OpenAI-compatible providers. API keys never go back to the renderer, only `hasKey`.
  handle('providers:list', () => publicProviders());
  handle('providers:save', (list) => {
    const old = new Map((store.getConfig().providers || []).map((p) => [p.id, p]));
    const next = list.map((p) => {
      const prev = old.get(p.id) || {};
      const out = { id: p.id || `p${Date.now().toString(36)}`, name: String(p.name || 'Provider').trim(), baseUrl: String(p.baseUrl || '').trim().replace(/\/+$/, ''), enabled: p.enabled !== false };
      if (out.id === 'ollama') throw new Error('"ollama" is reserved');
      if (!/^https?:\/\//.test(out.baseUrl)) throw new Error(`${out.name}: base URL must start with http:// or https://`);
      if (typeof p.apiKey === 'string' && p.apiKey) Object.assign(out, encodeKey(p.apiKey));
      else if (p.apiKey === undefined) { if (prev.apiKeyEnc) out.apiKeyEnc = prev.apiKeyEnc; if (prev.apiKey) out.apiKey = prev.apiKey; }
      return out;
    });
    store.setConfig({ providers: next });
    return publicProviders();
  });
  // Try a provider config (saved or not) by listing its models.
  handle('providers:test', async (p) => {
    const saved = (store.getConfig().providers || []).find((x) => x.id === p.id);
    const apiKey = p.apiKey || (saved ? decodeKey(saved) : '');
    const models = await openai.listModels({ name: p.name || 'Provider', baseUrl: String(p.baseUrl || '').replace(/\/+$/, ''), apiKey });
    return models.map((m) => m.name);
  });

  handle('chats:list', () => store.listChats());
  handle('chats:get', (id) => ({ ...store.getChat(id), running: chat.isRunning(id) }));
  handle('chats:create', (model, provider, role, cwd) => store.saveChat({ ...store.newChat(model), provider: provider || 'ollama', ...(role ? { role } : {}), ...(cwd ? { cwd } : {}) }));
  handle('chats:delete', (id) => { chat.stop(id); chatAllowances.delete(id); store.deleteChat(id); });
  handle('chats:update', (id, patch) => {
    const c = store.getChat(id);
    if (!c) return null;
    for (const k of ['title', 'model', 'provider', 'systemPrompt', 'role', 'cwd']) if (k in patch) c[k] = patch[k];
    return store.saveChat(c);
  });

  handle('chat:send', ({ chatId, content, images, skill }) => {
    const c = store.getChat(chatId);
    if (!c) throw new Error('Chat not found');
    if (chat.isRunning(chatId)) throw new Error('This chat is still responding');
    const msg = { role: 'user', content: content || '' };
    if (images?.length) msg.images = images;
    if (skill) msg.skill = skill;
    c.messages.push(msg);
    if (c.title === 'New chat') c.title = (content || (skill ? `/${skill}` : 'Image')).replace(/\s+/g, ' ').slice(0, 60);
    store.saveChat(c);
    startRun(chatId);
    return c;
  });
  // Drop everything after the last user message (optionally replacing its text) and run again.
  handle('chat:retry', ({ chatId, content }) => {
    const c = store.getChat(chatId);
    if (!c || chat.isRunning(chatId)) return null;
    let i = c.messages.length - 1;
    while (i >= 0 && c.messages[i].role !== 'user') i--;
    if (i < 0) return c;
    c.messages.length = i + 1;
    if (typeof content === 'string') c.messages[i].content = content;
    store.saveChat(c);
    startRun(chatId);
    return c;
  });
  handle('chat:stop', (chatId) => chat.stop(chatId));
  // scope: 'once' (default), 'tool' = allow this tool for the rest of this chat,
  // or 'chat' = allow every tool from the same source (plugin, file, MCP server) for the rest of this chat.
  handle('chat:confirm-reply', ({ id, ok, scope }) => {
    const p = pendingConfirms.get(id);
    if (!p) return;
    pendingConfirms.delete(id);
    if (ok && (scope === 'chat' || scope === 'tool')) {
      if (!chatAllowances.has(p.chatId)) chatAllowances.set(p.chatId, new Set());
      chatAllowances.get(p.chatId).add(scope === 'tool' ? `tool:${p.name}` : `source:${p.source}`);
    }
    p.resolve(!!ok);
  });

  handle('ext:snapshot', () => ext.snapshot());
  handle('ext:reload', async () => { await ext.load(); return ext.snapshot(); });
  handle('ext:toggle', (kind, name, enabled) => {
    const key = `${kind}:${name}`;
    const disabled = new Set(store.getConfig().disabled);
    enabled ? disabled.delete(key) : disabled.add(key);
    store.setConfig({ disabled: [...disabled] });
    ext.scheduleReload();
  });
  handle('ext:runTool', async (name, args) => {
    const started = Date.now();
    try {
      const r = await ext.runToolRich(name, args, { chatId: null, model: ext.currentModel, provider: ext.currentProvider, signal: AbortSignal.timeout(store.getConfig().toolTimeoutMs || 60000), stop() {} });
      return { ok: true, result: r.text, images: r.images, ms: Date.now() - started };
    } catch (e) {
      return { ok: false, result: e.stack || e.message, ms: Date.now() - started };
    }
  });
  handle('ext:logs', () => ext.logs);
  handle('ext:clearLogs', () => { ext.logs.length = 0; });
  handle('ext:open', (target) => {
    const p = target && path.isAbsolute(target) ? target : path.join(store.DIRS.home, target || '');
    return shell.openPath(p);
  });
  handle('ext:scaffold', async (kind, name) => {
    const file = scaffold.create(kind, name);
    await ext.load();
    shell.openPath(file);
    return file;
  });

  // A chat's working folder: returns the chosen path, or null if cancelled.
  handle('dialog:pickFolder', async (start) => {
    const r = await dialog.showOpenDialog(win, { title: 'Working folder for this chat', defaultPath: start || undefined, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
  });
  // An SSH private key for a role's remote host: returns the path (never reads the key), or null.
  handle('dialog:pickKeyFile', async (start) => {
    const r = await dialog.showOpenDialog(win, { title: 'SSH private key (not the .pub file)', defaultPath: start || path.join(require('os').homedir(), '.ssh'), properties: ['openFile', 'showHiddenFiles'] });
    return r.canceled || !r.filePaths[0] ? null : r.filePaths[0].replace(/\.pub$/i, '');
  });
  handle('dialog:pickImages', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }] });
    return r.canceled ? [] : r.filePaths.map((f) => ({ name: path.basename(f), data: fs.readFileSync(f).toString('base64') }));
  });
}

function encodeKey(key) {
  if (safeStorage.isEncryptionAvailable()) return { apiKeyEnc: safeStorage.encryptString(key).toString('base64') };
  return { apiKey: key };
}
function decodeKey(p) {
  if (p.apiKeyEnc) {
    try { return safeStorage.decryptString(Buffer.from(p.apiKeyEnc, 'base64')); } catch { return ''; }
  }
  return p.apiKey || '';
}
function publicProviders() {
  return (store.getConfig().providers || []).map(({ apiKey, apiKeyEnc, ...p }) => ({ ...p, hasKey: !!(apiKey || apiKeyEnc) }));
}

function startRun(chatId) {
  const c = store.getChat(chatId);
  ext.currentModel = c?.model || ext.currentModel;
  ext.currentProvider = c?.provider || 'ollama';
  chat.run({
    chatId,
    emit: (ev) => send('chat:event', { chatId, ...ev }),
    confirm: (req) => new Promise((resolve) => {
      const allowed = chatAllowances.get(chatId);
      if (allowed?.has(`tool:${req.name}`) || allowed?.has(`source:${req.source}`)) return resolve(true);
      const id = crypto.randomUUID();
      pendingConfirms.set(id, { resolve, chatId, source: req.source, name: req.name });
      // The window may be minimized (e.g. by the computer plugin); bring it back so the user sees the question.
      showWindow();
      send('chat:confirm', { id, ...req });
    }),
  }).catch((e) => send('chat:event', { chatId, type: 'error', text: e.message }));
}

function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Emergency stop that works from any app: aborts every running chat and brings Nollama back.
function registerStopKey() {
  const ok = globalShortcut.register(STOP_KEY, () => {
    const n = chat.stopAll();
    for (const [id, p] of pendingConfirms) { p.resolve(false); pendingConfirms.delete(id); }
    showWindow();
    if (n) send('chat:event', { chatId: '*', type: 'notice', text: 'Stopped by Ctrl+Alt+Esc.' });
  });
  if (!ok) ext.log('nollama', 'warn', `Could not register the global stop key ${STOP_KEY}; another app may be using it.`);
}

app.whenReady().then(async () => {
  store.ensureDirs();
  seedExamples();
  providers.setKeyDecoder(decodeKey);
  registerIpc();
  ext.on('changed', () => send('ext:changed', ext.snapshot()));
  ext.on('log', (entry) => send('ext:log', entry));
  createWindow();
  ext.app = {
    minimize: () => { if (win && !win.isDestroyed() && !win.isMinimized()) win.minimize(); },
    restore: () => showWindow(),
    isMinimized: () => !!win && !win.isDestroyed() && win.isMinimized(),
  };
  registerStopKey();
  await ext.load().catch((e) => ext.log('nollama', 'error', e));
  ext.watch();
});

app.on('will-quit', () => globalShortcut.unregisterAll());

app.on('window-all-closed', async () => {
  await ext.shutdown().catch(() => {});
  app.quit();
});
