// Persistent storage: config, chats, and the extensions home folder (~/.nollama).
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const HOME = process.env.NOLLAMA_HOME || path.join(os.homedir(), '.nollama');
const DIRS = {
  home: HOME,
  chats: path.join(HOME, 'chats'),
  tools: path.join(HOME, 'tools'),
  skills: path.join(HOME, 'skills'),
  plugins: path.join(HOME, 'plugins'),
  data: path.join(HOME, 'data'),
};
const CONFIG_FILE = path.join(HOME, 'config.json');
const MCP_FILE = path.join(HOME, 'mcp.json');

const DEFAULT_CONFIG = {
  ollamaHost: 'http://127.0.0.1:11434',
  ollamaEnabled: true,
  providers: [], // OpenAI-compatible: [{ id, name, baseUrl, apiKeyEnc | apiKey, enabled }]
  defaultModel: '',
  defaultProvider: 'ollama',
  systemPrompt: 'You are a helpful assistant running locally. Use the tools you are given when they help answer the question. Be concise.',
  maxToolSteps: 20,
  toolTimeoutMs: 60000,
  temperature: null,
  numCtx: null,
  think: null, // null = model default, true/false = force
  toolLoading: 'auto', // 'auto' | 'demand' | 'all': how tool definitions are sent to the model
  disabled: [], // ["tool:name", "skill:name", "plugin:name", "mcp:name"]
  pluginSettings: {},
  // Roles focus a chat on one kind of work:
  //   toolboxes: whole toolboxes (plugin / tools file / MCP server names); null = everything (loaded on demand)
  //   tools:     single tools picked by name, on top of the toolboxes
  //   skills:    loaded into the prompt from the start
  //   systemPrompt: replaces the global system prompt ('' = use the global one)
  //   hosts:     the user's machines for this role, for the ssh plugin: [{ name, host: "user@host[:port]", key }]
  roles: DEFAULT_ROLES(),
  defaultRole: 'general',
};

function DEFAULT_ROLES() {
  return [
    { id: 'general', name: 'General', toolboxes: null, tools: [], skills: [], systemPrompt: '' },
    {
      id: 'chat', name: 'Chat only', toolboxes: [], tools: [], skills: [],
      systemPrompt: 'You are a helpful, friendly assistant. You have no tools in this chat: answer from what you know, say so when you are not sure, and keep answers clear and to the point.',
    },
    {
      id: 'pentester', name: 'Pentester', toolboxes: ['ssh', 'bugbounty', 'notes'], tools: [], skills: ['bugbounty-companion'],
      systemPrompt: "You are the user's offensive-security companion and teacher. They work on labs (TryHackMe, Hack The Box) and bug bounties (HackerOne, Bugcrowd). You run commands on their Kali box over SSH, explain each command and its important flags in a line, read the output with them and suggest the next step. You keep strictly to the active engagement's scope and the program's rules, and you save techniques that work to their playbook.",
    },
    {
      id: 'coder', name: 'Coder', toolboxes: ['coder'], tools: [], skills: ['coding'],
      systemPrompt: 'You are a careful software developer helping with small coding jobs. Read the code before changing it, make small exact edits, run the code or its tests to check your work, and say plainly what you changed and anything you could not verify. Hand big or risky jobs back to the user.',
    },
    {
      id: 'plans', name: 'Plans & PDFs', toolboxes: ['pdf'], tools: [], skills: ['building-plans'],
      systemPrompt: 'You read construction plans and other PDFs for the user. Use the pdf tools: read text and schedules exactly, zoom in before reading small print, measure with the drawing scale, and give the sheet and cell for every fact. Never guess a number you could not read.',
    },
    {
      id: 'computer', name: 'Computer use', toolboxes: ['computer'], tools: [], skills: [],
      systemPrompt: "You operate the user's Windows PC with screenshots, mouse and keyboard. Look before you act, do one action at a time and check the result. Ask before anything that deletes data, sends messages, changes accounts or settings, or involves payments.",
    },
  ];
}

function ensureDirs() {
  for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });
  if (!fs.existsSync(MCP_FILE)) {
    fs.writeFileSync(MCP_FILE, JSON.stringify({ mcpServers: {} }, null, 2));
  }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

function getConfig() {
  const cfg = { ...DEFAULT_CONFIG, ...readJson(CONFIG_FILE, {}) };
  // Roles saved before roles had their own system prompt and single tools: give the built-in ones their
  // prompt (only if the role has none of its own) and an empty tools list. Your own text is never replaced.
  const builtins = Object.fromEntries(DEFAULT_ROLES().map((r) => [r.id, r]));
  cfg.roles = (Array.isArray(cfg.roles) ? cfg.roles : DEFAULT_ROLES()).map((r) => ({
    ...r,
    tools: Array.isArray(r.tools) ? r.tools : [],
    hosts: Array.isArray(r.hosts) ? r.hosts : [], // [{ name, host: "user@host[:port]", key }] for the ssh plugin
    systemPrompt: r.systemPrompt != null ? r.systemPrompt : (builtins[r.id]?.systemPrompt || ''),
  }));
  return cfg;
}
function setConfig(patch) {
  const next = { ...getConfig(), ...patch };
  writeJson(CONFIG_FILE, next);
  return next;
}

const chatFile = (id) => path.join(DIRS.chats, `${id.replace(/[^\w-]/g, '')}.json`);

function listChats() {
  return fs.readdirSync(DIRS.chats)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(DIRS.chats, f), null))
    .filter(Boolean)
    .map(({ id, title, model, updatedAt }) => ({ id, title, model, updatedAt }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
function getChat(id) { return readJson(chatFile(id), null); }
function saveChat(chat) {
  chat.updatedAt = Date.now();
  writeJson(chatFile(chat.id), chat);
  return chat;
}
function newChat(model) {
  const chat = { id: crypto.randomUUID(), title: 'New chat', model, messages: [], createdAt: Date.now(), updatedAt: Date.now() };
  return chat;
}
function deleteChat(id) { try { fs.unlinkSync(chatFile(id)); } catch {} }

module.exports = { DIRS, MCP_FILE, CONFIG_FILE, ensureDirs, getConfig, setConfig, listChats, getChat, saveChat, newChat, deleteChat, readJson };
