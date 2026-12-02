// OpenAI-compatible chat client (LM Studio, llama.cpp server, vLLM, OpenRouter, OpenAI, Ollama's /v1, ...).
// It converts to and from the Ollama message/chunk shape so the agent loop works the same for every provider.

function headers(p) {
  const h = { 'content-type': 'application/json' };
  if (p.apiKey) h.authorization = `Bearer ${p.apiKey}`;
  return h;
}

function url(p, pathname) {
  return p.baseUrl.replace(/\/+$/, '') + pathname;
}

async function request(p, pathname, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(url(p, pathname), { method, signal, headers: headers(p), body: body ? JSON.stringify(body) : undefined });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error(`Can't connect to ${p.baseUrl} (${e.cause?.code || e.message}). Is the server running?`);
  }
  if (!res.ok) {
    let msg = await res.text();
    try { const j = JSON.parse(msg); msg = j.error?.message || j.error || j.message || msg; } catch {}
    const err = new Error(`${p.name} ${res.status}: ${typeof msg === 'string' ? msg.slice(0, 500) : JSON.stringify(msg)}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

async function listModels(p) {
  const res = await request(p, '/models');
  const j = await res.json();
  const list = Array.isArray(j) ? j : j.data || j.models || [];
  return list.map((m) => ({ name: m.id || m.name })).filter((m) => m.name).sort((a, b) => a.name.localeCompare(b.name));
}

// Ollama-shaped messages -> OpenAI messages. Tool calls get ids so results can be matched to them.
function toOpenAIMessages(messages) {
  const out = [];
  let pending = []; // ids of tool calls from the last assistant message, in order
  let n = 0;
  for (const m of messages) {
    if (m.role === 'assistant') {
      const msg = { role: 'assistant', content: m.content || '' };
      if (m.tool_calls?.length) {
        pending = [];
        msg.tool_calls = m.tool_calls.map((c) => {
          const id = c.id || `call_${++n}`;
          pending.push({ id, name: c.function.name });
          const args = c.function.arguments;
          return { id, type: 'function', function: { name: c.function.name, arguments: typeof args === 'string' ? args : JSON.stringify(args || {}) } };
        });
        if (!msg.content) msg.content = null;
      }
      out.push(msg);
    } else if (m.role === 'tool') {
      let i = pending.findIndex((p) => p.id === m.tool_call_id);
      if (i < 0) i = pending.findIndex((p) => p.name === m.tool_name);
      if (i < 0) i = 0;
      const id = m.tool_call_id || pending[i]?.id || `call_${++n}`;
      if (pending[i]) pending.splice(i, 1);
      out.push({ role: 'tool', tool_call_id: id, content: m.content || '' });
    } else if (m.role === 'user' && m.images?.length) {
      out.push({
        role: 'user',
        content: [
          ...(m.content ? [{ type: 'text', text: m.content }] : []),
          ...m.images.map((b64) => ({ type: 'image_url', image_url: { url: `data:${sniffMime(b64)};base64,${b64}` } })),
        ],
      });
    } else {
      out.push({ role: m.role, content: m.content || '' });
    }
  }
  return out;
}

function sniffMime(b64) {
  if (b64.startsWith('/9j/')) return 'image/jpeg';
  if (b64.startsWith('R0lGOD')) return 'image/gif';
  if (b64.startsWith('UklGR')) return 'image/webp';
  return 'image/png';
}

function toOpenAIBody(body, stream) {
  const out = { model: body.model, messages: toOpenAIMessages(body.messages), stream };
  if (body.tools?.length) out.tools = body.tools;
  if (body.options?.temperature != null) out.temperature = body.options.temperature;
  if (stream) out.stream_options = { include_usage: true };
  return out;
}

function parseArgs(s) {
  if (s && typeof s === 'object') return s;
  try { return JSON.parse(s || '{}'); } catch { return { _raw: s }; }
}

// Yields Ollama-shaped chunks: { message: { content, thinking, tool_calls }, done, eval_count, eval_duration }.
async function* chatStream(p, body, signal) {
  let res;
  try {
    res = await request(p, '/chat/completions', { method: 'POST', body: toOpenAIBody(body, true), signal });
  } catch (e) {
    // Some servers reject stream_options; retry once without it.
    if (e.status !== 400 || !/stream_options|include_usage/i.test(e.message)) throw e;
    const b = toOpenAIBody(body, true);
    delete b.stream_options;
    res = await request(p, '/chat/completions', { method: 'POST', body: b, signal });
  }

  const calls = []; // accumulated by index
  let usage = null;
  let firstToken = 0;
  const decoder = new TextDecoder();
  let buf = '';

  const handle = function* (data) {
    if (data === '[DONE]') return;
    const j = JSON.parse(data);
    if (j.error) throw new Error(j.error.message || JSON.stringify(j.error));
    if (j.usage) usage = j.usage;
    const d = j.choices?.[0]?.delta;
    if (!d) return;
    const thinking = d.reasoning_content || d.reasoning || '';
    if (thinking || d.content) {
      firstToken ||= Date.now();
      yield { message: { thinking, content: d.content || '' } };
    }
    for (const tc of d.tool_calls || []) {
      const i = tc.index ?? calls.length;
      calls[i] ||= { id: '', name: '', args: '' };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].name += tc.function.name;
      if (tc.function?.arguments) calls[i].args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
    }
  };

  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line.startsWith('data:')) yield* handle(line.slice(5).trim());
    }
  }
  if (buf.trim().startsWith('data:')) yield* handle(buf.trim().slice(5).trim());

  const tool_calls = calls.filter(Boolean).filter((c) => c.name).map((c) => ({ id: c.id || undefined, function: { name: c.name, arguments: parseArgs(c.args) } }));
  yield {
    done: true,
    message: tool_calls.length ? { tool_calls } : {},
    eval_count: usage?.completion_tokens,
    prompt_eval_count: usage?.prompt_tokens,
    eval_duration: firstToken ? (Date.now() - firstToken) * 1e6 : 0,
  };
}

async function chatOnce(p, body, signal) {
  const res = await request(p, '/chat/completions', { method: 'POST', body: toOpenAIBody(body, false), signal });
  const j = await res.json();
  const m = j.choices?.[0]?.message || {};
  return {
    model: j.model,
    message: {
      role: 'assistant',
      content: m.content || '',
      thinking: m.reasoning_content || m.reasoning || undefined,
      tool_calls: m.tool_calls?.map((c) => ({ id: c.id, function: { name: c.function.name, arguments: parseArgs(c.function.arguments) } })),
    },
    done: true,
  };
}

module.exports = { listModels, chatStream, chatOnce, toOpenAIMessages };
