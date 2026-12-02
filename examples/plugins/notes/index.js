// Example Nollama plugin. See README.md in the app folder for the full API.
const fs = require('fs');
const path = require('path');

let file; // set in activate()

const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
const save = (notes) => fs.writeFileSync(file, JSON.stringify(notes, null, 2));

module.exports = {
  activate(ctx) {
    // ctx.dataDir is a private folder for this plugin: ~/.nollama/data/notes
    file = path.join(ctx.dataDir, 'notes.json');
    ctx.log(`loaded ${load().length} notes from ${file}`);
  },

  // Recomputed for every model call, so the model always knows what is stored.
  systemPrompt() {
    const notes = load();
    if (!notes.length) return 'You can save notes for the user with `save_note`.';
    return `You keep a notebook for the user (${notes.length} notes). Recent titles: ${notes.slice(-5).map((n) => n.title).join('; ')}. Use search_notes to look things up.`;
  },

  tools: [
    {
      name: 'save_note',
      description: "Save a note to the user's notebook so it can be found in later chats.",
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          body: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'body'],
      },
      run({ title, body, tags = [] }) {
        const notes = load();
        notes.push({ id: notes.length + 1, title, body, tags, at: new Date().toISOString() });
        save(notes);
        return `Saved note #${notes.length}: ${title}`;
      },
    },
    {
      name: 'search_notes',
      description: "Search the user's notebook by words in the title, body or tags. An empty query lists all notes.",
      parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
      run({ query }) {
        const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
        const hits = load().filter((n) => {
          const hay = `${n.title} ${n.body} ${(n.tags || []).join(' ')}`.toLowerCase();
          return words.every((w) => hay.includes(w));
        });
        if (!hits.length) return 'No matching notes.';
        return hits.map((n) => `#${n.id} ${n.title} [${(n.tags || []).join(', ')}] (${n.at.slice(0, 10)})\n${n.body}`).join('\n\n');
      },
    },
  ],

  hooks: {
    // Every hook is optional. This one logs tool usage to the Logs tab.
    afterToolCall(result, ctx) {
      ctx.log(`${ctx.toolName} -> ${String(result).slice(0, 80)}`);
      return result;
    },
  },
};
