/* global marked, DOMPurify */
const api = window.nollama;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  config: null,
  models: [],
  chats: [],
  chat: null,        // current chat object (null = unsaved new chat)
  running: false,
  live: null,        // { el, content, thinking } for the streaming assistant message
  images: [],        // pending attachments: base64 strings
  skill: null,       // pending /skill
  ext: { tools: [], skills: [], plugins: [], mcp: [], errors: [] },
  extTab: 'tools',
  openTools: new Set(),
  notices: [],
};

marked.setOptions({ gfm: true, breaks: false });
function md(text) {
  return DOMPurify.sanitize(marked.parse(text || ''));
}

// ================= views =================
function showView(name) {
  $$('.view').forEach((v) => v.classList.remove('active'));
  $$('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (name === 'chat') $('#chatView').classList.add('active');
  if (name === 'extensions') { $('#extView').classList.add('active'); renderExt(); }
  if (name === 'settings') { $('#settingsView').classList.add('active'); fillSettings(); }
  if (name !== 'chat') $$('.chat-item').forEach((b) => b.classList.remove('active'));
}
$$('.nav-btn').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));

function toast(text, ms = 2500) {
  const t = $('#toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}

// ================= sidebar =================
async function refreshChats() {
  state.chats = await api.listChats();
  renderChatList();
}

function renderChatList() {
  const list = $('#chatList');
  const groups = { Today: [], 'Previous 7 days': [], Older: [] };
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  for (const c of state.chats) {
    if (c.updatedAt >= startToday) groups.Today.push(c);
    else if (c.updatedAt >= startToday - 7 * 864e5) groups['Previous 7 days'].push(c);
    else groups.Older.push(c);
  }
  list.innerHTML = '';
  for (const [g, items] of Object.entries(groups)) {
    if (!items.length) continue;
    list.insertAdjacentHTML('beforeend', `<div class="chat-group">${g}</div>`);
    for (const c of items) {
      const b = document.createElement('button');
      b.className = 'chat-item' + (state.chat?.id === c.id && $('#chatView').classList.contains('active') ? ' active' : '');
      b.innerHTML = `<span>${esc(c.title)}</span><span class="del" title="Delete chat">✕</span>`;
      b.addEventListener('click', (e) => {
        if (e.target.classList.contains('del')) { e.stopPropagation(); deleteChat(c.id); return; }
        openChat(c.id);
      });
      list.appendChild(b);
    }
  }
}

async function deleteChat(id) {
  await api.deleteChat(id);
  if (state.chat?.id === id) newChat();
  refreshChats();
}

function newChat() {
  state.chat = null;
  state.running = false;
  state.live = null;
  state.notices = [];
  showView('chat');
  loadRoles();
  renderMessages();
  renderChatList();
  updateSend();
  $('#input').focus();
}

async function openChat(id) {
  const c = await api.getChat(id);
  if (!c?.id) return refreshChats();
  state.chat = c;
  state.running = !!c.running;
  state.live = null;
  state.notices = [];
  showView('chat');
  selectModel(c.provider || 'ollama', c.model);
  loadRoles();
  updateCaps();
  renderMessages();
  renderChatList();
  updateSend();
  scrollToBottom(true);
}

$('#newChatBtn').addEventListener('click', newChat);

// ================= roles =================
// A role picks which toolboxes and skills a chat can use. Stored per chat; new chats use the last one picked.
const roleById = (id) => (state.config.roles || []).find((r) => r.id === id) || null;
const currentRoleId = () => state.chat?.role || state.config.defaultRole || 'general';
function loadRoles() {
  const sel = $('#roleSelect');
  const roles = state.config.roles || [];
  sel.innerHTML = roles.map((r) => `<option value="${esc(r.id)}">Role: ${esc(r.name)}</option>`).join('');
  const want = currentRoleId();
  sel.value = roles.some((r) => r.id === want) ? want : roles[0]?.id || '';
  sel.classList.toggle('hidden', !roles.length);
  updateToolBadge();
  renderFolder();
}

// ---------- working folder (per chat; new chats start in the last one used) ----------
const currentCwd = () => (state.chat ? state.chat.cwd || '' : state.config.defaultCwd || '');
function renderFolder() {
  const cwd = currentCwd();
  const name = cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd : 'No folder';
  $('#folderName').textContent = name;
  $('#folderBtn').title = cwd ? `Working folder: ${cwd}\nClick to change.` : 'Working folder for this chat: where it saves scripts and scratch files. Click to choose one.';
  $('#folderBtn').classList.toggle('set', !!cwd);
  $('#folderClear').classList.toggle('hidden', !cwd);
}
async function setCwd(cwd) {
  state.config = await api.setConfig({ defaultCwd: cwd });
  if (state.chat) state.chat = { ...state.chat, ...(await api.updateChat(state.chat.id, { cwd })) };
  renderFolder();
}
$('#folderBtn').addEventListener('click', async () => {
  const picked = await api.pickFolder(currentCwd() || undefined);
  if (picked) await setCwd(picked);
});
$('#folderClear').addEventListener('click', () => setCwd(''));
$('#roleSelect').addEventListener('change', async () => {
  const role = $('#roleSelect').value;
  state.config = await api.setConfig({ defaultRole: role });
  if (state.chat) state.chat = { ...state.chat, ...(await api.updateChat(state.chat.id, { role })) };
  updateToolBadge();
});

// ================= models =================
const modelKey = (provider, name) => `${provider}|${name}`;
function selected() {
  const v = $('#modelSelect').value;
  const i = v.indexOf('|');
  return i < 0 ? { provider: '', model: '' } : { provider: v.slice(0, i), model: v.slice(i + 1) };
}
function selectModel(provider, model) {
  const key = modelKey(provider, model);
  if ([...$('#modelSelect').options].some((o) => o.value === key)) { $('#modelSelect').value = key; updateCaps(); }
}

async function loadModels() {
  const sel = $('#modelSelect');
  const groups = await api.listModels();
  state.models = groups.flatMap((g) => g.models.map((m) => ({ ...m, provider: g.provider, providerName: g.providerName })));
  const failed = groups.filter((g) => g.error);
  const hint = failed.map((g) => g.provider === 'ollama'
    ? `Can't reach Ollama at ${state.config.ollamaHost}. Start Ollama, change the host, or add another provider in Settings.`
    : `${g.providerName}: ${g.error}`).join('\n');
  if (!state.models.length) {
    sel.innerHTML = `<option value="">${groups.length ? 'No models available' : 'No providers enabled'}</option>`;
    $('#emptyHint').textContent = hint || 'No models found. Pull one with "ollama pull gemma3", or add a provider in Settings.';
    return;
  }
  const withModels = groups.filter((g) => g.models.length);
  const multi = withModels.length > 1;
  sel.innerHTML = withModels.map((g) => {
    const opts = g.models.map((m) => `<option value="${esc(modelKey(g.provider, m.name))}">${esc(m.name)}</option>`).join('');
    return multi ? `<optgroup label="${esc(g.providerName)}">${opts}</optgroup>` : opts;
  }).join('');
  sel.title = multi ? 'Model' : `Model (${withModels[0].providerName})`;
  const want = state.chat ? modelKey(state.chat.provider || 'ollama', state.chat.model) : modelKey(state.config.defaultProvider || 'ollama', state.config.defaultModel);
  sel.value = [...sel.options].some((o) => o.value === want) ? want : sel.options[0].value;
  $('#emptyHint').textContent = hint;
  updateCaps();
}

$('#modelSelect').addEventListener('change', async () => {
  const { provider, model } = selected();
  state.config = await api.setConfig({ defaultModel: model, defaultProvider: provider });
  if (state.chat) state.chat = { ...state.chat, ...(await api.updateChat(state.chat.id, { model, provider })) };
  updateCaps();
});

async function updateCaps() {
  const { provider, model } = selected();
  const el = $('#caps');
  el.innerHTML = '';
  if (!model) return;
  try {
    const info = await api.showModel(provider, model);
    const show = ['tools', 'vision', 'thinking'].filter((c) => info.capabilities.includes(c));
    const providerCount = new Set(state.models.map((m) => m.provider)).size;
    const pName = state.models.find((m) => m.provider === provider)?.providerName;
    el.innerHTML = (providerCount > 1 && pName ? `<span class="cap" title="Provider">${esc(pName)}</span>` : '') + show.map((c) => `<span class="cap">${c}</span>`).join('');
    state.modelCaps = info.capabilities;
  } catch { state.modelCaps = []; }
  updateToolBadge();
}

function updateToolBadge() {
  const role = roleById($('#roleSelect')?.value || currentRoleId());
  const boxes = role && Array.isArray(role.toolboxes) ? new Set(role.toolboxes) : null;
  const picked = new Set(role?.tools || []);
  const tools = state.ext.tools.filter((t) => t.enabled && t.toolbox !== null && (!boxes || boxes.has(t.toolbox) || picked.has(t.name)));
  const n = tools.length;
  const supports = !state.modelCaps || state.modelCaps.length === 0 || state.modelCaps.includes('tools');
  $('#toolBadge').textContent = boxes && !n ? 'no tools' : n ? (supports ? `${n} tools` : 'no tool support') : '';
  $('#toolBadge').title = supports ? tools.map((t) => t.name).join(', ') || 'This role has no tools.' : 'This model cannot call tools. Skills still work with /name.';
}

// ================= messages =================
function renderMessages() {
  const box = $('#messages');
  const msgs = state.chat?.messages || [];
  $('#empty').classList.toggle('hidden', msgs.length > 0 || state.running);
  box.innerHTML = '';
  let lastAssistant = -1;
  msgs.forEach((m, i) => { if (m.role === 'assistant') lastAssistant = i; });
  msgs.forEach((m, i) => {
    if (m.role === 'user') box.appendChild(renderUser(m));
    else if (m.role === 'assistant') {
      if (!m.content && !m.thinking) return;
      box.appendChild(renderAssistant(m, i === lastAssistant && !state.running));
    } else if (m.role === 'tool') box.appendChild(renderTool(m));
  });
  for (const n of state.notices) box.insertAdjacentHTML('beforeend', `<div class="notice ${n.error ? 'error' : ''}">${esc(n.text)}</div>`);
  if (state.live) box.appendChild(state.live.el);
}

function renderUser(m) {
  const el = document.createElement('div');
  el.className = 'msg user';
  let html = '';
  if (m.skill) html += `<div class="skill-tag">/${esc(m.skill)}</div>`;
  if (m.images?.length) html += `<div class="imgs">${m.images.map((b) => `<img src="data:image/png;base64,${b}">`).join('')}</div>`;
  if (m.content) html += `<div class="bubble">${esc(m.content)}</div>`;
  el.innerHTML = html;
  return el;
}

function renderAssistant(m, isLast) {
  const el = document.createElement('div');
  el.className = 'msg assistant' + (isLast ? ' last' : '');
  let html = '';
  if (m.thinking) html += `<details class="thinking"><summary>Thought</summary><div class="think-body">${esc(m.thinking)}</div></details>`;
  html += `<div class="content">${md(m.content)}</div>`;
  if (m.content) {
    const tps = m.stats?.evalMs ? (m.stats.evalCount / (m.stats.evalMs / 1000)).toFixed(1) : null;
    html += `<div class="actions"><button data-act="copy">Copy</button>${isLast ? '<button data-act="retry">Retry</button>' : ''}${tps ? `<span class="stats">${m.stats.evalCount} tokens · ${tps} tok/s</span>` : ''}</div>`;
  }
  el.innerHTML = html;
  decorateCode(el);
  el.querySelector('[data-act=copy]')?.addEventListener('click', () => { navigator.clipboard.writeText(m.content); toast('Copied'); });
  el.querySelector('[data-act=retry]')?.addEventListener('click', retry);
  return el;
}

function renderTool(m) {
  const el = document.createElement('details');
  el.className = 'tool-card';
  const argsText = JSON.stringify(m.args || {});
  const label = { running: 'running…', awaiting: 'waiting for approval', ok: m.ms != null ? `${m.ms} ms` : '', error: 'error' }[m.status] || '';
  el.innerHTML = `<summary><span class="status ${m.status || 'ok'}"></span><span class="name">${esc(m.tool_name)}</span><span class="args-preview">${esc(argsText)}</span><span class="muted small">${label}</span></summary>
    <div class="body"><div class="label">Arguments</div>${renderArgs(m.args)}<div class="label">Result</div><pre>${esc(m.content || '')}</pre>${imgsHtml(m.images)}</div>`;
  return el;
}

function imgMime(b64) {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  if (b64.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}
function imgsHtml(images) {
  return (images || []).map((b) => `<img class="tool-img" src="data:${imgMime(b)};base64,${b}">`).join('');
}

// Tool arguments: multi-line strings (code, file contents) get their own readable block; the rest stays JSON.
function renderArgs(args) {
  const simple = {};
  let blocks = '';
  for (const [k, v] of Object.entries(args || {})) {
    if (typeof v === 'string' && (v.includes('\n') || v.length > 200)) blocks += `<div class="arg-name mono">${esc(k)}</div><pre class="arg-block">${esc(v)}</pre>`;
    else simple[k] = v;
  }
  const json = Object.keys(simple).length ? `<pre>${esc(JSON.stringify(simple, null, 2))}</pre>` : '';
  return json + blocks || '<pre>{}</pre>';
}

function decorateCode(root) {
  root.querySelectorAll('pre').forEach((pre) => {
    const b = document.createElement('button');
    b.className = 'copy';
    b.textContent = 'Copy';
    b.addEventListener('click', () => { navigator.clipboard.writeText(pre.querySelector('code')?.innerText || pre.innerText); b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); });
    pre.appendChild(b);
  });
}

function startLive() {
  const el = document.createElement('div');
  el.className = 'msg assistant';
  el.innerHTML = '<details class="thinking hidden" open><summary>Thinking…</summary><div class="think-body"></div></details><div class="content cursor"></div>';
  state.live = { el, content: '', thinking: '', raf: 0 };
  $('#messages').appendChild(el);
  scrollToBottom();
}

function paintLive() {
  const l = state.live;
  if (!l || l.raf) return;
  l.raf = requestAnimationFrame(() => {
    l.raf = 0;
    const near = isNearBottom();
    if (l.thinking) {
      const d = l.el.querySelector('.thinking');
      d.classList.remove('hidden');
      d.querySelector('.think-body').textContent = l.thinking;
      if (l.content) { d.open = false; d.querySelector('summary').textContent = 'Thought'; }
    }
    l.el.querySelector('.content').innerHTML = md(l.content);
    if (near) scrollToBottom(true);
  });
}

function isNearBottom() {
  const b = $('#messages');
  return b.scrollHeight - b.scrollTop - b.clientHeight < 120;
}
function scrollToBottom(force) {
  const b = $('#messages');
  if (force || isNearBottom()) b.scrollTop = b.scrollHeight;
}

api.onChatEvent((ev) => {
  if (!state.chat || (ev.chatId !== state.chat.id && ev.chatId !== '*')) {
    if (ev.type === 'done') refreshChats();
    return;
  }
  switch (ev.type) {
    case 'assistant_start':
      startLive();
      break;
    case 'delta':
      if (!state.live) startLive();
      if (ev.content) state.live.content += ev.content;
      if (ev.thinking) state.live.thinking += ev.thinking;
      paintLive();
      break;
    case 'sync':
      state.chat = ev.chat;
      state.live = null;
      renderMessages();
      scrollToBottom();
      break;
    case 'notice':
      state.notices.push({ text: ev.text });
      renderMessages();
      scrollToBottom();
      break;
    case 'error':
      state.notices.push({ text: ev.text, error: true });
      renderMessages();
      scrollToBottom(true);
      break;
    case 'done':
      state.chat = ev.chat;
      state.running = false;
      state.live = null;
      renderMessages();
      updateSend();
      refreshChats();
      break;
  }
});

// ================= tool approval =================
api.onConfirm((req) => {
  const card = $('#modalCard');
  card.innerHTML = `<h3>Allow tool call?</h3>
    <p class="muted small">The model wants to run <b class="mono">${esc(req.name)}</b> <span class="chip">${esc(req.source)}</span></p>
    ${renderArgs(req.args)}
    <div class="row confirm-actions">
      <button class="btn" data-a="deny">Deny</button>
      <span class="spacer"></span>
      <button class="btn" data-a="chat" title="Don't ask again in this chat for any tool from ${esc(req.source)}">Allow all ${esc(req.source.replace(/^\w+:/, ''))} tools for this chat</button>
      <button class="btn" data-a="tool" title="Don't ask again in this chat before running ${esc(req.name)}">Allow <span class="mono">${esc(req.name)}</span> for this chat</button>
      <button class="btn primary" data-a="allow">Allow once</button>
    </div>`;
  $('#modal').classList.remove('hidden');
  const done = (ok, scope) => { $('#modal').classList.add('hidden'); api.confirmReply({ id: req.id, ok, scope }); };
  card.querySelector('[data-a=allow]').onclick = () => done(true);
  card.querySelector('[data-a=tool]').onclick = () => done(true, 'tool');
  card.querySelector('[data-a=chat]').onclick = () => done(true, 'chat');
  card.querySelector('[data-a=deny]').onclick = () => done(false);
  card.querySelector('[data-a=allow]').focus();
});

// ================= composer =================
const input = $('#input');

function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 240) + 'px';
}

function updateSend() {
  const btn = $('#sendBtn');
  btn.classList.toggle('stop', state.running);
  btn.title = state.running ? 'Stop' : 'Send (Enter)';
  btn.disabled = !state.running && !input.value.trim() && !state.images.length && !state.skill;
}

input.addEventListener('input', () => { autosize(); updateSend(); updateSlash(); });
input.addEventListener('keydown', (e) => {
  if (!$('#slashMenu').classList.contains('hidden')) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); moveSlash(e.key === 'ArrowDown' ? 1 : -1); return; }
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickSlash(); return; }
    if (e.key === 'Escape') { hideSlash(); return; }
  }
  if (e.key === 'Backspace' && !input.value && state.skill) { setSkill(null); return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!state.running) send(); }
});
$('#sendBtn').addEventListener('click', () => (state.running ? api.stop(state.chat.id) : send()));

async function send() {
  const content = input.value.trim();
  if (!content && !state.images.length && !state.skill) return;
  const { provider, model } = selected();
  if (!model) { toast('No model selected'); return; }
  if (!state.chat) {
    state.chat = await api.createChat(model, provider, $('#roleSelect').value || undefined, currentCwd() || undefined);
  }
  const payload = { chatId: state.chat.id, content, images: state.images, skill: state.skill };
  input.value = '';
  state.images = [];
  setSkill(null);
  renderAttachments();
  autosize();
  state.running = true;
  state.notices = [];
  updateSend();
  try {
    state.chat = await api.send(payload);
  } catch (e) {
    state.running = false;
    state.notices.push({ text: e.message, error: true });
  }
  renderMessages();
  scrollToBottom(true);
  refreshChats();
}

async function retry() {
  if (!state.chat || state.running) return;
  state.running = true;
  state.notices = [];
  updateSend();
  state.chat = await api.retry({ chatId: state.chat.id });
  renderMessages();
}

// ---- slash skills ----
let slashSel = 0;
function slashMatches() {
  const m = /^\/([\w-]*)$/.exec(input.value);
  if (!m) return null;
  return state.ext.skills.filter((s) => s.enabled && s.name.toLowerCase().includes(m[1].toLowerCase()));
}
function updateSlash() {
  const items = slashMatches();
  const menu = $('#slashMenu');
  if (!items) { hideSlash(); return; }
  slashSel = Math.min(slashSel, Math.max(0, items.length - 1));
  menu.innerHTML = items.length
    ? items.map((s, i) => `<button data-i="${i}" class="${i === slashSel ? 'sel' : ''}">/${esc(s.name)}<span class="d">${esc(s.description)}</span></button>`).join('')
    : '<div class="muted small" style="padding:8px">No matching skills. Add one in Extensions → New → Skill.</div>';
  menu.classList.remove('hidden');
  menu.querySelectorAll('button').forEach((b) => b.addEventListener('mousedown', (e) => { e.preventDefault(); slashSel = +b.dataset.i; pickSlash(); }));
}
function moveSlash(d) {
  const items = slashMatches() || [];
  slashSel = (slashSel + d + items.length) % Math.max(1, items.length);
  updateSlash();
}
function pickSlash() {
  const s = (slashMatches() || [])[slashSel];
  hideSlash();
  if (!s) return;
  input.value = '';
  setSkill(s.name);
  updateSend();
}
function hideSlash() { $('#slashMenu').classList.add('hidden'); slashSel = 0; }
function setSkill(name) {
  state.skill = name;
  const chip = $('#skillChip');
  chip.classList.toggle('hidden', !name);
  if (name) {
    chip.innerHTML = `/${esc(name)} <button title="Remove">✕</button>`;
    chip.querySelector('button').onclick = () => { setSkill(null); updateSend(); };
  }
}

// ---- images ----
$('#attachBtn').addEventListener('click', () => $('#fileInput').click());
$('#fileInput').addEventListener('change', async (e) => { await addFiles(e.target.files); e.target.value = ''; });
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => { e.preventDefault(); addFiles(e.dataTransfer.files); });
input.addEventListener('paste', (e) => {
  const files = [...e.clipboardData.files].filter((f) => f.type.startsWith('image/'));
  if (files.length) { e.preventDefault(); addFiles(files); }
});

async function addFiles(files) {
  for (const f of files) {
    if (f.type.startsWith('image/')) {
      state.images.push(await readAsBase64(f));
    } else if (f.size < 512 * 1024) {
      const text = await f.text();
      input.value += `${input.value ? '\n\n' : ''}<file name="${f.name}">\n${text}\n</file>\n`;
      autosize();
    } else {
      toast(`${f.name} is too large to attach`);
    }
  }
  if (state.images.length && state.modelCaps && !state.modelCaps.includes('vision')) toast('This model has no vision support; images may be ignored');
  renderAttachments();
  updateSend();
}
function readAsBase64(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
}
function renderAttachments() {
  const box = $('#attachments');
  box.innerHTML = state.images.map((b, i) => `<div class="att"><img src="data:image/png;base64,${b}"><button data-i="${i}">✕</button></div>`).join('');
  box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { state.images.splice(+b.dataset.i, 1); renderAttachments(); updateSend(); }));
}

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') { e.preventDefault(); newChat(); }
  if (e.key === 'Escape' && state.running && state.chat) api.stop(state.chat.id);
});

// ================= extensions view =================
api.onExtChanged((snap) => {
  state.ext = snap;
  updateExtCount();
  updateToolBadge();
  if ($('#extView').classList.contains('active')) renderExt();
});
api.onLog((entry) => {
  if (state.extTab === 'logs' && $('#extView').classList.contains('active')) {
    const box = $('.logs');
    if (box) { box.insertAdjacentHTML('beforeend', logLine(entry)); box.scrollTop = box.scrollHeight; }
  }
});

function updateExtCount() {
  const e = state.ext;
  $('#extCount').textContent = e.errors.length ? `${e.errors.length} error${e.errors.length > 1 ? 's' : ''}` : `${e.tools.filter((t) => t.enabled).length} tools · ${e.skills.filter((s) => s.enabled).length} skills`;
  $('#extCount').style.color = e.errors.length ? 'var(--err)' : '';
}

$('#extTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  state.extTab = b.dataset.tab;
  renderExt();
});
$('#homeLink').addEventListener('click', (e) => { e.preventDefault(); api.open(''); });
$('#reloadBtn').addEventListener('click', async () => { state.ext = await api.extReload(); renderExt(); updateExtCount(); toast('Reloaded'); });
$('#newExtBtn').addEventListener('click', (e) => { e.stopPropagation(); $('#newExtMenu').classList.toggle('hidden'); });
document.addEventListener('click', () => $('#newExtMenu').classList.add('hidden'));
$$('#newExtMenu button').forEach((b) => b.addEventListener('click', () => promptScaffold(b.dataset.kind)));

function promptScaffold(kind) {
  const card = $('#modalCard');
  card.innerHTML = `<h3>New ${kind}</h3><p class="muted small">Creates a template in ${esc(state.ext.home)} and opens it in your editor.</p>
    <input id="scaffoldName" placeholder="name, e.g. ${kind === 'skill' ? 'code-review' : 'weather'}" />
    <div class="row"><button class="btn" data-a="cancel">Cancel</button><button class="btn primary" data-a="ok">Create</button></div>`;
  $('#modal').classList.remove('hidden');
  const nameEl = $('#scaffoldName');
  nameEl.focus();
  const close = () => $('#modal').classList.add('hidden');
  const ok = async () => {
    try {
      await api.scaffold(kind, nameEl.value);
      close();
      state.extTab = kind === 'tool' ? 'tools' : kind === 'skill' ? 'skills' : 'plugins';
      state.ext = await api.extSnapshot();
      renderExt();
    } catch (e) { toast(e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
  };
  card.querySelector('[data-a=ok]').onclick = ok;
  card.querySelector('[data-a=cancel]').onclick = close;
  nameEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') ok(); if (e.key === 'Escape') close(); });
}

function toggleHtml(kind, name, on) {
  return `<label class="toggle" title="${on ? 'Enabled' : 'Disabled'}"><input type="checkbox" data-kind="${kind}" data-name="${esc(name)}" ${on ? 'checked' : ''}><span></span></label>`;
}

function renderExt() {
  const e = state.ext;
  $('#homeLink').textContent = e.home || '~/.nollama';
  const counts = { tools: e.tools.length, skills: e.skills.length, plugins: e.plugins.length, mcp: e.mcp.length };
  $$('#extTabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === state.extTab);
    const n = counts[b.dataset.tab];
    b.innerHTML = b.textContent.replace(/\d+$/, '').trim() + (n != null ? ` <span class="n muted">${n}</span>` : '');
  });
  $('#extErrors').innerHTML = e.errors.length
    ? `<div class="err-banner"><b>Some extensions failed to load</b>${e.errors.map((x) => `<div><span class="mono">${esc(x.source)}</span>: ${esc(x.message)}</div>`).join('')}</div>`
    : '';
  const body = $('#extBody');
  const tab = state.extTab;
  if (tab === 'tools') body.innerHTML = e.tools.length ? e.tools.map(toolItem).join('') : emptyList('No tools yet.', 'tool');
  if (tab === 'skills') body.innerHTML = e.skills.length ? e.skills.map(skillItem).join('') : emptyList('No skills yet.', 'skill');
  if (tab === 'plugins') body.innerHTML = e.plugins.length ? e.plugins.map(pluginItem).join('') : emptyList('No plugins yet.', 'plugin');
  if (tab === 'mcp') body.innerHTML = mcpView(e.mcp);
  if (tab === 'logs') renderLogs();

  body.querySelectorAll('.toggle input').forEach((cb) => cb.addEventListener('change', async () => {
    await api.extToggle(cb.dataset.kind, cb.dataset.name, cb.checked);
  }));
  body.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => api.open(b.dataset.open)));
  body.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => promptScaffold(b.dataset.new)));
  body.querySelectorAll('[data-expand]').forEach((b) => b.addEventListener('click', () => {
    const n = b.dataset.expand;
    state.openTools.has(n) ? state.openTools.delete(n) : state.openTools.add(n);
    renderExt();
  }));
  body.querySelectorAll('[data-run]').forEach((b) => b.addEventListener('click', () => testTool(b.dataset.run, b.closest('.ext-item'))));
}

function emptyList(text, kind) {
  return `<div class="empty-list">${text}<br><button class="btn sm" data-new="${kind}">Create a ${kind}</button></div>`;
}

function exampleArgs(schema) {
  const out = {};
  for (const [k, p] of Object.entries(schema?.properties || {})) {
    out[k] = p.default ?? (p.enum ? p.enum[0] : p.type === 'number' || p.type === 'integer' ? 0 : p.type === 'boolean' ? false : p.type === 'array' ? [] : p.type === 'object' ? {} : '');
  }
  return out;
}

function toolItem(t) {
  const open = state.openTools.has(t.name);
  return `<div class="ext-item ${t.enabled ? '' : 'off'}">
    <div class="ext-head">${toggleHtml('tool', t.name, t.enabled)}
      <div class="info"><div class="title"><span class="mono">${esc(t.name)}</span><span class="chip">${esc(t.source)}</span>${t.confirm ? '<span class="chip warn">asks first</span>' : ''}</div>
      <div class="desc">${esc(t.description)}</div></div>
      <button class="btn sm" data-expand="${esc(t.name)}">${open ? 'Close' : 'Test'}</button>
    </div>
    ${open ? `<div class="ext-detail">
      <div class="label muted small">Parameters</div><pre>${esc(JSON.stringify(t.parameters, null, 2))}</pre>
      <div class="label muted small">Arguments (JSON)</div><textarea rows="4" class="args">${esc(JSON.stringify(exampleArgs(t.parameters), null, 2))}</textarea>
      <div class="row"><button class="btn primary sm" data-run="${esc(t.name)}">Run</button><span class="muted small run-meta"></span></div>
      <pre class="out hidden"></pre></div>` : ''}
  </div>`;
}

async function testTool(name, item) {
  let args;
  try { args = JSON.parse(item.querySelector('.args').value || '{}'); } catch (e) { toast('Arguments are not valid JSON'); return; }
  const out = item.querySelector('.out');
  const meta = item.querySelector('.run-meta');
  meta.textContent = 'running…';
  const r = await api.runTool(name, args);
  out.classList.remove('hidden');
  out.textContent = r.result;
  out.style.color = r.ok ? '' : 'var(--err)';
  out.insertAdjacentHTML('beforeend', imgsHtml(r.images));
  meta.textContent = `${r.ok ? 'ok' : 'error'} · ${r.ms} ms`;
}

function skillItem(s) {
  return `<div class="ext-item ${s.enabled ? '' : 'off'}">
    <div class="ext-head">${toggleHtml('skill', s.name, s.enabled)}
      <div class="info"><div class="title">/${esc(s.name)}<span class="chip">${esc(s.source)}</span>${s.always ? '<span class="chip ok">always on</span>' : '<span class="chip">on demand</span>'}</div>
      <div class="desc">${esc(s.description)}</div></div>
      <button class="btn sm" data-open="${esc(s.file)}">Edit</button>
    </div></div>`;
}

function pluginItem(p) {
  const chips = [
    ...p.tools.map((t) => `<span class="chip">tool: ${esc(t)}</span>`),
    ...p.skills.map((s) => `<span class="chip">skill: ${esc(s)}</span>`),
    ...p.hooks.map((h) => `<span class="chip">hook: ${esc(h)}</span>`),
  ].join(' ');
  return `<div class="ext-item ${p.enabled ? '' : 'off'}">
    <div class="ext-head">${toggleHtml('plugin', p.name, p.enabled)}
      <div class="info"><div class="title">${esc(p.name)} <span class="muted small">${esc(p.version)}</span>${p.error ? '<span class="chip err">failed</span>' : ''}</div>
      <div class="desc">${esc(p.description)}</div>
      ${p.error ? `<div class="desc" style="color:var(--err)">${esc(p.error)}</div>` : ''}
      <div class="row" style="margin-top:6px">${chips}</div></div>
      <button class="btn sm" data-open="${esc(p.dir)}">Open</button>
    </div></div>`;
}

function mcpView(list) {
  const items = list.map((s) => `<div class="ext-item ${s.status === 'disabled' ? 'off' : ''}">
    <div class="ext-head">${toggleHtml('mcp', s.name, s.status !== 'disabled')}
      <div class="info"><div class="title">${esc(s.name)}<span class="chip">${esc(s.transport)}</span><span class="chip">${esc(s.source)}</span>
        <span class="chip ${s.status === 'connected' ? 'ok' : s.status === 'error' ? 'err' : ''}">${esc(s.status)}</span></div>
      <div class="desc">${s.error ? esc(s.error) : s.tools.length ? s.tools.map(esc).join(', ') : ''}</div></div>
    </div></div>`).join('');
  return `<div class="row" style="margin-bottom:12px"><span class="muted small">Servers come from <span class="mono">mcp.json</span> (same format as Claude's <span class="mono">mcpServers</span>) and from plugin manifests.</span><span class="spacer"></span><button class="btn sm" data-open="mcp.json">Edit mcp.json</button></div>`
    + (items || '<div class="empty-list">No MCP servers configured.</div>');
}

function logLine(l) {
  const t = new Date(l.t).toLocaleTimeString();
  return `<div class="${l.level}">${t} [${esc(l.source)}] ${esc(l.text)}</div>`;
}
async function renderLogs() {
  const logs = await api.logs();
  $('#extBody').innerHTML = `<div class="row" style="margin-bottom:8px"><span class="muted small">Output from ctx.log(), MCP server stderr and load errors.</span><span class="spacer"></span><button class="btn sm" id="clearLogs">Clear</button></div>
    <div class="logs">${logs.map(logLine).join('') || '<span class="muted">No logs yet.</span>'}</div>`;
  const box = $('.logs');
  box.scrollTop = box.scrollHeight;
  $('#clearLogs').onclick = async () => { await api.clearLogs(); renderLogs(); };
}

// ================= settings =================
// ---------- roles editor ----------
let roleDraft = [];
const roleSlug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'role';
function renderRoles() {
  const box = $('#roleList');
  const toolboxes = state.ext.toolboxes || [];
  const skills = state.ext.skills || [];
  box.innerHTML = '';
  roleDraft.forEach((r, i) => {
    const all = !Array.isArray(r.toolboxes);
    r.tools ||= [];
    const known = new Set(toolboxes.map((b) => b.name));
    const missing = all ? [] : r.toolboxes.filter((n) => !known.has(n));
    const el = document.createElement('div');
    el.className = 'role-edit';
    // Each toolbox: tick it for all its tools, or open it and tick single tools.
    const boxHtml = (b) => {
      const whole = !all && r.toolboxes.includes(b.name);
      const picked = b.tools.filter((t) => r.tools.includes(t)).length;
      return `<div class="tb">
        <label title="${esc(b.description)}"><input type="checkbox" data-box="${esc(b.name)}" ${whole ? 'checked' : ''}> <b>${esc(b.name)}</b>
          <span class="muted small">${whole ? `all ${b.tools.length} tools` : picked ? `${picked} of ${b.tools.length} tools` : `${b.tools.length} tools`}</span></label>
        <details ${picked && !whole ? 'open' : ''}><summary class="small muted">pick single tools</summary>
          <div class="boxes">${b.tools.map((t) => `<label><input type="checkbox" data-tool="${esc(t)}" ${whole || r.tools.includes(t) ? 'checked' : ''} ${whole ? 'disabled' : ''}> ${esc(t)}</label>`).join('')}</div>
        </details></div>`;
    };
    el.innerHTML = `
      <div class="row"><label style="flex:1">Name <input data-f="name" value="${esc(r.name)}"></label>
        <button class="btn sm" data-a="dup" title="Make a new role starting from this one">Duplicate</button>
        ${r.id === 'general' ? '' : '<button class="btn sm" data-a="remove">Remove</button>'}</div>
      <label class="small">System prompt for this role <span class="muted">(replaces the default system prompt above; leave empty to use the default)</span>
        <textarea data-f="systemPrompt" rows="3" placeholder="${esc(state.config.systemPrompt || '')}">${esc(r.systemPrompt || '')}</textarea></label>
      <div class="row small">
        <label class="row"><input type="radio" name="rmode${i}" data-mode="all" ${all ? 'checked' : ''}> All tools (loaded on demand)</label>
        <label class="row"><input type="radio" name="rmode${i}" data-mode="some" ${all ? '' : 'checked'}> Only the tools ticked below:</label>
      </div>
      <div class="tbs ${all ? 'hidden' : ''}" data-boxes>
        ${toolboxes.map(boxHtml).join('')}
        ${missing.map((n) => `<div class="tb"><label class="muted" title="Not installed or turned off"><input type="checkbox" data-box="${esc(n)}" checked> <b>${esc(n)}</b> (not loaded)</label></div>`).join('')}
        ${toolboxes.length || missing.length ? '' : '<span class="muted small">No toolboxes installed.</span>'}
      </div>
      <div class="small muted">Load these skills at the start:</div>
      <div class="boxes">
        ${skills.map((s) => `<label title="${esc(s.description)}"><input type="checkbox" data-skill="${esc(s.name)}" ${(r.skills || []).includes(s.name) ? 'checked' : ''}> ${esc(s.name)}</label>`).join('') || '<span class="muted small">No skills installed.</span>'}
      </div>
      <div class="small muted">Remote hosts <span class="muted">(your machines for this role, e.g. your Kali box; the model connects to them by name with the ssh tools)</span></div>
      <div class="hosts">
        ${(r.hosts || []).map((h, j) => `<div class="host-row" data-host="${j}">
          <input data-h="name" placeholder="name, e.g. kali" value="${esc(h.name || '')}">
          <input data-h="host" placeholder="user@host or user@host:port" value="${esc(h.host || '')}">
          <input data-h="key" placeholder="private key file (optional)" value="${esc(h.key || '')}">
          <button class="btn sm" data-a="key" title="Choose the private key file">Key…</button>
          <button class="btn sm" data-a="delhost" title="Remove this host">×</button>
        </div>`).join('')}
        <div><button class="btn sm" data-a="addhost">Add host</button></div>
      </div>
      ${r.prompt ? `<label class="small">Extra instructions <span class="muted">(older setting, added after the prompt; clear it to remove)</span><textarea data-f="prompt">${esc(r.prompt)}</textarea></label>` : ''}`;
    el.querySelector('[data-f=name]').addEventListener('input', (e) => { r.name = e.target.value; roleDirty(); });
    el.querySelector('[data-f=systemPrompt]').addEventListener('input', (e) => { r.systemPrompt = e.target.value; roleDirty(); });
    el.querySelector('[data-f=prompt]')?.addEventListener('input', (e) => { r.prompt = e.target.value; roleDirty(); });
    el.querySelectorAll('[data-mode]').forEach((inp) => inp.addEventListener('change', () => {
      r.toolboxes = inp.dataset.mode === 'all' ? null : [...el.querySelectorAll('[data-box]:checked')].map((x) => x.dataset.box);
      el.querySelector('[data-boxes]').classList.toggle('hidden', inp.dataset.mode === 'all');
      roleDirty();
    }));
    el.querySelectorAll('[data-box]').forEach((inp) => inp.addEventListener('change', () => {
      r.toolboxes = [...el.querySelectorAll('[data-box]:checked')].map((x) => x.dataset.box);
      // A whole toolbox replaces single picks from it.
      const b = toolboxes.find((x) => x.name === inp.dataset.box);
      if (b && inp.checked) r.tools = r.tools.filter((t) => !b.tools.includes(t));
      renderRoles();
      roleDirty();
    }));
    el.querySelectorAll('[data-tool]').forEach((inp) => inp.addEventListener('change', () => {
      const t = inp.dataset.tool;
      r.tools = inp.checked ? [...new Set([...r.tools, t])] : r.tools.filter((x) => x !== t);
      roleDirty();
    }));
    el.querySelectorAll('[data-skill]').forEach((inp) => inp.addEventListener('change', () => {
      r.skills = [...el.querySelectorAll('[data-skill]:checked')].map((x) => x.dataset.skill);
      roleDirty();
    }));
    el.querySelector('[data-a=remove]')?.addEventListener('click', () => { roleDraft.splice(i, 1); renderRoles(); roleDirty(); });
    // Remote hosts
    r.hosts ||= [];
    el.querySelectorAll('.host-row').forEach((row) => {
      const h = r.hosts[Number(row.dataset.host)];
      row.querySelectorAll('[data-h]').forEach((inp) => inp.addEventListener('input', () => { h[inp.dataset.h] = inp.value.trim(); roleDirty(); }));
      row.querySelector('[data-a=key]').addEventListener('click', async () => {
        const f = await api.pickKeyFile(h.key || undefined);
        if (f) { h.key = f; row.querySelector('[data-h=key]').value = f; roleDirty(); }
      });
      row.querySelector('[data-a=delhost]').addEventListener('click', () => { r.hosts.splice(Number(row.dataset.host), 1); renderRoles(); roleDirty(); });
    });
    el.querySelector('[data-a=addhost]').addEventListener('click', () => { r.hosts.push({ name: '', host: '', key: '' }); renderRoles(); roleDirty(); });
    el.querySelector('[data-a=dup]').addEventListener('click', () => {
      roleDraft.splice(i + 1, 0, { ...r, id: '', name: `${r.name} (copy)`, toolboxes: Array.isArray(r.toolboxes) ? [...r.toolboxes] : null, tools: [...r.tools], skills: [...(r.skills || [])], hosts: (r.hosts || []).map((h) => ({ ...h })) });
      renderRoles();
      roleDirty();
    });
    box.appendChild(el);
  });
}
function roleDirty() { $('#roleSavedMsg').textContent = 'Unsaved changes'; }
$('#addRoleBtn').addEventListener('click', () => {
  roleDraft.push({ id: '', name: 'New role', toolboxes: [], tools: [], skills: [], systemPrompt: '', hosts: [] });
  renderRoles();
  roleDirty();
});
$('#saveRolesBtn').addEventListener('click', async () => {
  const used = new Set();
  const roles = roleDraft.map((r) => {
    let id = r.id || roleSlug(r.name);
    while (used.has(id)) id += '-2';
    used.add(id);
    const role = {
      id, name: r.name.trim() || id, toolboxes: Array.isArray(r.toolboxes) ? r.toolboxes : null, tools: Array.isArray(r.toolboxes) ? r.tools || [] : [],
      skills: r.skills || [], systemPrompt: r.systemPrompt || '',
      hosts: (r.hosts || []).filter((h) => h.name && h.host).map((h) => ({ name: h.name, host: h.host, ...(h.key ? { key: h.key } : {}) })),
    };
    if (r.prompt?.trim()) role.prompt = r.prompt;
    return role;
  });
  state.config = await api.setConfig({ roles });
  roleDraft = roles.map((r) => ({ ...r }));
  renderRoles();
  loadRoles();
  $('#roleSavedMsg').textContent = 'Saved';
});

function fillSettings() {
  roleDraft = (state.config.roles || []).map((r) => ({ ...r, toolboxes: Array.isArray(r.toolboxes) ? [...r.toolboxes] : null, tools: [...(r.tools || [])], skills: [...(r.skills || [])], hosts: (r.hosts || []).map((h) => ({ ...h })) }));
  renderRoles();
  $('#roleSavedMsg').textContent = '';
  const f = $('#settingsForm');
  const c = state.config;
  for (const k of ['ollamaHost', 'systemPrompt', 'maxToolSteps', 'toolTimeoutMs', 'temperature', 'numCtx']) f.elements[k].value = c[k] ?? '';
  f.elements.think.value = c.think == null ? '' : String(c.think);
  f.elements.toolLoading.value = c.toolLoading || 'auto';
  f.elements.ollamaEnabled.checked = c.ollamaEnabled !== false;
  $('#savedMsg').textContent = '';
  loadProviders();
}
$('#settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const num = (v) => (v === '' ? null : Number(v));
  state.config = await api.setConfig({
    ollamaHost: f.ollamaHost.value.trim().replace(/\/+$/, '') || 'http://127.0.0.1:11434',
    ollamaEnabled: f.ollamaEnabled.checked,
    systemPrompt: f.systemPrompt.value,
    maxToolSteps: num(f.maxToolSteps.value) || 20,
    toolTimeoutMs: num(f.toolTimeoutMs.value) || 60000,
    temperature: num(f.temperature.value),
    numCtx: num(f.numCtx.value),
    think: f.think.value === '' ? null : f.think.value === 'true',
    toolLoading: f.toolLoading.value,
  });
  $('#savedMsg').textContent = 'Saved';
  loadModels();
});

// ---- providers ----
let provDraft = [];
async function loadProviders() {
  provDraft = (await api.listProviders()).map((p) => ({ ...p }));
  renderProviders();
  $('#provSavedMsg').textContent = '';
}
function dirty() { $('#provSavedMsg').textContent = 'Unsaved changes'; }
function renderProviders() {
  const box = $('#providerList');
  box.innerHTML = provDraft.length ? '' : '<div class="muted small">No providers added yet.</div>';
  provDraft.forEach((p, i) => {
    const el = document.createElement('div');
    el.className = 'prov' + (p.enabled === false ? ' off' : '');
    el.innerHTML = `<div class="fields">
        <label>Name <input data-f="name" value="${esc(p.name)}"></label>
        <label>Base URL <input data-f="baseUrl" value="${esc(p.baseUrl)}" placeholder="http://localhost:1234/v1"></label>
        <label>API key <input data-f="apiKey" type="password" value="${esc(p.apiKey || '')}" placeholder="${p.hasKey ? 'saved (type to replace)' : 'none'}" autocomplete="off"></label>
      </div>
      <div class="row">
        <label class="row small"><input type="checkbox" data-f="enabled" ${p.enabled !== false ? 'checked' : ''}> Enabled</label>
        ${p.hasKey ? '<button class="btn sm" data-a="clearKey">Remove key</button>' : ''}
        <span class="spacer"></span>
        <button class="btn sm" data-a="test">Test</button>
        <button class="btn sm" data-a="remove">Remove</button>
      </div>
      <div class="result muted"></div>`;
    el.querySelectorAll('[data-f]').forEach((inp) => inp.addEventListener('input', () => {
      const f = inp.dataset.f;
      p[f] = inp.type === 'checkbox' ? inp.checked : inp.value;
      if (f === 'enabled') el.classList.toggle('off', !inp.checked);
      dirty();
    }));
    el.querySelector('[data-a=remove]').onclick = () => { provDraft.splice(i, 1); renderProviders(); dirty(); };
    el.querySelector('[data-a=clearKey]')?.addEventListener('click', () => { p.apiKey = ''; p.hasKey = false; p.clearKey = true; renderProviders(); dirty(); });
    el.querySelector('[data-a=test]').onclick = async () => {
      const out = el.querySelector('.result');
      out.style.color = '';
      out.textContent = 'Connecting…';
      try {
        const models = await api.testProvider({ id: p.id, name: p.name, baseUrl: p.baseUrl, apiKey: p.apiKey });
        out.textContent = `OK, ${models.length} models: ${models.slice(0, 12).join(', ')}${models.length > 12 ? ', …' : ''}`;
      } catch (e) {
        out.style.color = 'var(--err)';
        out.textContent = cleanErr(e);
      }
    };
    box.appendChild(el);
  });
}
$('#providerPreset').addEventListener('change', (e) => {
  const v = e.target.value;
  e.target.value = '';
  if (!v) return;
  const [name, baseUrl] = v.split('|');
  provDraft.push({ id: `p${Date.now().toString(36)}`, name: name === 'Custom' ? '' : name, baseUrl, enabled: true });
  renderProviders();
  dirty();
  $('#providerList').lastElementChild?.querySelector('input')?.focus();
});
$('#saveProvidersBtn').addEventListener('click', async () => {
  try {
    const list = provDraft.map((p) => ({
      id: p.id, name: p.name, baseUrl: p.baseUrl, enabled: p.enabled !== false,
      apiKey: p.apiKey ? p.apiKey : p.clearKey ? '' : undefined,
    }));
    provDraft = (await api.saveProviders(list)).map((p) => ({ ...p }));
    renderProviders();
    $('#provSavedMsg').textContent = 'Saved';
    state.config = await api.getConfig();
    loadModels();
  } catch (e) {
    $('#provSavedMsg').textContent = cleanErr(e);
  }
});
function cleanErr(e) { return String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }

// ================= boot =================
(async function init() {
  state.config = await api.getConfig();
  state.ext = await api.extSnapshot();
  updateExtCount();
  loadRoles();
  await Promise.all([loadModels(), refreshChats()]);
  renderMessages();
  updateSend();
  input.focus();
})();
