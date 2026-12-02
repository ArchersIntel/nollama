// Coding tools for small projects, shaped around how small models go wrong:
// - one project folder per chat, and writes only inside it
// - a file must be read before it is edited (no blind overwrites), and edits are exact text replacements
//   that forgive copied line numbers, Windows line endings and indentation slips
// - every edit is backed up (code_undo) and syntax-checked where a checker is installed
// - command output is trimmed so it doesn't flood a small context window
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');

const DEFAULTS = {
  defaultWorkspace: '',   // project folder used when a chat hasn't picked one
  maxReadLines: 300,      // lines per code_read call
  maxOutputChars: 12000,  // cap for command and search output
  runTimeoutSec: 120,     // default code_run timeout
};
const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.venv', 'venv', 'env', '__pycache__',
  '.pytest_cache', '.mypy_cache', 'bin', 'obj', 'target', '.idea', '.vs', '.vscode', 'coverage', '.cache', '.gradle', 'Library']);

let dataDir = null;
const workspaces = new Map(); // chatId -> folder
const reads = new Map();      // chatId -> Map(file -> mtimeMs when last read or written by us)
const changed = new Map();    // chatId -> Set(files changed with these tools)

const settings = (ctx) => ({ ...DEFAULTS, ...(ctx.settings || {}) });
const chatKey = (ctx) => ctx.chatId || '_';

function saveWorkspaces() {
  if (!dataDir) return;
  try { fs.writeFileSync(path.join(dataDir, 'workspaces.json'), JSON.stringify(Object.fromEntries(workspaces), null, 2)); } catch {}
}

function workspace(ctx, required = true) {
  // A folder set with code_workspace, else the chat's working folder, else the default from settings.
  const w = workspaces.get(chatKey(ctx)) || ctx.cwd || settings(ctx).defaultWorkspace;
  if (!w && required) throw new Error('No project folder is set for this chat. Ask the user which folder the project is in, then call code_workspace with that path.');
  return w ? path.resolve(w) : null;
}

const inside = (root, p) => { const r = path.relative(root, p); return !r.startsWith('..') && !path.isAbsolute(r); };
const rel = (ctx, p) => { const w = workspace(ctx, false); return w && inside(w, p) ? path.relative(w, p).split(path.sep).join('/') || '.' : p; };

function resolvePath(ctx, p, { write = false } = {}) {
  const s = String(p ?? '').trim().replace(/^["']|["']$/g, '');
  if (!s) throw new Error('path is required');
  const expanded = s.replace(/^~(?=$|[\\/])/, os.homedir());
  // Relative paths need a project folder; absolute ones can be read without one.
  const root = workspace(ctx, write || !path.isAbsolute(expanded));
  const abs = path.resolve(root || '.', expanded);
  if (write && !inside(root, abs)) throw new Error(`${abs} is outside the project folder (${root}). Only files inside it can be changed.`);
  return abs;
}

function readText(file) {
  const buf = fs.readFileSync(file);
  if (buf.subarray(0, 8000).includes(0)) throw new Error(`${file} looks like a binary file, not text.`);
  return buf.toString('utf8');
}

function markRead(ctx, file) {
  const k = chatKey(ctx);
  if (!reads.has(k)) reads.set(k, new Map());
  try { reads.get(k).set(file, fs.statSync(file).mtimeMs); } catch {}
}
function markChanged(ctx, file) {
  const k = chatKey(ctx);
  if (!changed.has(k)) changed.set(k, new Set());
  changed.get(k).add(file);
  markRead(ctx, file);
}
// Editing a file the model hasn't seen (or that changed since) is how small models wreck code.
function requireRead(ctx, file) {
  const seen = reads.get(chatKey(ctx))?.get(file);
  if (seen == null) throw new Error(`Read ${rel(ctx, file)} with code_read before changing it.`);
  if (fs.statSync(file).mtimeMs !== seen) throw new Error(`${rel(ctx, file)} changed since you last read it. Read it again with code_read, then retry.`);
}

function numbered(lines, start) {
  const w = String(start + lines.length - 1).length;
  return lines.map((l, i) => `${String(start + i).padStart(w)} | ${l.length > 400 ? l.slice(0, 400) + ' …[line cut]' : l}`).join('\n');
}

// Models often paste text copied from code_read output, line numbers included. Remove them.
function stripNumbers(text) {
  const lines = text.split('\n');
  return lines.length && lines.every((l) => /^\s*\d+ \| ?/.test(l) || l === '') ? lines.map((l) => l.replace(/^\s*\d+ \| ?/, '')).join('\n') : text;
}

function walk(root, onFile, limit = 20000) {
  let n = 0;
  const stack = [root];
  while (stack.length && n < limit) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.github' && e.isDirectory()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!IGNORE.has(e.name)) stack.push(full); } else if (e.isFile()) { n++; if (onFile(full) === false) return; }
    }
  }
}

function globToRegex(glob) {
  let re = '';
  const g = glob.replace(/\\/g, '/');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { re += '.*'; i++; if (g[i + 1] === '/') i++; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { const end = g.indexOf('}', i); re += `(${g.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|')})`; i = end; }
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  // A pattern without a folder part matches the file name anywhere ("*.js").
  return new RegExp(g.includes('/') ? `^${re}$` : `(^|/)${re}$`, 'i');
}

function cap(text, max) {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n…[${text.length - max} characters cut from the middle]…\n\n${text.slice(-half)}`;
}

function run(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err?.code, out: String(stdout || ''), err: String(stderr || '') }));
  });
}

// Quick syntax check after a change, with whatever checker is installed. Returns a message or ''.
async function syntaxCheck(file) {
  const ext = path.extname(file).toLowerCase();
  try {
    if (ext === '.json') { JSON.parse(fs.readFileSync(file, 'utf8')); return 'Syntax check (JSON): OK.'; }
    if (['.js', '.cjs', '.mjs'].includes(ext)) {
      const r = await run('node', ['--check', file]);
      if (r.code === 'ENOENT') return '';
      return r.ok ? 'Syntax check (node --check): OK.' : `Syntax check FAILED (node --check):\n${cap((r.err || r.out).trim(), 2000)}\nFix this before doing anything else.`;
    }
    if (ext === '.py') {
      const r = await run('python', ['-m', 'py_compile', file]);
      if (r.code === 'ENOENT' || /was not found|Microsoft Store/i.test(r.err)) return '';
      return r.ok ? 'Syntax check (py_compile): OK.' : `Syntax check FAILED (python):\n${cap((r.err || r.out).trim(), 2000)}\nFix this before doing anything else.`;
    }
    if (ext === '.ps1') {
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$e=$null;[void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}',[ref]$null,[ref]$e);$e|%{"line $($_.Extent.StartLineNumber): $($_.Message)"}`]);
      return r.out.trim() ? `Syntax check FAILED (PowerShell):\n${cap(r.out.trim(), 2000)}\nFix this before doing anything else.` : 'Syntax check (PowerShell): OK.';
    }
  } catch (e) {
    return `Syntax check FAILED: ${e.message}\nFix this before doing anything else.`;
  }
  return '';
}

function backup(ctx, file, text) {
  const dir = path.join(dataDir || os.tmpdir(), 'backups', chatKey(ctx).replace(/[^\w-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const list = path.join(dir, 'index.json');
  let index = [];
  try { index = JSON.parse(fs.readFileSync(list, 'utf8')); } catch {}
  const name = `${Date.now()}-${path.basename(file)}`;
  if (text != null) fs.writeFileSync(path.join(dir, name), text);
  index.push({ file, backup: text == null ? null : name }); // null = the file didn't exist before
  fs.writeFileSync(list, JSON.stringify(index.slice(-200)));
}

function writeFile(ctx, file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  markChanged(ctx, file);
}

// Lines around a range, numbered, so the model sees the result of its change.
function around(text, from, to, pad = 3) {
  const lines = text.split(/\r?\n/);
  const a = Math.max(1, from - pad), b = Math.min(lines.length, to + pad);
  return numbered(lines.slice(a - 1, b), a);
}

// Find old text in the file: exactly, then ignoring trailing spaces, then ignoring indentation.
function locate(text, old) {
  const exact = [];
  for (let i = text.indexOf(old); i !== -1; i = text.indexOf(old, i + 1)) exact.push(i);
  if (exact.length) return { kind: 'exact', hits: exact };
  const fileLines = text.split('\n');
  const oldLines = old.split('\n');
  while (oldLines.length > 1 && oldLines[oldLines.length - 1].trim() === '') oldLines.pop();
  for (const norm of [(s) => s.replace(/\s+$/, ''), (s) => s.trim().replace(/\s+/g, ' ')]) {
    const want = oldLines.map(norm);
    const hits = [];
    for (let i = 0; i + want.length <= fileLines.length; i++) {
      let ok = true;
      for (let j = 0; j < want.length && ok; j++) ok = norm(fileLines[i + j]) === want[j];
      if (ok) hits.push(i);
    }
    if (hits.length) return { kind: 'lines', hits, count: want.length, oldLines };
  }
  return null;
}

// When nothing matches, show where the closest text is so the model can copy it exactly.
function closest(text, old) {
  const fileLines = text.split('\n');
  const first = old.split('\n').map((s) => s.trim()).find((s) => s.length > 3);
  if (!first) return '';
  let best = -1, bestScore = 0;
  const words = new Set(first.split(/\W+/).filter(Boolean));
  fileLines.forEach((l, i) => {
    const w = l.split(/\W+/).filter(Boolean);
    const score = w.filter((x) => words.has(x)).length / Math.max(words.size, 1);
    if (score > bestScore) { bestScore = score; best = i; }
  });
  return best >= 0 && bestScore >= 0.5 ? `\nThe closest text in the file is around line ${best + 1}:\n${numbered(fileLines.slice(Math.max(0, best - 2), best + 6), Math.max(1, best - 1))}` : '';
}

function treeOf(root, depth = 2, max = 120) {
  const out = [];
  const visit = (dir, d, prefix) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries = entries.filter((e) => !(e.isDirectory() && (IGNORE.has(e.name) || e.name.startsWith('.'))))
      .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= max) { out.push(`${prefix}…`); return; }
      out.push(`${prefix}${e.name}${e.isDirectory() ? '/' : ''}`);
      if (e.isDirectory() && d < depth) visit(path.join(dir, e.name), d + 1, prefix + '  ');
    }
  };
  visit(root, 1, '');
  return out.join('\n');
}

async function projectInfo(root) {
  const info = [];
  const has = (f) => fs.existsSync(path.join(root, f));
  if (has('package.json')) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      info.push(`Node project "${p.name || ''}"${p.type === 'module' ? ' (ES modules)' : ''}. Scripts: ${Object.entries(p.scripts || {}).map(([k, v]) => `${k} = ${v}`).join('; ') || 'none'}.`);
    } catch { info.push('package.json (could not parse)'); }
  }
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) info.push('Python project.');
  if (fs.readdirSync(root).some((f) => /\.(sln|csproj)$/i.test(f))) info.push('.NET project.');
  if (has('Cargo.toml')) info.push('Rust project.');
  if (has('go.mod')) info.push('Go project.');
  const git = await run('git', ['-C', root, 'status', '--short', '--branch']);
  if (git.ok) {
    const lines = git.out.trim().split('\n');
    info.push(`Git: ${lines[0].replace(/^## /, 'branch ')}${lines.length > 1 ? `, ${lines.length - 1} changed file(s):\n${lines.slice(1, 21).join('\n')}${lines.length > 21 ? '\n…' : ''}` : ', no uncommitted changes.'}`);
  } else info.push('Not a git repository (code_undo still works for changes made here).');
  return info.join('\n');
}

const confirmNote = 'Changes files: the user approves it.';

module.exports = {
  async activate(ctx) {
    dataDir = ctx.dataDir;
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(path.join(dataDir, 'workspaces.json'), 'utf8')))) workspaces.set(k, v); } catch {}
  },

  systemPrompt(ctx) {
    const w = workspace(ctx, false);
    return 'For programming tasks in a project folder, use the code_* tools and load the "coding" skill first.' +
      (w ? ` This chat's project folder is ${w}.` : '');
  },

  tools: [
    {
      name: 'code_workspace',
      description: 'Set the project folder for this chat (give path), or show the current one (no path). Returns the folder layout, project type, scripts and git status. Call this first in a coding task.',
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Full path of the project folder.' } } },
      async run({ path: p }, ctx) {
        if (p) {
          const abs = path.resolve(String(p).trim().replace(/^["']|["']$/g, '').replace(/^~(?=$|[\\/])/, os.homedir()));
          if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Folder not found: ${abs}. Ask the user for the right path (or whether to create it with code_run "mkdir").`);
          workspaces.set(chatKey(ctx), abs);
          saveWorkspaces();
        }
        const root = workspace(ctx);
        return `Project folder: ${root}\n${await projectInfo(root)}\n\nFiles (2 levels, skipping node_modules, .git, build output):\n${treeOf(root) || '(empty)'}`;
      },
    },
    {
      name: 'code_list',
      description: 'Find files in the project by name pattern, e.g. "*.py", "src/**/*.ts", "**/test_*". Skips node_modules, .git and build folders.',
      parameters: { type: 'object', properties: { pattern: { type: 'string', description: 'Glob pattern. Default: all files.' } } },
      run({ pattern = '**/*' }, ctx) {
        const root = workspace(ctx);
        const re = globToRegex(pattern);
        const hits = [];
        walk(root, (f) => {
          const r = path.relative(root, f).split(path.sep).join('/');
          if (re.test(r)) hits.push(`${r}  (${fs.statSync(f).size} B)`);
          return hits.length < 300;
        });
        return hits.length ? hits.join('\n') + (hits.length >= 300 ? '\n… (stopped at 300; use a narrower pattern)' : '') : `No files match "${pattern}".`;
      },
    },
    {
      name: 'code_search',
      description: 'Search the text of the project files (like grep). Returns file:line: text for each match. Use it to find where something is defined or used before reading files.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Text or regular expression to look for.' },
          files: { type: 'string', description: 'Only search files matching this glob, e.g. "*.js". Optional.' },
          ignore_case: { type: 'boolean', description: 'Ignore upper/lower case. Default true.' },
        },
        required: ['query'],
      },
      run({ query, files, ignore_case = true }, ctx) {
        const root = workspace(ctx);
        let re;
        try { re = new RegExp(query, ignore_case ? 'i' : ''); } catch { re = new RegExp(String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), ignore_case ? 'i' : ''); }
        const only = files ? globToRegex(files) : null;
        const out = [];
        let nFiles = 0;
        walk(root, (f) => {
          const r = path.relative(root, f).split(path.sep).join('/');
          if (only && !only.test(r)) return true;
          let text;
          try { if (fs.statSync(f).size > 1_000_000) return true; text = readText(f); } catch { return true; }
          let hit = false;
          text.split(/\r?\n/).forEach((line, i) => {
            if (out.length < 150 && re.test(line)) { out.push(`${r}:${i + 1}: ${line.trim().slice(0, 200)}`); hit = true; }
          });
          if (hit) nFiles++;
          return out.length < 150;
        });
        if (!out.length) return `No matches for ${query}${files ? ` in ${files}` : ''}.`;
        return cap(`${out.length >= 150 ? '150+ matches (showing the first 150; narrow the search)' : `${out.length} match(es) in ${nFiles} file(s)`}:\n${out.join('\n')}`, settings(ctx).maxOutputChars);
      },
    },
    {
      name: 'code_read',
      description: 'Read a file with line numbers. For long files give start_line/end_line. You must read a file before editing it. The "12 | " prefixes are not part of the file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, relative to the project folder (or absolute).' },
          start_line: { type: 'integer', description: 'First line to show (default 1).' },
          end_line: { type: 'integer', description: 'Last line to show.' },
        },
        required: ['path'],
      },
      run({ path: p, start_line, end_line }, ctx) {
        const file = resolvePath(ctx, p);
        if (!fs.existsSync(file)) throw new Error(`No file ${rel(ctx, file)}. Use code_list or code_search to find the right path.`);
        if (fs.statSync(file).isDirectory()) return `${rel(ctx, file)} is a folder:\n${treeOf(file, 1)}`;
        const lines = readText(file).split(/\r?\n/);
        const max = settings(ctx).maxReadLines;
        const a = Math.max(1, Math.round(start_line || 1));
        const b = Math.min(lines.length, Math.round(end_line || a + max - 1), a + max - 1);
        markRead(ctx, file);
        const head = `${rel(ctx, file)}: ${lines.length} lines${a > 1 || b < lines.length ? `, showing ${a}-${b}` : ''}`;
        const more = b < lines.length ? `\n… more below: code_read with start_line ${b + 1}` : '';
        return `${head}\n${numbered(lines.slice(a - 1, b), a)}${more}`;
      },
    },
    {
      name: 'code_edit',
      description: 'Change part of a file: replace old_text (copied exactly from the file, a few whole lines, enough to be unique) with new_text. Alternatively give start_line and end_line to replace those lines with new_text. Read the file first. Make one small change per call.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, relative to the project folder.' },
          old_text: { type: 'string', description: 'The exact current text to replace (whole lines, without the "12 | " line numbers).' },
          new_text: { type: 'string', description: 'The replacement text. Empty string deletes old_text.' },
          start_line: { type: 'integer', description: 'Instead of old_text: first line to replace.' },
          end_line: { type: 'integer', description: 'Instead of old_text: last line to replace.' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence of old_text (e.g. renaming). Default false.' },
        },
        required: ['path', 'new_text'],
      },
      async run({ path: p, old_text, new_text, start_line, end_line, replace_all }, ctx) {
        const file = resolvePath(ctx, p, { write: true });
        if (!fs.existsSync(file)) throw new Error(`No file ${rel(ctx, file)}. To create a new file use code_write.`);
        requireRead(ctx, file);
        const original = readText(file);
        const eol = original.includes('\r\n') ? '\r\n' : '\n';
        const text = original.replace(/\r\n/g, '\n');
        let neu = stripNumbers(String(new_text ?? '').replace(/\r\n/g, '\n'));
        let result, from, to;
        if (old_text == null || old_text === '') {
          if (!start_line) throw new Error('Give old_text (the exact text to replace), or start_line and end_line.');
          const lines = text.split('\n');
          const a = Math.round(start_line), b = Math.round(end_line || start_line);
          if (a < 1 || b < a || b > lines.length) throw new Error(`Lines ${a}-${b} are not in the file (it has ${lines.length} lines).`);
          const repl = neu === '' ? [] : neu.replace(/\n$/, '').split('\n');
          lines.splice(a - 1, b - a + 1, ...repl);
          result = lines.join('\n');
          from = a; to = a + Math.max(repl.length, 1) - 1;
        } else {
          const old = stripNumbers(String(old_text).replace(/\r\n/g, '\n'));
          const found = locate(text, old);
          if (!found) throw new Error(`old_text was not found in ${rel(ctx, file)}. Copy it exactly from code_read output (without the line numbers), or use start_line/end_line.${closest(text, old)}`);
          const lineOf = (idx) => text.slice(0, idx).split('\n').length;
          if (found.hits.length > 1 && !replace_all) {
            const where = found.kind === 'exact' ? found.hits.map(lineOf) : found.hits.map((h) => h + 1);
            throw new Error(`old_text appears ${found.hits.length} times (lines ${where.join(', ')}). Include more surrounding lines so it is unique, use start_line/end_line, or set replace_all.`);
          }
          if (found.kind === 'exact') {
            from = lineOf(found.hits[0]);
            result = replace_all ? text.split(old).join(neu) : text.slice(0, found.hits[0]) + neu + text.slice(found.hits[0] + old.length);
          } else {
            // Matched ignoring whitespace: replace whole lines, and carry the file's indentation over to the new text.
            const lines = text.split('\n');
            const fileIndent = (lines[found.hits[0]].match(/^\s*/) || [''])[0];
            const oldIndent = (found.oldLines[0].match(/^\s*/) || [''])[0];
            const repl = neu === '' ? [] : neu.replace(/\n$/, '').split('\n').map((l) => (oldIndent !== fileIndent && l.startsWith(oldIndent) ? fileIndent + l.slice(oldIndent.length) : l));
            for (const h of [...found.hits].reverse().slice(replace_all ? 0 : -1)) lines.splice(h, found.count, ...repl);
            result = lines.join('\n');
            from = found.hits[0] + 1;
          }
          to = from + Math.max(neu.split('\n').length, 1) - 1;
        }
        if (result === text) return 'Nothing changed: new_text is the same as the current text.';
        backup(ctx, file, original);
        writeFile(ctx, file, eol === '\r\n' ? result.replace(/\n/g, '\r\n') : result);
        const check = await syntaxCheck(file);
        return `Edited ${rel(ctx, file)}. Lines ${from}-${to} now read:\n${around(result, from, to)}${check ? `\n${check}` : ''}`;
      },
    },
    {
      name: 'code_write',
      description: 'Create a new file, or replace a whole file you have already read. Prefer code_edit for changes to existing files.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path, relative to the project folder.' },
          content: { type: 'string', description: 'The complete file content.' },
        },
        required: ['path', 'content'],
      },
      async run({ path: p, content }, ctx) {
        const file = resolvePath(ctx, p, { write: true });
        const exists = fs.existsSync(file);
        let original = null;
        if (exists) { requireRead(ctx, file); original = readText(file); }
        const eol = original?.includes('\r\n') ? '\r\n' : null;
        let text = String(content ?? '').replace(/\r\n/g, '\n');
        if (eol) text = text.replace(/\n/g, '\r\n');
        backup(ctx, file, original);
        writeFile(ctx, file, text);
        const check = await syntaxCheck(file);
        return `${exists ? 'Replaced' : 'Created'} ${rel(ctx, file)} (${text.split('\n').length} lines).${check ? `\n${check}` : ''}`;
      },
    },
    {
      name: 'code_undo',
      description: 'Undo the most recent change made with code_edit or code_write in this chat (optionally only for one file). Run it again to undo further back.',
      confirm: true,
      parameters: { type: 'object', properties: { path: { type: 'string', description: 'Only undo the last change to this file. Optional.' } } },
      run({ path: p }, ctx) {
        const dir = path.join(dataDir || os.tmpdir(), 'backups', chatKey(ctx).replace(/[^\w-]/g, '_'));
        let index = [];
        try { index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8')); } catch {}
        const want = p ? resolvePath(ctx, p, { write: true }) : null;
        const i = want ? index.map((e) => e.file).lastIndexOf(want) : index.length - 1;
        if (i < 0) return 'Nothing to undo in this chat.';
        const e = index[i];
        if (e.backup == null) { fs.rmSync(e.file, { force: true }); } else fs.writeFileSync(e.file, fs.readFileSync(path.join(dir, e.backup)));
        index.splice(i, 1);
        fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify(index));
        markRead(ctx, e.file);
        return e.backup == null ? `Undone: deleted ${rel(ctx, e.file)}, which this chat had created.` : `Undone: restored ${rel(ctx, e.file)} to how it was before the last change.`;
      },
    },
    {
      name: 'code_run',
      description: 'Run a command in the project folder (PowerShell on Windows), e.g. "npm test", "python main.py", "git log -5 --oneline". Returns output and exit code. Not for servers or watchers that never finish: those time out.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          timeout_sec: { type: 'integer', description: 'Stop it after this many seconds. Default 120, max 600.' },
        },
        required: ['command'],
      },
      run({ command, timeout_sec }, ctx) {
        const root = workspace(ctx);
        const limit = Math.min(600, Math.max(5, Number(timeout_sec) || settings(ctx).runTimeoutSec)) * 1000;
        const [bin, args] = process.platform === 'win32'
          ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`]]
          : ['/bin/sh', ['-c', command]];
        return new Promise((resolve) => {
          const started = Date.now();
          const child = spawn(bin, args, { cwd: root, windowsHide: true, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
          let out = '';
          let timedOut = false;
          const add = (d) => { out += d.toString(); if (out.length > 2_000_000) out = out.slice(-1_000_000); };
          child.stdout.on('data', add);
          child.stderr.on('data', add);
          const kill = () => {
            if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
            else child.kill('SIGKILL');
          };
          const timer = setTimeout(() => { timedOut = true; kill(); }, limit);
          ctx.signal?.addEventListener('abort', kill, { once: true });
          child.on('error', (e) => { clearTimeout(timer); resolve(`Could not start: ${e.message}`); });
          child.on('close', (code) => {
            clearTimeout(timer);
            const secs = ((Date.now() - started) / 1000).toFixed(1);
            const clean = out.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim();
            const tail = timedOut
              ? `\n[stopped after ${limit / 1000} s: still running. If it is a server or watcher, don't run it with code_run; tell the user the command to run themselves.]`
              : `\n[exit code ${code} after ${secs} s${code === 0 ? '' : ': it failed. Read the error above before changing anything.'}]`;
            resolve(cap(clean || '(no output)', settings(ctx).maxOutputChars) + tail);
          });
        });
      },
    },
    {
      name: 'code_diff',
      description: 'Show what has changed in the project: git diff (and new files) in a git repository, otherwise the files changed with these tools in this chat. Use it to review your work before telling the user you are done.',
      parameters: { type: 'object', properties: {} },
      async run(_args, ctx) {
        const root = workspace(ctx);
        const st = await run('git', ['-C', root, 'status', '--short']);
        if (st.ok) {
          const diff = await run('git', ['-C', root, 'diff', '--no-color', '--stat', '--patch']);
          const untracked = st.out.split('\n').filter((l) => l.startsWith('??')).map((l) => l.slice(3));
          if (!diff.out.trim() && !untracked.length) return 'No changes (git).';
          return cap(`${diff.out.trim() || '(no changes to tracked files)'}${untracked.length ? `\n\nNew files not in git yet:\n${untracked.join('\n')}` : ''}`, settings(ctx).maxOutputChars);
        }
        const files = [...(changed.get(chatKey(ctx)) || [])];
        return files.length ? `Not a git repository. Files changed in this chat:\n${files.map((f) => rel(ctx, f)).join('\n')}` : 'Not a git repository, and nothing was changed in this chat.';
      },
    },
  ],
};
