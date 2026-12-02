// toolsmith: lets the model write its own Nollama tools.
//
// Safety rules:
//  - create_tool and delete_tool have confirm: true, so you approve every change and see the code first.
//  - It only overwrites or deletes files that start with the MARKER line, i.e. tools it wrote itself.
//    Remove that line from a file to take it over by hand.
//  - test_tool only runs toolsmith-made tools that don't need approval, so it can't skip a confirm prompt.
//  - Deleted tools are moved to ~/.nollama/data/toolsmith/trash, not erased.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const MARKER = '// @toolsmith';
const NAME_RE = /^[a-z][a-z0-9_]{1,47}$/;

const toolsDir = (ctx) => path.join(ctx.homeDir, 'tools');
const toolFile = (ctx, name) => path.join(toolsDir(ctx), `${name}.js`);

function readIfExists(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
const isOurs = (text) => text != null && text.startsWith(MARKER);

function parseJson(value, what) {
  if (value == null || value === '') return undefined;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (e) { throw new Error(`${what} is not valid JSON: ${e.message}`); }
}

// Build the tool file. `code` is normally just the body of `async run(args, ctx) { ... }`.
// If it already contains `module.exports`, it is treated as a complete module.
function buildSource({ name, description, parameters, confirm, code }) {
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const header = `${MARKER} ${stamp}. Written by the model. Remove this line to stop toolsmith from changing or deleting it.\n`;
  if (/module\.exports/.test(code)) return header + code.trim() + '\n';
  const body = code.replace(/\r\n/g, '\n').trim().split('\n').map((l) => (l ? '    ' + l : l)).join('\n');
  return `${header}module.exports = {
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  parameters: ${JSON.stringify(parameters, null, 2).replace(/\n/g, '\n  ')},
  confirm: ${confirm ? 'true' : 'false'},
  async run(args, ctx) {
${body}
  },
};
`;
}

function formatResult(r) {
  return typeof r === 'string' ? r : JSON.stringify(r, null, 2);
}

module.exports = {
  activate(ctx) {
    fs.mkdirSync(path.join(ctx.dataDir, 'trash'), { recursive: true });
  },

  systemPrompt:
    'If the user asks for something none of your tools can do, and it can be done with Node.js code on this computer, ' +
    'you can build a new tool with `create_tool` (load the `toolsmith` skill first for the rules). After creating a tool, call it to finish the task.',

  tools: [
    {
      name: 'create_tool',
      confirm: true,
      description:
        'Create (or, with overwrite: true, update) a tool that you can call afterwards. The user approves the code first. ' +
        '`code` is the body of `async function run(args, ctx)`: read inputs from `args`, return a string or JSON value, throw an Error on failure. ' +
        'Only Node.js built-ins (require("fs"), require("path"), require("child_process"), ...) and global fetch are available, no npm packages. ' +
        'Pass ctx.signal to fetch. Set confirm: true if the tool changes files, runs programs or sends data anywhere. ' +
        'Give test_args to run the new tool once right after it loads.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'snake_case, 2-48 chars, e.g. "word_count"' },
          description: { type: 'string', description: 'What the tool does and when to use it. This is what you will read later to decide to call it.' },
          parameters: { type: 'object', description: 'JSON Schema for the arguments, e.g. {"type":"object","properties":{"text":{"type":"string"}},"required":["text"]}' },
          code: { type: 'string', description: 'JavaScript body of async run(args, ctx). Example: const words = args.text.split(/\\s+/).filter(Boolean); return String(words.length);' },
          confirm: { type: 'boolean', description: 'true = ask the user before every call. Required for anything with side effects.' },
          overwrite: { type: 'boolean', description: 'true to replace a tool you created earlier with the same name' },
          test_args: { type: 'object', description: 'Optional arguments for one test call after creating it' },
        },
        required: ['name', 'description', 'parameters', 'code'],
      },
      async run(args, ctx) {
        const name = String(args.name || '').trim();
        if (!NAME_RE.test(name)) throw new Error('name must be snake_case: lowercase letters, digits and _, 2-48 characters, starting with a letter');
        const description = String(args.description || '').trim();
        if (description.length < 10) throw new Error('Write a real description (what it does and when to use it)');
        const parameters = parseJson(args.parameters, 'parameters') || { type: 'object', properties: {} };
        if (parameters.type !== 'object') throw new Error('parameters must be a JSON Schema with "type": "object"');
        parameters.properties ||= {};
        const code = String(args.code || '');
        if (!code.trim()) throw new Error('code is empty');

        const file = toolFile(ctx, name);
        const previous = readIfExists(file);
        if (previous != null && !isOurs(previous)) throw new Error(`tools/${name}.js was written by hand, so toolsmith won't change it. Pick another name.`);
        if (previous != null && !args.overwrite) throw new Error(`You already created a tool named ${name}. Pass overwrite: true to replace it, or pick another name.`);
        const clash = ctx.listTools().find((t) => t.name === name && t.source !== `tools/${name}.js`);
        if (clash) throw new Error(`A tool named ${name} already exists (from ${clash.source}). Pick another name.`);

        const source = buildSource({ name, description, parameters, confirm: !!args.confirm, code });
        try {
          new vm.Script(source, { filename: `${name}.js` }); // compile only, nothing runs
        } catch (e) {
          throw new Error(`The code has a syntax error, nothing was saved: ${e.message}`);
        }

        fs.mkdirSync(toolsDir(ctx), { recursive: true });
        fs.writeFileSync(file, source);
        const { errors } = await ctx.reloadExtensions();
        const loadError = errors.find((e) => e.source === `tools/${name}.js`);
        const loaded = ctx.listTools().find((t) => t.name === name);
        if (loadError || !loaded) {
          // Roll back so a broken file never stays in the tools folder.
          if (previous != null) fs.writeFileSync(file, previous); else fs.unlinkSync(file);
          await ctx.reloadExtensions();
          throw new Error(`The tool failed to load, so it was not saved: ${loadError ? loadError.message : `no tool named ${name} was exported`}`);
        }
        ctx.log(`${previous != null ? 'updated' : 'created'} tool ${name}`);

        let msg = `${previous != null ? 'Updated' : 'Created'} tool "${name}" (${file}). It is available now; call it directly.`;
        if (args.test_args && typeof args.test_args === 'object') {
          if (loaded.confirm) {
            msg += '\nNot test-run because it asks the user before each call. Call it directly instead.';
          } else {
            try {
              const out = await ctx.callTool(name, args.test_args);
              msg += `\nTest call with ${JSON.stringify(args.test_args)} returned:\n${formatResult(out)}`;
              // An empty result usually means run() never returns its value (e.g. a helper defined but not called).
              if (out == null || String(out).trim() === '' || String(out).trim() === '(no output)') {
                msg += '\nWARNING: the tool returned nothing. Check that run() actually returns its result (a common mistake is defining an inner function and never calling it). Fix it with create_tool and overwrite: true, then tell the user whether the tool works.';
              }
            } catch (e) {
              msg += `\nTest call with ${JSON.stringify(args.test_args)} FAILED: ${e.message}\nFix the code and call create_tool again with overwrite: true.`;
            }
          }
        }
        return msg;
      },
    },

    {
      name: 'test_tool',
      description: 'Run a tool you created with create_tool and get its raw result or full error, to check it works. (Tools that ask the user first must be called directly instead.)',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          args: { type: 'object', description: 'Arguments to pass' },
        },
        required: ['name'],
      },
      async run({ name, args }, ctx) {
        if (!isOurs(readIfExists(toolFile(ctx, String(name))))) throw new Error(`${name} was not created by toolsmith; call it directly instead.`);
        const t = ctx.listTools().find((x) => x.name === name);
        if (!t) throw new Error(`${name} is not loaded. Check the Extensions page for load errors.`);
        if (t.confirm) throw new Error(`${name} asks the user before each call, so test_tool won't run it. Call ${name} directly.`);
        try {
          return formatResult(await ctx.callTool(name, parseJson(args, 'args') || {}));
        } catch (e) {
          return `ERROR: ${e.stack || e.message}`;
        }
      },
    },

    {
      name: 'read_tool',
      description: 'Show the source code of a tool in the user\'s tools folder, to fix it or learn from it. With no name, lists the tool files.',
      parameters: { type: 'object', properties: { name: { type: 'string' } } },
      run({ name }, ctx) {
        if (!name) {
          return fs.readdirSync(toolsDir(ctx)).filter((f) => f.endsWith('.js'))
            .map((f) => `${f.replace(/\.js$/, '')}${isOurs(readIfExists(path.join(toolsDir(ctx), f))) ? '  (created by toolsmith)' : ''}`)
            .join('\n') || '(no tool files)';
        }
        const text = readIfExists(toolFile(ctx, String(name).replace(/[^\w-]/g, '')));
        if (text == null) throw new Error(`No file tools/${name}.js. Tools from plugins or MCP servers live elsewhere.`);
        return text;
      },
    },

    {
      name: 'delete_tool',
      confirm: true,
      description: 'Remove a tool you created with create_tool. The file is moved to a trash folder, not erased.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      async run({ name }, ctx) {
        const file = toolFile(ctx, String(name).replace(/[^\w-]/g, ''));
        const text = readIfExists(file);
        if (text == null) throw new Error(`No tool file named ${name}`);
        if (!isOurs(text)) throw new Error(`${name} was written by hand, so toolsmith won't delete it.`);
        const dest = path.join(ctx.dataDir, 'trash', `${name}-${Date.now()}.js`);
        fs.renameSync(file, dest);
        await ctx.reloadExtensions();
        return `Deleted ${name}. The file was moved to ${dest}.`;
      },
    },
  ],
};
