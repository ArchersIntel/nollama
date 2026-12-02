// SSH: let the model work on other computers.
//
// - Connects with your own SSH setup: ~/.ssh/config (Host, HostName, User, Port, IdentityFile), your keys
//   (id_ed25519, id_ecdsa, id_rsa) and the Windows OpenSSH agent. No passwords: they would end up in the
//   chat and be sent to the model.
// - Checks the server's host key against ~/.ssh/known_hosts, like `ssh` does. Unknown hosts are refused
//   until you connect once yourself (or set acceptNewHosts); a changed key is always refused.
// - Works with Linux/macOS (sh) and Windows (PowerShell) servers. Each command runs in the session's
//   current folder, and `cd` carries over to the next command.
// - Sessions survive plugin hot-reloads (they live on globalThis) and close when Nollama quits.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULTS = {
  acceptNewHosts: false,  // true = trust a host the first time and add it to known_hosts
  timeoutSec: 120,        // default ssh_run timeout
  maxOutputChars: 12000,  // cap for command output
};
// NOLLAMA_SSH_DIR lets tests use a separate folder instead of your real ~/.ssh.
const SSH_DIR = process.env.NOLLAMA_SSH_DIR || path.join(os.homedir(), '.ssh');
const MARK = '__NOLLAMA_DONE__';
// Host key algorithms the ssh2 library understands.
const HOST_KEY_TYPES = new Set(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa', 'ssh-dss']);

const G = (globalThis.__nollamaSsh ||= { sessions: new Map() });
const settings = (ctx) => ({ ...DEFAULTS, ...(ctx.settings || {}) });

let Client = null;
function ssh2(ctx) {
  if (Client) return Client;
  if (typeof ctx.require !== 'function') throw new Error('Nollama needs a restart: this plugin is newer than the running app. Close Nollama completely and open it again with start.bat, then retry. Tell the user this.');
  try { Client = ctx.require('ssh2').Client; } catch { throw new Error('The ssh2 library is not installed. Close Nollama and open it again with start.bat, which installs it. Tell the user this.'); }
  return Client;
}

// ---------- ~/.ssh/config ----------

function globMatch(pattern, value) {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  return re.test(value);
}

function readSshConfig() {
  let text = '';
  try { text = fs.readFileSync(path.join(SSH_DIR, 'config'), 'utf8'); } catch { return []; }
  const blocks = [];
  let cur = { patterns: ['*'], opts: {} };
  blocks.push(cur);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = /^(\S+)\s*=?\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].replace(/^"|"$/g, '');
    if (key === 'host') { cur = { patterns: val.split(/\s+/), opts: {} }; blocks.push(cur); continue; }
    if (key === 'match') { cur = { patterns: [], opts: {} }; blocks.push(cur); continue; } // Match blocks are not supported: skip them
    (cur.opts[key] ||= []).push(val);
  }
  return blocks;
}

// What ssh would use for this host alias (first value wins, as in ssh).
function hostConfig(alias) {
  const out = {};
  for (const b of readSshConfig()) {
    const pos = b.patterns.filter((p) => !p.startsWith('!'));
    const neg = b.patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
    if (!pos.some((p) => globMatch(p, alias)) || neg.some((p) => globMatch(p, alias))) continue;
    for (const [k, v] of Object.entries(b.opts)) if (!(k in out)) out[k] = k === 'identityfile' ? v : v[0];
  }
  return out;
}

function namedHosts() {
  return readSshConfig().flatMap((b) => b.patterns).filter((p) => !/[*?!]/.test(p));
}

const expand = (p) => p.replace(/^~(?=$|[\\/])/, os.homedir()).replace(/%d/g, os.homedir());

// ---------- known_hosts ----------

function knownKeys(host, port) {
  const names = port && Number(port) !== 22 ? [`[${host}]:${port}`] : [host];
  const out = [];
  for (const file of ['known_hosts', 'known_hosts2']) {
    let text = '';
    try { text = fs.readFileSync(path.join(SSH_DIR, file), 'utf8'); } catch { continue; }
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = line.split(/\s+/);
      if (parts[0].startsWith('@')) parts.shift(); // @cert-authority / @revoked markers: treat the key plainly
      const [hostsField, type, key] = parts;
      if (!type || !key) continue;
      let match = false;
      if (hostsField.startsWith('|1|')) {
        // Hashed entry: |1|base64(salt)|base64(HMAC-SHA1(salt, hostname))
        const [, , salt, hash] = hostsField.split('|');
        match = names.some((n) => crypto.createHmac('sha1', Buffer.from(salt, 'base64')).update(n).digest('base64') === hash);
      } else {
        match = hostsField.split(',').some((h) => names.some((n) => globMatch(h, n)));
      }
      if (match) out.push({ type, key });
    }
  }
  return out;
}

function addKnownHost(host, port, type, keyB64) {
  const name = port && Number(port) !== 22 ? `[${host}]:${port}` : host;
  fs.mkdirSync(SSH_DIR, { recursive: true });
  fs.appendFileSync(path.join(SSH_DIR, 'known_hosts'), `${name} ${type} ${keyB64}\n`);
}

// Parse an SSH public key blob: the type name is its first field.
function keyType(buf) {
  const len = buf.readUInt32BE(0);
  return buf.subarray(4, 4 + len).toString();
}
const fingerprint = (buf) => `SHA256:${crypto.createHash('sha256').update(buf).digest('base64').replace(/=+$/, '')}`;

// ---------- sessions ----------

function getSession(name) {
  const all = [...G.sessions.values()].filter((s) => s.alive);
  if (!all.length) throw new Error('No SSH session is open. Call ssh_connect first (ssh_hosts lists the hosts from ~/.ssh/config).');
  if (!name) {
    if (all.length === 1) return all[0];
    throw new Error(`Several sessions are open (${all.map((s) => s.name).join(', ')}). Say which with "session".`);
  }
  const s = G.sessions.get(name) || all.find((x) => x.host === name || x.alias === name);
  if (!s || !s.alive) throw new Error(`No open session "${name}". Open sessions: ${all.map((x) => x.name).join(', ')}.`);
  return s;
}

function cap(text, max) {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n…[${text.length - max} characters cut from the middle]…\n\n${text.slice(-half)}`;
}
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b[()][A-Z0-9]/g, '').replace(/\x1b[=>]/g, '').replace(/\r(?!\n)/g, '\n');

const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const psq = (s) => `'${String(s).replace(/'/g, "''")}'`;

// Run one command in a session's current folder. Resolves { stdout, stderr, code, timedOut }.
function execRaw(s, command, { timeoutMs = 120000, signal, stdin } = {}) {
  return new Promise((resolve, reject) => {
    s.client.exec(command, (err, ch) => {
      if (err) return reject(err);
      let stdout = '', stderr = '', code = null, done = false, timedOut = false;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ stdout, stderr, code, timedOut }); };
      const kill = () => { try { ch.signal('KILL'); } catch {} try { ch.close(); } catch {} };
      const onAbort = () => { kill(); finish(); };
      const timer = setTimeout(() => { timedOut = true; kill(); setTimeout(finish, 1500); }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      ch.on('data', (d) => { stdout += d; if (stdout.length > 4e6) stdout = stdout.slice(-2e6); });
      ch.stderr.on('data', (d) => { stderr += d; if (stderr.length > 4e6) stderr = stderr.slice(-2e6); });
      ch.on('exit', (c) => { code = c; });
      ch.on('close', finish);
      if (stdin != null) ch.end(stdin); else ch.end();
    });
  });
}

// Wrap a command so it runs in the session's folder and reports the exit code and new folder at the end.
function wrap(s, command) {
  if (s.windows) {
    const script = `$ProgressPreference='SilentlyContinue'\n${s.cwd ? `Set-Location -LiteralPath ${psq(s.cwd)}\n` : ''}${command}\n$__c = if ($LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }\nWrite-Output ""\nWrite-Output "${MARK} $__c $((Get-Location).Path)"`;
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`;
  }
  // Run through bash (or sh) as a login shell, so the syntax is the same whatever the user's shell is
  // (zsh, fish…) and PATH additions from their profile apply.
  const script = `${s.cwd ? `cd ${shq(s.cwd)} 2>/dev/null || true\n` : ''}${command}\n__nl_rc=$?\nprintf '\\n%s %s %s\\n' '${MARK}' "$__nl_rc" "$(pwd)"`;
  return `${s.bash ? 'bash' : 'sh'} -lc ${shq(script)}`;
}

async function runInSession(s, command, opts) {
  const r = await execRaw(s, wrap(s, command), opts);
  let out = r.stdout.replace(/\r\n/g, '\n');
  const at = out.lastIndexOf(`${MARK} `);
  let code = r.code;
  if (at !== -1) {
    const m = /^(\S+) (\S+) (.*)$/.exec(out.slice(at).split('\n')[0]);
    if (m) { code = Number(m[2]); if (m[3].trim()) s.cwd = m[3].trim(); }
    out = out.slice(0, at).replace(/\n$/, '');
  }
  return { out: stripAnsi(out), err: stripAnsi(r.stderr.replace(/\r\n/g, '\n')), code, timedOut: r.timedOut };
}

function sftp(s) {
  if (s.sftp) return Promise.resolve(s.sftp);
  return new Promise((resolve, reject) => s.client.sftp((err, sf) => { if (err) return reject(err); s.sftp = sf; sf.on('close', () => { s.sftp = null; }); resolve(sf); }));
}

// Remote path for SFTP: relative paths are taken from the session's folder. Windows paths become /C:/...
function remotePath(s, p) {
  let r = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!r) throw new Error('path is required');
  if (s.windows) {
    r = r.replace(/\\/g, '/');
    if (!/^[A-Za-z]:\//.test(r) && !r.startsWith('/')) r = `${(s.cwd || '').replace(/\\/g, '/').replace(/\/$/, '')}/${r}`;
    return r.replace(/^([A-Za-z]:)/, '/$1');
  }
  if (r === '~' || r.startsWith('~/')) r = `${s.home}${r.slice(1)}`;
  return r.startsWith('/') ? r : path.posix.join(s.cwd || s.home || '/', r);
}

// How to show an SFTP path to the model: Windows paths as C:\..., others unchanged.
const shown = (s, rp) => (s.windows ? rp.replace(/^\/([A-Za-z]:)/, '$1').replace(/\//g, '\\') : rp);

const sfCall = (sf, fn, ...args) => new Promise((resolve, reject) => sf[fn](...args, (err, v) => (err ? reject(err) : resolve(v))));

async function sfMkdirp(sf, dir) {
  const parts = dir.split('/').filter(Boolean);
  let cur = dir.startsWith('/') ? '' : '.';
  for (const part of parts) {
    cur += `/${part}`;
    if (/^\/[A-Za-z]:$/.test(cur)) continue; // drive letter
    try { await sfCall(sf, 'stat', cur); } catch { try { await sfCall(sf, 'mkdir', cur); } catch {} }
  }
}

// ---------- interactive terminal ----------

const KEYS = { enter: '\r', tab: '\t', esc: '\x1b', escape: '\x1b', up: '\x1b[A', down: '\x1b[B', right: '\x1b[C', left: '\x1b[D',
  backspace: '\x7f', delete: '\x1b[3~', home: '\x1b[H', end: '\x1b[F', pageup: '\x1b[5~', pagedown: '\x1b[6~', space: ' ' };
function keysToText(input) {
  // {enter}, {ctrl+c}, {up} ... ; a literal "{" is written as "{{".
  return String(input).replace(/\{\{/g, '\u0000').replace(/\{([a-z0-9+]+)\}/gi, (all, k) => {
    const key = k.toLowerCase();
    const ctrl = /^ctrl\+([a-z\[\\\]])$/.exec(key);
    if (ctrl) return String.fromCharCode(ctrl[1].toUpperCase().charCodeAt(0) - 64);
    return KEYS[key] ?? all;
  }).replace(/\u0000/g, '{');
}

function openTerminal(s) {
  if (s.term?.alive) return Promise.resolve(s.term);
  return new Promise((resolve, reject) => {
    s.client.shell({ term: 'xterm', cols: 160, rows: 48 }, (err, ch) => {
      if (err) return reject(err);
      const term = { ch, buf: '', alive: true, last: Date.now() };
      ch.on('data', (d) => { term.buf += d; term.last = Date.now(); if (term.buf.length > 2e6) term.buf = term.buf.slice(-1e6); });
      ch.stderr?.on('data', (d) => { term.buf += d; term.last = Date.now(); });
      ch.on('close', () => { term.alive = false; });
      s.term = term;
      resolve(term);
    });
  });
}

// ---------- connecting ----------

// Hosts set on the chat's role (Settings → Roles → Remote hosts): [{ name, host: "user@host[:port]", key }].
function roleHosts(ctx) {
  return (ctx?.role?.hosts || []).filter((h) => h && h.name && h.host);
}
const describeRoleHost = (h) => `${h.name}: ${h.host}${h.key ? ` (key ${path.basename(h.key)})` : ''}`;

async function connect(ctx, target, opts) {
  const Client = ssh2(ctx);
  // A host named on the role wins: its user@host[:port] and key file apply.
  const rh = roleHosts(ctx).find((h) => [h.name, h.host].some((x) => x.toLowerCase() === String(target || '').trim().toLowerCase()));
  if (rh) { target = rh.host; if (rh.key && !opts.keyFile) opts.keyFile = rh.key; }
  let alias = String(target || '').trim();
  let user = opts.user, port = opts.port;
  const at = alias.lastIndexOf('@');
  if (at > 0) { user ||= alias.slice(0, at); alias = alias.slice(at + 1); }
  const pm = /^(.*):(\d+)$/.exec(alias);
  if (pm && !alias.includes(']')) { alias = pm[1]; port ||= Number(pm[2]); }
  if (!alias) throw new Error('Give a host: a name from ~/.ssh/config (see ssh_hosts), or user@hostname.');

  let cfg = hostConfig(alias);
  // Given an address rather than a Host alias (e.g. user@192.168.1.50): use the ~/.ssh/config entry whose
  // HostName is that address, so its key, user and port apply. Plain ssh wouldn't, but it's what people expect.
  if (!namedHosts().some((h) => h.toLowerCase() === alias.toLowerCase())) {
    const match = namedHosts().find((h) => {
      const c = hostConfig(h);
      return c.hostname && c.hostname.toLowerCase() === alias.toLowerCase() && (!user || !c.user || c.user === user) && (!port || !c.port || Number(c.port) === Number(port));
    });
    if (match) { cfg = hostConfig(match); alias = match; }
  }
  // Already connected to the same place as the same user: reuse that session.
  const sameHost = cfg.hostname ? cfg.hostname.replace(/%h/g, alias) : alias;
  const sameUser = user || cfg.user || os.userInfo().username;
  const samePort = Number(port || cfg.port || 22);
  const open = [...G.sessions.values()].find((x) => x.alive && x.host === sameHost && x.port === samePort && x.user === sameUser);
  if (open) { open.reused = true; return open; }
  if (cfg.proxyjump || cfg.proxycommand) throw new Error(`${alias} uses ProxyJump/ProxyCommand in ~/.ssh/config, which this plugin does not support yet.`);
  const host = cfg.hostname ? cfg.hostname.replace(/%h/g, alias) : alias;
  port = Number(port || cfg.port || 22);
  user = user || cfg.user || os.userInfo().username;

  // Keys, in order: a key file named in the request, IdentityFile from the config, then (unless the config says
  // IdentitiesOnly or a key was named) the usual defaults and any other private key in ~/.ssh.
  // Keys with a passphrase are skipped (use the agent for those).
  const keyFiles = [];
  if (opts.keyFile) {
    const kf = path.resolve(expand(String(opts.keyFile).trim().replace(/^["']|["']$/g, '').replace(/\.pub$/i, '')));
    if (!fs.existsSync(kf)) throw new Error(`Key file not found: ${kf}. Ask the user for the right path.`);
    keyFiles.push(kf);
  }
  keyFiles.push(...(cfg.identityfile || []).map((f) => path.resolve(expand(f))));
  if (!keyFiles.length || (!opts.keyFile && !/^yes$/i.test(cfg.identitiesonly || ''))) {
    for (const f of ['id_ed25519', 'id_ecdsa', 'id_rsa']) keyFiles.push(path.join(SSH_DIR, f));
    let others = [];
    try { others = fs.readdirSync(SSH_DIR).filter((f) => fs.existsSync(path.join(SSH_DIR, `${f}.pub`))); } catch {}
    keyFiles.push(...others.map((f) => path.join(SSH_DIR, f)));
  }
  const keys = [];
  const skipped = [];
  for (const f of [...new Set(keyFiles)]) {
    if (keys.length >= 5) break; // servers usually allow about 6 tries
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    const parsed = ctx.require('ssh2').utils.parseKey(text);
    if (parsed instanceof Error) { skipped.push(`${path.basename(f)} (${/passphrase|encrypted/i.test(parsed.message) ? 'has a passphrase: add it to ssh-agent' : parsed.message})`); continue; }
    keys.push({ file: f, text });
  }
  const agentPipe = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK;
  const agent = agentPipe && fs.existsSync(agentPipe) ? agentPipe : null;
  if (!keys.length && !agent) {
    throw new Error(`No usable SSH key for ${alias}${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}, and the ssh-agent is not running. The user needs a key: run ssh-keygen -t ed25519, then copy ~/.ssh/id_ed25519.pub into ~/.ssh/authorized_keys on the server. Tell the user this.`);
  }

  // Host key: prefer the key types already in known_hosts, so the comparison is like-for-like.
  const known = knownKeys(host, port);
  const knownAlias = alias !== host ? knownKeys(alias, port) : [];
  const allKnown = [...known, ...knownAlias];
  let hostProblem = null;
  const methods = [...keys.map((k) => ({ type: 'publickey', username: user, key: k.text })), ...(agent ? [{ type: 'agent', username: user, agent }] : [])];

  const client = new Client();
  const s = { name: alias, alias, host, port, user, client, alive: false, cwd: '', home: '', windows: false, term: null, sftp: null };
  await new Promise((resolve, reject) => {
    const fail = (e) => { try { client.end(); } catch {} reject(e); };
    client.on('ready', resolve);
    client.on('error', (e) => fail(hostProblem ? new Error(hostProblem) : /All configured authentication methods failed/i.test(e.message)
      ? new Error(`Login refused for ${user}@${host}. Keys tried: ${keys.map((k) => path.basename(k.file)).join(', ') || 'none'}${agent ? ' and the ssh-agent' : ''}${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}. If the user has a different key for this server, call ssh_connect again with key_file set to its path. Otherwise the user must add one of these public keys (the .pub file) to ~/.ssh/authorized_keys on the server, or check the user name. Tell the user this.`)
      : new Error(`Could not connect to ${host}:${port}: ${e.message}`)));
    client.connect({
      host, port, username: user,
      readyTimeout: 20000,
      keepaliveInterval: 15000,
      // Ask for host key types we already know first. known_hosts can list types the SSH library doesn't
      // support (e.g. post-quantum ssh-mldsa44-ed25519 from newer OpenSSH): leave those out, or it refuses to start.
      // A known "ssh-rsa" key is offered with the modern rsa-sha2 signatures.
      algorithms: allKnown.length ? { serverHostKey: [...new Set([
        ...allKnown.flatMap((k) => (k.type === 'ssh-rsa' ? ['rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] : [k.type])),
        'ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
      ])].filter((t) => HOST_KEY_TYPES.has(t)) } : undefined,
      authHandler: (methodsLeft, partial, next) => { const m = methods.shift(); next(m || false); },
      hostVerifier: (keyBuf) => {
        const type = keyType(keyBuf), b64 = keyBuf.toString('base64'), fp = fingerprint(keyBuf);
        if (allKnown.some((k) => k.key === b64)) return true;
        if (allKnown.length) {
          hostProblem = `REFUSED: the host key of ${host} has CHANGED (now ${type} ${fp}), compared with ~/.ssh/known_hosts. This can mean someone is intercepting the connection, or the server was reinstalled. Do not retry. Tell the user, who must check it and fix known_hosts themselves.`;
          return false;
        }
        if (settings(ctx).acceptNewHosts) { addKnownHost(host, port, type, b64); return true; }
        hostProblem = `${host} is not in ~/.ssh/known_hosts yet (its key: ${type} ${fp}). For safety the user must trust it once themselves: run "ssh ${port !== 22 ? `-p ${port} ` : ''}${user}@${host}" in a terminal, check the fingerprint and answer yes. Then retry. Tell the user this.`;
        return false;
      },
    });
  });
  s.alive = true;
  client.on('close', () => { s.alive = false; });
  client.on('error', () => { s.alive = false; });

  // What kind of machine is it?
  // `case … esac` only works in a POSIX shell: cmd.exe and PowerShell (Windows) fail on it, even when Git's
  // uname is installed there.
  const probe = await execRaw(s, 'case x in x) echo __NOLLAMA_SH__ ;; esac; uname -s 2>/dev/null; echo "~$HOME"; pwd; command -v bash >/dev/null 2>&1 && echo __NOLLAMA_BASH__', { timeoutMs: 15000 });
  if (probe.stdout.includes('__NOLLAMA_SH__')) {
    s.bash = probe.stdout.includes('__NOLLAMA_BASH__');
    const lines = probe.stdout.trim().split(/\r?\n/).filter((l) => !l.startsWith('__NOLLAMA_'));
    s.os = lines[0];
    s.home = (lines.find((l) => l.startsWith('~')) || '~').slice(1) || '/';
    s.cwd = lines[lines.length - 1] || s.home;
    const about = await execRaw(s, 'echo "$(whoami)@$(hostname)"; (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || sw_vers -productVersion 2>/dev/null || uname -r; echo "shell: $SHELL"; command -v sudo >/dev/null && (sudo -n true 2>/dev/null && echo "sudo: yes, without password" || echo "sudo: needs a password") || echo "sudo: not installed"', { timeoutMs: 15000 });
    s.about = about.stdout.trim();
  } else {
    s.windows = true;
    s.os = 'Windows';
    const r = await runInSession(s, '"$env:USERNAME@$env:COMPUTERNAME"; (Get-CimInstance Win32_OperatingSystem).Caption; "PowerShell $($PSVersionTable.PSVersion)"; $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); "administrator: $admin"; $env:USERPROFILE', { timeoutMs: 30000 });
    const lines = r.out.trim().split('\n').map((l) => l.trim()).filter(Boolean);
    s.home = lines[lines.length - 1] || '';
    s.cwd = s.cwd || s.home;
    s.about = lines.slice(0, -1).join('\n');
  }
  const base = rh ? rh.name : alias; // a role host's session is named after it ("kali")
  let name = base, n = 2;
  while (G.sessions.has(name) && G.sessions.get(name).alive) name = `${base}-${n++}`;
  s.name = name;
  G.sessions.set(name, s);
  return s;
}

function describe(s) {
  return `Session "${s.name}": ${s.user}@${s.host}${s.port !== 22 ? `:${s.port}` : ''} (${s.os}${s.windows ? ', commands run in PowerShell' : ''}), current folder ${s.cwd}`;
}

const ok = (s) => (s.alive ? s : null);

// ---------- tools ----------

module.exports = {
  systemPrompt(ctx) {
    const open = [...G.sessions.values()].filter(ok);
    const mine = roleHosts(ctx);
    const hosts = mine.length ? `\nThe user's machines for this role (connect with ssh_connect and the name): ${mine.map((h) => `${h.name} (${h.host})`).join('; ')}.` : '';
    if (!open.length) return `You can work on other computers over SSH with the ssh_* tools. Load the "remote-machines" skill first.${hosts}`;
    return `Open SSH sessions:\n${open.map((s) => `- ${describe(s)}`).join('\n')}${hosts}`;
  },

  tools: [
    {
      name: 'ssh_hosts',
      description: "List the user's SSH hosts: those set on this chat's role, those in ~/.ssh/config, and the sessions open now.",
      parameters: { type: 'object', properties: {} },
      run(_args, ctx) {
        const mine = roleHosts(ctx).map((h) => `- ${describeRoleHost(h)}`);
        const hosts = namedHosts().map((h) => {
          const c = hostConfig(h);
          return `- ${h}: ${c.user ? `${c.user}@` : ''}${c.hostname || h}${c.port ? `:${c.port}` : ''}`;
        });
        const open = [...G.sessions.values()].filter(ok).map((s) => `- ${describe(s)}`);
        return `${mine.length ? `Hosts for this role (use these first):\n${mine.join('\n')}\n\n` : ''}Hosts in ~/.ssh/config:\n${hosts.join('\n') || '(none)'}\n\nOpen sessions:\n${open.join('\n') || '(none)'}`;
      },
    },
    {
      name: 'ssh_connect',
      description: 'Open an SSH session to a computer: a host name set on this role or in ~/.ssh/config, or user@hostname[:port]. Uses this computer\'s SSH keys. Returns what kind of machine it is.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'Host alias from ~/.ssh/config, or user@hostname, or hostname:port.' },
          user: { type: 'string', description: 'User name, if not in host.' },
          port: { type: 'integer', description: 'Port, if not 22.' },
          key_file: { type: 'string', description: 'Path of the private key to log in with, if the user named one (e.g. C:/Users/me/.ssh/id_ed25519_server).' },
        },
        required: ['host'],
      },
      async run({ host, user, port, key_file }, ctx) {
        const s = await connect(ctx, host, { user, port, keyFile: key_file });
        if (s.reused) { s.reused = false; return `Already connected. ${describe(s)}\n${s.about || ''}`; }
        return `Connected. ${describe(s)}\n${s.about || ''}\n\nUse ssh_run for commands${s.windows ? ' (PowerShell syntax)' : ''}, ssh_read/ssh_write for files, ssh_terminal for interactive programs.`;
      },
    },
    {
      name: 'ssh_run',
      description: 'Run a command on the remote computer and get its output and exit code. Runs in the session\'s current folder; "cd" carries over to later commands (other environment changes do not). Linux/macOS: sh/bash syntax. Windows: PowerShell syntax. Not for interactive programs (use ssh_terminal).',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The command (several lines are fine).' },
          session: { type: 'string', description: 'Session name, if more than one is open.' },
          timeout_sec: { type: 'integer', description: 'Stop after this many seconds. Default 120, max 3600.' },
        },
        required: ['command'],
      },
      async run({ command, session, timeout_sec }, ctx) {
        const s = getSession(session);
        const limit = Math.min(3600, Math.max(5, Number(timeout_sec) || settings(ctx).timeoutSec));
        const started = Date.now();
        const r = await runInSession(s, String(command), { timeoutMs: limit * 1000, signal: ctx.signal });
        const max = settings(ctx).maxOutputChars;
        let text = r.out.trim() ? cap(r.out.trim(), max) : '';
        if (r.err.trim()) text += `${text ? '\n' : ''}[stderr]\n${cap(r.err.trim(), Math.floor(max / 2))}`;
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        const tail = r.timedOut
          ? `[stopped after ${limit} s. If it needs longer, give timeout_sec; if it is a server or never ends, start it in the background (nohup … &) or use ssh_terminal.]`
          : `[exit code ${r.code} after ${secs} s, folder now ${s.cwd}]`;
        const sudoHint = /sudo: (a password is required|a terminal is required)/.test(r.err) ? '\n[sudo needs a password here. Don\'t ask the user for it: tell them which command to run themselves, or that passwordless sudo would be needed.]' : '';
        return `${text || '(no output)'}\n${tail}${sudoHint}`;
      },
    },
    {
      name: 'ssh_read',
      description: 'Read a text file on the remote computer, with line numbers. For long files give start_line/end_line.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Remote path, absolute or relative to the session folder.' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
          session: { type: 'string' },
        },
        required: ['path'],
      },
      async run({ path: p, start_line, end_line, session }) {
        const s = getSession(session);
        const sf = await sftp(s);
        const rp = remotePath(s, p);
        const st = await sfCall(sf, 'stat', rp).catch((e) => { throw new Error(`Can't read ${rp}: ${e.message}`); });
        if (st.isDirectory()) {
          const list = await sfCall(sf, 'readdir', rp);
          return `${shown(s, rp)} is a folder:\n${list.map((e) => `${e.filename}${e.attrs.isDirectory() ? '/' : `  (${e.attrs.size} B)`}`).sort().slice(0, 300).join('\n')}`;
        }
        if (st.size > 5e6) throw new Error(`${rp} is ${Math.round(st.size / 1e6)} MB: too big to read. Use ssh_run with head/tail/grep (or Select-String on Windows).`);
        const buf = await sfCall(sf, 'readFile', rp);
        if (buf.subarray(0, 8000).includes(0)) throw new Error(`${rp} looks like a binary file. Use ssh_download to copy it here.`);
        const lines = buf.toString('utf8').split(/\r?\n/);
        const a = Math.max(1, Math.round(start_line || 1));
        const b = Math.min(lines.length, Math.round(end_line || a + 299), a + 299);
        const w = String(b).length;
        const body = lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(w)} | ${l.length > 400 ? l.slice(0, 400) + ' …' : l}`).join('\n');
        return `${shown(s, rp)}: ${lines.length} lines${a > 1 || b < lines.length ? `, showing ${a}-${b}` : ''}\n${body}${b < lines.length ? `\n… more: start_line ${b + 1}` : ''}`;
      },
    },
    {
      name: 'ssh_write',
      description: 'Write a text file on the remote computer (creates folders as needed; replaces the file if it exists). For a small change to a big file, prefer ssh_run with sed, or read it, then write it back whole.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Remote path, absolute or relative to the session folder.' },
          content: { type: 'string' },
          session: { type: 'string' },
        },
        required: ['path', 'content'],
      },
      async run({ path: p, content, session }) {
        const s = getSession(session);
        const sf = await sftp(s);
        const rp = remotePath(s, p);
        await sfMkdirp(sf, path.posix.dirname(rp));
        let existed = true;
        await sfCall(sf, 'stat', rp).catch(() => { existed = false; });
        await sfCall(sf, 'writeFile', rp, String(content ?? ''));
        return `${existed ? 'Replaced' : 'Created'} ${shown(s, rp)} (${Buffer.byteLength(String(content ?? ''))} bytes).`;
      },
    },
    {
      name: 'ssh_upload',
      description: 'Copy a file from this computer to the remote computer.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: { local_path: { type: 'string' }, remote_path: { type: 'string' }, session: { type: 'string' } },
        required: ['local_path', 'remote_path'],
      },
      async run({ local_path, remote_path, session }) {
        const s = getSession(session);
        const lp = path.resolve(expand(String(local_path).trim().replace(/^["']|["']$/g, '')));
        if (!fs.existsSync(lp) || !fs.statSync(lp).isFile()) throw new Error(`No local file ${lp}.`);
        const sf = await sftp(s);
        let rp = remotePath(s, remote_path);
        const st = await sfCall(sf, 'stat', rp).catch(() => null);
        if (st?.isDirectory() || /[\\/]$/.test(remote_path)) rp = `${rp.replace(/\/$/, '')}/${path.basename(lp)}`;
        await sfMkdirp(sf, path.posix.dirname(rp));
        await sfCall(sf, 'fastPut', lp, rp);
        return `Uploaded ${lp} -> ${shown(s, rp)} (${fs.statSync(lp).size} bytes).`;
      },
    },
    {
      name: 'ssh_download',
      description: 'Copy a file from the remote computer to this computer.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: { remote_path: { type: 'string' }, local_path: { type: 'string', description: 'Where to save it here. Default: your Downloads folder.' }, session: { type: 'string' } },
        required: ['remote_path'],
      },
      async run({ remote_path, local_path, session }) {
        const s = getSession(session);
        const sf = await sftp(s);
        const rp = remotePath(s, remote_path);
        const st = await sfCall(sf, 'stat', rp).catch((e) => { throw new Error(`Can't read ${rp}: ${e.message}`); });
        if (st.isDirectory()) throw new Error(`${rp} is a folder. Pack it first (tar -czf x.tgz … or Compress-Archive on Windows), then download the file.`);
        let lp = path.resolve(expand(String(local_path || path.join(os.homedir(), 'Downloads')).trim().replace(/^["']|["']$/g, '')));
        if (fs.existsSync(lp) && fs.statSync(lp).isDirectory()) lp = path.join(lp, path.posix.basename(rp));
        fs.mkdirSync(path.dirname(lp), { recursive: true });
        await sfCall(sf, 'fastGet', rp, lp);
        return `Downloaded ${shown(s, rp)} -> ${lp} (${fs.statSync(lp).size} bytes).`;
      },
    },
    {
      name: 'ssh_terminal',
      description: 'Use an interactive terminal on the remote computer, for programs that ask questions or need keys (installers, prompts, top, python REPL). Sends input, waits, and returns what appeared. Write keys as {enter}, {tab}, {up}, {ctrl+c}, {esc}. Example input: "python3{enter}". Send empty input to just read new output.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          input: { type: 'string', description: 'Text and keys to send, e.g. "y{enter}" or "{ctrl+c}".' },
          wait_sec: { type: 'number', description: 'How long to wait for output to settle. Default 2, max 60.' },
          session: { type: 'string' },
        },
      },
      async run({ input = '', wait_sec, session }, ctx) {
        const s = getSession(session);
        const fresh = !s.term?.alive;
        const term = await openTerminal(s);
        const start = term.buf.length;
        if (input) term.ch.write(keysToText(input));
        const max = Math.min(60, Math.max(0.3, Number(wait_sec) || 2)) * 1000;
        const t0 = Date.now();
        // Wait until output has been quiet for 0.6 s (or the time is up).
        await new Promise((resolve) => {
          const tick = () => {
            if (ctx.signal?.aborted || Date.now() - t0 >= max || (Date.now() - term.last > 600 && Date.now() - t0 > 400)) return resolve();
            setTimeout(tick, 150);
          };
          tick();
        });
        const out = stripAnsi(term.buf.slice(start)).replace(/\n{3,}/g, '\n\n').trim();
        return `${fresh ? '(new terminal opened)\n' : ''}${cap(out, settings(ctx).maxOutputChars) || '(no new output)'}${term.alive ? '' : '\n[the terminal has closed]'}`;
      },
    },
    {
      name: 'ssh_disconnect',
      description: 'Close an SSH session.',
      parameters: { type: 'object', properties: { session: { type: 'string' } } },
      run({ session }) {
        const s = getSession(session);
        try { s.client.end(); } catch {}
        s.alive = false;
        G.sessions.delete(s.name);
        return `Closed session "${s.name}".`;
      },
    },
  ],
};
