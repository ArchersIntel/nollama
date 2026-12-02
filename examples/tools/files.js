// File tools. Reading is free; writing asks the user first (confirm: true).
const fs = require('fs');
const path = require('path');
const os = require('os');

// Relative paths start in the chat's working folder (ctx.cwd), or your home folder if none is set.
const resolve = (p, ctx) => path.resolve(ctx?.cwd || os.homedir(), String(p || '.').replace(/^~(?=$|[\\/])/, os.homedir()));

module.exports = [
  {
    name: 'list_directory',
    description: "List files and folders in a directory on this computer. Relative paths start in the chat's working folder.",
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Absolute path, relative to the working folder, or ~ for home. "." = the working folder.' } }, required: ['path'] },
    run({ path: p }, ctx) {
      const dir = resolve(p, ctx);
      return `${dir}:\n` + (fs.readdirSync(dir, { withFileTypes: true })
        .slice(0, 500)
        .map((e) => {
          if (e.isDirectory()) return `${e.name}/`;
          try { return `${e.name}  (${fs.statSync(path.join(dir, e.name)).size} B)`; } catch { return e.name; }
        })
        .join('\n') || '(empty)');
    },
  },
  {
    name: 'read_file',
    description: "Read a text file from this computer. Returns at most 40 000 characters. Relative paths start in the chat's working folder.",
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path, relative to the working folder, or starting with ~' },
        offset: { type: 'integer', description: 'Character offset to start at (for long files)' },
      },
      required: ['path'],
    },
    run({ path: p, offset = 0 }, ctx) {
      const text = fs.readFileSync(resolve(p, ctx), 'utf8');
      const chunk = text.slice(offset, offset + 40000);
      return offset + chunk.length < text.length
        ? `${chunk}\n\n[truncated: ${text.length} chars total, continue with offset ${offset + chunk.length}]`
        : chunk;
    },
  },
  {
    name: 'write_file',
    description: "Create or overwrite a text file on this computer (makes folders as needed). Relative paths go in the chat's working folder: use it for scripts, notes and scratch files.",
    confirm: true,
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'e.g. "scripts/scan.sh" (inside the working folder) or an absolute path' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
    run({ path: p, content }, ctx) {
      const file = resolve(p, ctx);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return `Wrote ${content.length} characters to ${file}`;
    },
  },
];
