// Minimal Ollama HTTP client with NDJSON streaming.
const showCache = new Map();

async function request(host, pathname, { method = 'GET', body, signal } = {}) {
  const res = await fetch(new URL(pathname, host), {
    method,
    signal,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = await res.text();
    try { msg = JSON.parse(msg).error || msg; } catch {}
    const err = new Error(`Ollama ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return res;
}

async function listModels(host) {
  const res = await request(host, '/api/tags');
  const { models = [] } = await res.json();
  return models.map((m) => ({ name: m.name, size: m.size, family: m.details?.family, params: m.details?.parameter_size }));
}

async function showModel(host, name) {
  const key = host + '|' + name;
  if (showCache.has(key)) return showCache.get(key);
  const res = await request(host, '/api/show', { method: 'POST', body: { model: name } });
  const info = await res.json();
  const out = { capabilities: info.capabilities || [], contextLength: findContextLength(info.model_info) };
  showCache.set(key, out);
  return out;
}

function findContextLength(modelInfo = {}) {
  for (const [k, v] of Object.entries(modelInfo)) if (k.endsWith('.context_length')) return v;
  return null;
}

async function* chatStream(host, body, signal) {
  const res = await request(host, '/api/chat', { method: 'POST', body: { ...body, stream: true }, signal });
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const j = JSON.parse(line);
      if (j.error) throw new Error(j.error);
      yield j;
    }
  }
  if (buf.trim()) yield JSON.parse(buf);
}

// Non-streaming helper exposed to plugins (ctx.ollama.chat).
async function chatOnce(host, body, signal) {
  const res = await request(host, '/api/chat', { method: 'POST', body: { ...body, stream: false }, signal });
  return res.json();
}

module.exports = { listModels, showModel, chatStream, chatOnce };
