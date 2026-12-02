// MCP client manager. Uses the same config shape as Claude: { command, args, env, cwd } or { url, headers }.
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');

const servers = new Map(); // name -> { sig, client, status, error, tools }

function signature(cfg) {
  const { source, ...rest } = cfg;
  return JSON.stringify(rest);
}

async function connect(name, cfg, log) {
  const entry = { sig: signature(cfg), client: null, status: 'connecting', error: null, tools: [] };
  servers.set(name, entry);
  try {
    let transport;
    if (cfg.url) {
      transport = new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers || {} } });
    } else {
      transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args || [],
        env: { ...process.env, ...(cfg.env || {}) },
        cwd: cfg.cwd,
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (d) => log(name, 'info', String(d).trim()));
    }
    const client = new Client({ name: 'nollama', version: '0.1.0' });
    await withTimeout(client.connect(transport), 30000, 'connect timed out');
    const { tools } = await withTimeout(client.listTools(), 15000, 'listTools timed out');
    Object.assign(entry, { client, status: 'connected', tools });
    log(name, 'info', `connected, ${tools.length} tools`);
  } catch (e) {
    Object.assign(entry, { status: 'error', error: e.message });
    log(name, 'error', e.message);
  }
}

// Bring the live connections in line with `wanted` ({ name: cfg }). Unchanged servers are kept.
async function sync(wanted, log) {
  for (const [name, entry] of servers) {
    if (!wanted[name] || wanted[name] && signature(wanted[name]) !== entry.sig) {
      try { await entry.client?.close(); } catch {}
      servers.delete(name);
    }
  }
  await Promise.all(Object.entries(wanted).filter(([n]) => !servers.has(n)).map(([n, c]) => connect(n, c, log)));
}

function state(name) {
  return servers.get(name) || { status: 'disconnected', error: null, tools: [] };
}

async function callTool(server, tool, args, signal) {
  const entry = servers.get(server);
  if (!entry?.client) throw new Error(`MCP server "${server}" is not connected`);
  const res = await entry.client.callTool({ name: tool, arguments: args || {} }, undefined, { signal, timeout: 15 * 60 * 1000 });
  const parts = (res.content || []).map((c) => {
    if (c.type === 'text') return c.text;
    if (c.type === 'image') return `[image ${c.mimeType}, ${Math.round((c.data?.length || 0) * 0.75 / 1024)} KB]`;
    if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri}]`;
    return JSON.stringify(c);
  });
  if (res.structuredContent && !parts.length) parts.push(JSON.stringify(res.structuredContent, null, 2));
  const text = parts.join('\n');
  if (res.isError) throw new Error(text || 'MCP tool returned an error');
  return text;
}

function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg)), ms); })]).finally(() => clearTimeout(t));
}

module.exports = { sync, state, callTool };
