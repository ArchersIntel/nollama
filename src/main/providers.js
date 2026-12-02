// Model providers. "ollama" is built in (Settings → Ollama host); OpenAI-compatible endpoints are added in Settings.
// Every provider exposes the same Ollama-shaped interface, so the chat loop does not care which one it talks to.
const store = require('./store');
const ollama = require('./ollama');
const openai = require('./openai');

// main.js replaces this with a safeStorage-based decoder so API keys are stored encrypted.
let decodeKey = (p) => p.apiKey || '';
function setKeyDecoder(fn) { decodeKey = fn; }

function all() {
  const cfg = store.getConfig();
  const list = [{ id: 'ollama', name: 'Ollama', type: 'ollama', baseUrl: cfg.ollamaHost, enabled: cfg.ollamaEnabled !== false }];
  for (const p of cfg.providers || []) list.push({ ...p, type: 'openai' });
  return list;
}

function get(id) {
  const p = all().find((x) => x.id === (id || 'ollama'));
  if (!p) throw new Error(`Unknown provider "${id}". It may have been removed in Settings.`);
  return p.type === 'openai' ? { ...p, apiKey: decodeKey(p) } : p;
}

async function listModels(id) {
  const p = get(id);
  if (p.type === 'ollama') return ollama.listModels(p.baseUrl);
  return openai.listModels(p);
}

// Models from every enabled provider. Failures are reported per provider instead of failing everything.
async function listAllModels() {
  const results = await Promise.all(all().filter((p) => p.enabled !== false).map(async (p) => {
    try {
      const models = await withTimeout(listModels(p.id), 8000);
      return { provider: p.id, providerName: p.name, models };
    } catch (e) {
      return { provider: p.id, providerName: p.name, models: [], error: e.message };
    }
  }));
  return results;
}

async function showModel(id, model) {
  const p = get(id);
  if (p.type === 'ollama') return ollama.showModel(p.baseUrl, model);
  // OpenAI-compatible servers don't report capabilities. Empty = "assume tools work, fall back if not".
  return { capabilities: [], contextLength: null };
}

function chatStream(id, body, signal) {
  const p = get(id);
  return p.type === 'ollama' ? ollama.chatStream(p.baseUrl, body, signal) : openai.chatStream(p, body, signal);
}

function chatOnce(id, body, signal) {
  const p = get(id);
  return p.type === 'ollama' ? ollama.chatOnce(p.baseUrl, body, signal) : openai.chatOnce(p, body, signal);
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out')), ms); })]).finally(() => clearTimeout(t));
}

module.exports = { all, get, listModels, listAllModels, showModel, chatStream, chatOnce, setKeyDecoder };
