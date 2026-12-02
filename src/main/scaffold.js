// "New tool / skill / plugin" templates.
const fs = require('fs');
const path = require('path');
const { DIRS } = require('./store');

function slug(name) {
  const s = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) throw new Error('Give it a name (letters, digits, _ or -)');
  return s;
}

function writeNew(file, text) {
  if (fs.existsSync(file)) throw new Error(`${file} already exists`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const TOOL = (name) => `// A Nollama tool. Saved changes reload automatically.
// The model sees \`name\`, \`description\` and \`parameters\` (JSON Schema).
module.exports = {
  name: '${name}',
  description: 'Describe what this tool does and when the model should call it.',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Input text' },
    },
    required: ['text'],
  },
  // Set to true to ask the user before every call (for anything with side effects).
  confirm: false,
  // Return a string or any JSON-serializable value. Throw to report an error to the model.
  async run({ text }, ctx) {
    ctx.log('called with', text);
    return text.split('').reverse().join('');
  },
};
`;

const SKILL = (name) => `---
name: ${name}
description: One line telling the model when to use this skill.
# always: true   # uncomment to put this skill in every system prompt instead of loading on demand
---

# ${name}

Write the instructions the model should follow for this task.

1. Step one
2. Step two

Users can also invoke it directly by typing \`/${name}\` in the chat box.
`;

const PLUGIN_JSON = (name) => JSON.stringify({
  name,
  version: '0.1.0',
  description: 'What this plugin adds.',
  main: 'index.js',
  mcpServers: {},
}, null, 2) + '\n';

const PLUGIN_JS = (name) => `// Nollama plugin. Export an object (or a function (ctx) => object).
// ctx: { name, dataDir, settings, log, warn, error, ollama.chat(body), callTool(name, args), homeDir }

module.exports = {
  // Called when the plugin loads (on start and on every hot reload).
  async activate(ctx) {
    ctx.log('${name} activated');
  },

  async deactivate() {},

  // Added to the system prompt. A string or (ctx) => string.
  systemPrompt: '',

  tools: [
    {
      name: '${name}_hello',
      description: 'Say hello from the ${name} plugin.',
      parameters: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
      async run({ who }, ctx) {
        return \`Hello, \${who}! (from \${ctx.name})\`;
      },
    },
  ],

  hooks: {
    // beforeChat(messages, ctx) -> messages: change what is sent to the model.
    // afterResponse(message, ctx): see each assistant message.
    // beforeToolCall({ name, args }, ctx) -> { name, args }
    // afterToolCall(result, ctx) -> result
  },
};
`;

function create(kind, rawName) {
  const name = slug(rawName);
  if (kind === 'tool') return writeNew(path.join(DIRS.tools, `${name}.js`), TOOL(name));
  if (kind === 'skill') return writeNew(path.join(DIRS.skills, name, 'SKILL.md'), SKILL(name));
  if (kind === 'plugin') {
    const dir = path.join(DIRS.plugins, name);
    if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
    writeNew(path.join(dir, 'plugin.json'), PLUGIN_JSON(name));
    writeNew(path.join(dir, 'skills', `${name}-guide`, 'SKILL.md'), SKILL(`${name}-guide`));
    return writeNew(path.join(dir, 'index.js'), PLUGIN_JS(name));
  }
  throw new Error(`Unknown kind ${kind}`);
}

module.exports = { create };
