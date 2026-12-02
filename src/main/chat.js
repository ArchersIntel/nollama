// The agent loop: stream a reply from Ollama, run any tool calls, feed results back, repeat.
const providers = require('./providers');
const store = require('./store');
const ext = require('./extensions');

const running = new Map(); // chatId -> AbortController

function toApiMessage(m) {
  const out = { role: m.role, content: m.content || '' };
  if (m.role === 'user' && m.skill) {
    const s = ext.skills.get(m.skill);
    if (s) out.content = `<skill name="${s.name}" dir="${s.dir}">\n${s.body.trim()}\n</skill>\n\n${m.content || `Use the ${s.name} skill.`}`;
  }
  if (m.images?.length && m.role !== 'tool') out.images = m.images;
  if (m.tool_calls?.length) out.tool_calls = m.tool_calls.map((c) => ({ ...(c.id ? { id: c.id } : {}), function: { name: c.function.name, arguments: c.function.arguments } }));
  if (m.role === 'tool') {
    out.tool_name = m.tool_name;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
  }
  return out;
}

// Images returned by tools (screenshots etc.) can't ride on the tool message itself (Ollama ignores
// or rejects them there), so after each batch of tool results they are sent as one extra user message.
// Only the newest `keep` tool images are sent; older ones are replaced by a note to save context.
function toApiMessages(list, keep) {
  let budget = keep;
  const imgsLeft = new Map(); // message index -> images to send
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m.role !== 'tool' || !m.images?.length) continue;
    const take = Math.max(0, Math.min(budget, m.images.length));
    imgsLeft.set(i, m.images.slice(m.images.length - take));
    budget -= take;
  }
  const out = [];
  let pending = [];
  const flush = () => {
    if (!pending.length) return;
    const sent = pending.filter((p) => p.images.length);
    if (sent.length) {
      out.push({
        role: 'user',
        content: `[${sent.map((p) => `${p.images.length} image${p.images.length > 1 ? 's' : ''} from ${p.tool}`).join(', ')}. This was sent automatically by the app, not typed by the user.]`,
        images: sent.flatMap((p) => p.images),
      });
    }
    pending = [];
  };
  list.forEach((m, i) => {
    if (m.role !== 'tool') flush();
    const api = toApiMessage(m);
    if (m.role === 'tool' && m.images?.length) {
      const imgs = imgsLeft.get(i) || [];
      if (imgs.length < m.images.length) api.content += `
[${m.images.length - imgs.length} older image(s) from this call removed to save context]`;
      pending.push({ tool: m.tool_name, images: imgs });
    }
    out.push(api);
  });
  flush();
  return out;
}

// Loop guard: has the end of this text turned into the same chunk repeated over and over?
// Returns { start, period } (where the repetition starts and how long one copy is) or null.
// Short repeats (under 10 characters, like "=====" or "| x | x |") are normal in tables and rules, so
// they are ignored; a loop must cover at least 400 characters and 5 copies.
function findLoop(text) {
  const n = text.length;
  if (n < 400) return null;
  const tail = text.slice(-3000);
  const t = tail.length;
  for (let p = 1; p <= 400 && p * 5 <= t; p++) {
    let k = 0; // how many characters, counting back from the end, equal the character p before them
    while (k + p < t && tail[t - 1 - k] === tail[t - 1 - k - p]) k++;
    const span = k + p;
    if (span >= Math.max(400, p * 5)) return p < 10 ? null : { start: n - span, period: p };
  }
  return null;
}

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  try { return JSON.parse(a || '{}'); } catch { return {}; }
}

/**
 * @param {object} p
 * @param {string} p.chatId
 * @param {(ev: object) => void} p.emit  send an event to the renderer
 * @param {(req: object) => Promise<boolean>} p.confirm  ask the user to approve a tool call
 */
async function run({ chatId, emit, confirm }) {
  const chat = store.getChat(chatId);
  if (!chat) throw new Error('Chat not found');
  const cfg = store.getConfig();
  const ac = new AbortController();
  running.get(chatId)?.abort();
  running.set(chatId, ac);
  chat.provider ||= 'ollama';
  ext.currentModel = chat.model;
  ext.currentProvider = chat.provider;
  const isOllama = providers.get(chat.provider).type === 'ollama';
  // `stop()` lets a tool or plugin end the whole run (e.g. a failsafe tripped).
  const ctxExtra = { chatId, model: chat.model, provider: chat.provider, signal: ac.signal, stop: () => ac.abort() };
  // The chat's working folder (if set and still there): tools use it for relative paths and commands.
  if (chat.cwd) {
    try { if (require('fs').statSync(chat.cwd).isDirectory()) ctxExtra.cwd = chat.cwd; } catch {}
    if (!ctxExtra.cwd) emit({ type: 'notice', text: `The chat's folder ${chat.cwd} doesn't exist any more. Pick another with the folder button.` });
  }

  // Tool loading. 'all' sends every tool definition with every message. 'demand' lists toolboxes in the
  // system prompt and the model loads the ones it needs (they stay loaded for the chat). 'auto' (default)
  // = on demand once there are more than a dozen tools, which is when they start crowding small models.
  // A role (per chat) narrows this down: only its toolboxes are offered, all of them up front.
  const role = (cfg.roles || []).find((r) => r.id === (chat.role || cfg.defaultRole || 'general')) || null;
  const restricted = !!(role && Array.isArray(role.toolboxes));
  if (role) ctxExtra.role = role;
  // The role's own system prompt replaces the global one (a prompt set on the chat itself wins over both).
  const basePrompt = chat.systemPrompt ?? (role?.systemPrompt?.trim() ? role.systemPrompt : cfg.systemPrompt);
  const mode = cfg.toolLoading || 'auto';
  const boxTools = ext.enabledTools().filter((t) => ext.toolboxOf(t)).length;
  const lazy = !restricted && (mode === 'demand' || (mode === 'auto' && boxTools > 12));
  chat.toolboxes = Array.isArray(chat.toolboxes) ? chat.toolboxes : [];
  if (lazy) {
    ctxExtra.lazyTools = true;
    ctxExtra.openBoxes = chat.toolboxes;
    ctxExtra.openToolboxes = (names) => {
      const { found, unknown, boxes } = ext.findToolboxes(names);
      const opened = found.filter((b) => !chat.toolboxes.includes(b));
      chat.toolboxes.push(...opened);
      if (opened.length) emit({ type: 'toolboxes', toolboxes: chat.toolboxes.slice() });
      return { opened, already: found.filter((b) => !opened.includes(b)), unknown, tools: opened.flatMap((b) => boxes.get(b).tools.map((t) => t.name)) };
    };
  }

  const sync = () => emit({ type: 'sync', chat });

  try {
    let caps = [];
    try { caps = (await providers.showModel(chat.provider, chat.model)).capabilities; } catch {}
    let useTools = caps.length === 0 || caps.includes('tools');
    if (!useTools && ext.enabledTools().length) emit({ type: 'notice', text: `${chat.model} does not support tool calling, so tools are off for this chat. Skills still work through /skill-name.` });

    let nudge = false;
    let nudged = 0;
    for (let step = 0; step < (cfg.maxToolSteps || 20); step++) {
      const system = await ext.buildSystemPrompt(basePrompt, ctxExtra);
      let messages = [{ role: 'system', content: system }, ...toApiMessages(chat.messages, cfg.keepToolImages ?? 3)];
      // Small models sometimes return an empty reply in the middle of a tool task; ask them once to carry on.
      if (nudge) messages.push({ role: 'user', content: '[Automatic note from the app: your last reply was empty. Continue the task with your tools, or if it is finished, tell the user the result.]' });
      nudge = false;
      messages = await ext.runHook('beforeChat', messages, ctxExtra);

      const body = { model: chat.model, messages, options: {} };
      if (useTools) {
        const tools = ext.toolDefs(lazy ? new Set(chat.toolboxes) : null, restricted ? role : null);
        if (tools.length) body.tools = tools;
      }
      if (cfg.temperature != null) body.options.temperature = Number(cfg.temperature);
      if (cfg.numCtx && isOllama) body.options.num_ctx = Number(cfg.numCtx);
      if (cfg.think != null && isOllama && caps.includes('thinking')) body.think = cfg.think;

      const msg = { role: 'assistant', content: '', thinking: '', tool_calls: [] };
      chat.messages.push(msg);
      emit({ type: 'assistant_start' });
      // Its own abort signal, so the loop guard can stop this one request without stopping the whole run.
      const req = new AbortController();
      const onStop = () => req.abort();
      ac.signal.addEventListener('abort', onStop, { once: true });
      let looped = null;
      const checked = { content: 0, thinking: 0 };
      try {
        for await (const chunk of providers.chatStream(chat.provider, body, req.signal)) {
          const m = chunk.message || {};
          if (m.thinking) { msg.thinking += m.thinking; emit({ type: 'delta', thinking: m.thinking }); }
          if (m.content) { msg.content += m.content; emit({ type: 'delta', content: m.content }); }
          if (m.tool_calls?.length) msg.tool_calls.push(...m.tool_calls);
          if (chunk.done) msg.stats = { evalCount: chunk.eval_count, evalMs: Math.round((chunk.eval_duration || 0) / 1e6), promptCount: chunk.prompt_eval_count };
          // Loop guard: every ~200 new characters, check whether the text has started repeating itself.
          for (const field of ['content', 'thinking']) {
            if (msg[field].length - checked[field] < 200) continue;
            checked[field] = msg[field].length;
            const loop = findLoop(msg[field]);
            if (loop) { looped = { field, ...loop }; break; }
          }
          if (looped) { req.abort(); break; }
        }
      } catch (e) {
        if (!looped || ac.signal.aborted) {
          ac.signal.removeEventListener('abort', onStop);
          if (useTools && body.tools && /does not support tools|tools? (are|is) not supported|not support(ed)? .*tool|tool_choice|function calling/i.test(e.message)) {
            chat.messages.pop();
            useTools = false;
            emit({ type: 'notice', text: `${chat.model} does not support tool calling; continuing without tools.` });
            step--;
            continue;
          }
          throw e;
        }
      }
      ac.signal.removeEventListener('abort', onStop);
      if (looped) {
        // Keep the text up to and including one copy of the repeated part, and end the reply here.
        msg[looped.field] = msg[looped.field].slice(0, looped.start + looped.period).trimEnd() + (looped.field === 'content' ? '\n\n*[Stopped: the model started repeating itself.]*' : '');
        msg.tool_calls = [];
        emit({ type: 'notice', text: `Stopped the reply: ${chat.model} got stuck repeating the same text${looped.field === 'thinking' ? ' while thinking' : ''}. Retry, or start a new chat if it keeps happening.` });
        ext.log('nollama', 'warn', `Loop guard stopped a reply (repeating every ${looped.period} characters)`);
      }
      // Some models (e.g. gemma 4 builds) leak their channel markers, like "<|channel>thought" or "<channel|>",
      // into the reply or the thinking text.
      const unmark = (s) => s.replace(/<\|?channel\|?>(thought|final|analysis)?/g, '').replace(/\n{3,}/g, '\n\n');
      msg.content = unmark(msg.content);
      msg.thinking = unmark(msg.thinking).trim();
      if (!msg.thinking) delete msg.thinking;
      if (!msg.tool_calls.length) delete msg.tool_calls;
      if (!msg.content.trim() && !msg.tool_calls && chat.messages[chat.messages.length - 2]?.role === 'tool' && nudged < 2) {
        chat.messages.pop();
        nudge = true;
        nudged++;
        ext.log('nollama', 'info', 'Empty reply after tool results; nudging the model to continue');
        continue;
      }
      await ext.runHook('afterResponse', msg, ctxExtra);
      store.saveChat(chat);
      sync();

      if (!msg.tool_calls) break;

      for (const call of msg.tool_calls) {
        call.id ||= `call_${Math.random().toString(36).slice(2, 10)}`;
        const name = call.function?.name;
        const args = parseArgs(call.function?.arguments);
        call.function.arguments = args;
        const toolMsg = { role: 'tool', tool_name: name, tool_call_id: call.id, args, content: '', status: 'running' };
        chat.messages.push(toolMsg);
        sync();
        const started = Date.now();
        try {
          const tool = ext.tools.get(name);
          if (!tool || !ext.enabledTools().includes(tool)) {
            throw new Error(lazy
              ? `Unknown tool "${name}". Toolboxes: ${[...ext.toolboxes().values()].map((b) => `${b.name} [${b.tools.map((t) => t.name).join(', ')}]`).join('; ')}. Load one with load_tools first.`
              : `Unknown tool "${name}". Available tools: ${ext.enabledTools().map((t) => t.name).join(', ')}`);
          }
          // The model called a real tool whose toolbox isn't loaded yet (it saw the name in the list): load it and go on.
          if (lazy && ext.toolboxOf(tool) && !chat.toolboxes.includes(ext.toolboxOf(tool))) ctxExtra.openToolboxes([ext.toolboxOf(tool)]);
          // Outside the chat's role: refuse (the model may know the name from earlier in the chat).
          if (restricted && !ext.roleAllows(role, tool)) {
            throw new Error(`"${name}" isn't available in the ${role.name} role. The user can switch the chat's role (next to the model picker) if this task needs other tools.`);
          }
          // Hooks first: a plugin can change the arguments, or refuse the call by returning { block: "reason" }
          // (e.g. a scope guard). Then the user approves the final arguments.
          const pre = await ext.runHook('beforeToolCall', { name, args }, ctxExtra);
          if (pre?.block) {
            emit({ type: 'notice', text: `Blocked ${name}: ${pre.block}` });
            throw new Error(`Blocked: ${pre.block}`);
          }
          const callArgs = pre?.args ?? args;
          if (tool.confirm) {
            toolMsg.status = 'awaiting';
            sync();
            const ok = await confirm({ chatId, name, args: callArgs, source: tool.source });
            if (!ok) throw new Error('The user declined this tool call.');
            toolMsg.status = 'running';
            sync();
          }
          const rich = await ext.runToolRich(name, callArgs, ctxExtra);
          const result = await ext.runHook('afterToolCall', rich.text, { ...ctxExtra, toolName: name, toolArgs: callArgs });
          toolMsg.content = String(result);
          if (rich.images.length) toolMsg.images = rich.images;
          toolMsg.status = 'ok';
        } catch (e) {
          if (ac.signal.aborted) throw e;
          toolMsg.content = `Error: ${e.message}`;
          toolMsg.status = 'error';
          ext.log(`tool:${name}`, 'error', e);
        }
        toolMsg.ms = Date.now() - started;
        store.saveChat(chat);
        sync();
      }
      if (step === (cfg.maxToolSteps || 20) - 1) emit({ type: 'notice', text: `Stopped after ${cfg.maxToolSteps} tool steps (Settings → Max tool steps).` });
    }
  } catch (e) {
    if (ac.signal.aborted) {
      emit({ type: 'notice', text: 'Stopped.' });
    } else {
      emit({ type: 'error', text: e.message });
    }
    // Drop an empty trailing assistant message and mark unfinished tools.
    const last = chat.messages[chat.messages.length - 1];
    if (last?.role === 'assistant' && !last.content && !last.tool_calls?.length && !last.thinking) chat.messages.pop();
    for (const m of chat.messages) if (m.role === 'tool' && (m.status === 'running' || m.status === 'awaiting')) { m.status = 'error'; m.content = m.content || 'Error: interrupted'; }
  } finally {
    if (running.get(chatId) === ac) running.delete(chatId);
    await ext.runHook('afterRun', chat, ctxExtra).catch(() => {});
    if (chat.title === 'New chat') {
      const first = chat.messages.find((m) => m.role === 'user');
      if (first) chat.title = (first.content || first.skill || 'Chat').replace(/\s+/g, ' ').slice(0, 60);
    }
    store.saveChat(chat);
    emit({ type: 'done', chat });
  }
}

function stop(chatId) { running.get(chatId)?.abort(); }
function stopAll() { for (const ac of running.values()) ac.abort(); return running.size; }
function isRunning(chatId) { return running.has(chatId); }

module.exports = { run, stop, stopAll, isRunning };
