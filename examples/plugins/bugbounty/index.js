// Bug bounty / lab companion.
//
// - Engagements: a named job (a TryHackMe room, a HackerOne program) with in-scope and out-of-scope targets
//   and rules. Creating or changing one always asks the user (confirm), so the model can't widen its own scope.
// - Scope guard: a beforeToolCall hook reads the targets (IPs, CIDRs, hostnames, URLs) in every command sent
//   to a shell (ssh_run, ssh_terminal, code_run, run_command) and refuses the call if one is out of scope, or
//   if an attack tool is pointed at a target while no engagement is active.
// - Playbook: the user's own techniques as Markdown files (~/.nollama/data/bugbounty/playbook), searchable.
// - Findings: a log per engagement, to write reports from.
const fs = require('fs');
const path = require('path');

let dir = null; // ~/.nollama/data/bugbounty
const file = (...p) => path.join(dir, ...p);
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const state = () => readJson(file('engagements.json'), { active: null, list: {} });
const saveState = (s) => fs.writeFileSync(file('engagements.json'), JSON.stringify(s, null, 2));
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'item';
const active = () => { const s = state(); return s.active ? s.list[s.active] : null; };

// ---------- targets and scope ----------

const TLDS = new Set(('com net org io thm htb local lan internal intranet corp gov edu mil int co uk us de fr nl ca au jp cn ru br in it es se no fi dk pl ch at be ' +
  'app dev ai me info biz xyz cloud tech online site store shop live tv cc ly gg vc to ws la ninja pro global group page link click blog news one zone').split(' '));
const FILE_EXT = new Set(('txt py sh xml json html htm php asp aspx jsp js css md gz tgz bz2 xz zip tar rar 7z conf cfg log nse lst csv pem key crt cer der ' +
  'c cpp h out nmap gnmap rb pl go rs java class jar war exe dll ps1 bat cmd yml yaml ini db sqlite bak old swp jpg png gif svg pdf doc docx xls xlsx ovpn so deb rpm apk ' +
  'hash hashes john pot service socket timer list sum sig asc').split(' '));
// Package and tool sources a hacking box talks to all the time: never treated as targets.
const SAFE_DOMAINS = ['github.com', 'githubusercontent.com', 'gitlab.com', 'bitbucket.org', 'kali.org', 'debian.org', 'ubuntu.com', 'pypi.org', 'pythonhosted.org',
  'npmjs.org', 'npmjs.com', 'yarnpkg.com', 'golang.org', 'go.dev', 'rubygems.org', 'docker.io', 'docker.com', 'crates.io', 'rust-lang.org', 'exploit-db.com',
  'offsec.com', 'portswigger.net', 'tryhackme.com', 'hackthebox.com', 'hackerone.com', 'bugcrowd.com', 'nist.gov', 'mitre.org', 'cve.org', 'owasp.org',
  'sourceforge.net', 'metasploit.com', 'rapid7.com', 'projectdiscovery.io', 'snapcraft.io', 'microsoft.com'];
// Commands that touch a target. With no engagement active, these may not name one.
const ATTACK = /\b(nmap|masscan|rustscan|naabu|gobuster|ffuf|feroxbuster|dirb|dirsearch|wfuzz|nikto|sqlmap|hydra|medusa|patator|wpscan|joomscan|nuclei|whatweb|wafw00f|enum4linux(?:-ng)?|smbclient|smbmap|crackmapexec|netexec|nxc|rpcclient|ldapsearch|kerbrute|impacket-\w+|evil-winrm|msfconsole|msfvenom|curl|wget|nc|ncat|netcat|socat|ssh|sftp|scp|ftp|telnet|xfreerdp|rdesktop|subfinder|amass|assetfinder|httpx|katana|gau|waybackurls|dnsrecon|dnsenum|fierce|dig|host|nslookup|whois|ping|fping|traceroute|responder|snmpwalk|onesixtyone|showmount|mysql|psql|redis-cli|mongo|sslscan|testssl(?:\.sh)?|arjun|dalfox|xsstrike|commix|burpsuite)\b/i;

const ipToInt = (ip) => ip.split('.').reduce((a, o) => a * 256 + Number(o), 0);
const isIp = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) && s.split('.').every((o) => Number(o) <= 255);
const inCidr = (ip, cidr) => {
  const [base, bits] = cidr.split('/');
  if (!isIp(base)) return false;
  const n = Number(bits);
  const mask = n === 0 ? 0 : (0xffffffff << (32 - n)) >>> 0;
  return ((ipToInt(ip) & mask) >>> 0) === ((ipToInt(base) & mask) >>> 0);
};
const localIp = (ip) => /^(127\.|0\.0\.0\.0$|169\.254\.)/.test(ip) || ip === '255.255.255.255';

// Pull the IPs / CIDRs / hostnames out of a command.
function extractTargets(text) {
  const out = new Set();
  const t = String(text);
  for (const m of t.matchAll(/\b((?:\d{1,3}\.){3}\d{1,3})(\/\d{1,2})?\b/g)) if (isIp(m[1]) && !localIp(m[1])) out.add(m[1] + (m[2] || ''));
  for (const m of t.matchAll(/\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24}))\b/gi)) {
    const host = m[1].toLowerCase(), tld = m[2].toLowerCase();
    if (FILE_EXT.has(tld)) continue; // script.py, scan.nmap, rockyou.txt
    if (!TLDS.has(tld) && tld.length !== 2) continue;
    if (host === 'localhost' || /^\d/.test(tld)) continue;
    out.add(host);
  }
  return [...out];
}

function isSafe(target, extraSafe = []) {
  if (extraSafe.includes(target)) return true;
  if (isIp(target)) return false;
  return SAFE_DOMAINS.some((d) => target === d || target.endsWith(`.${d}`));
}

// Does one scope entry cover a target? Entries: IP, CIDR, host, *.domain (subdomains only), URL.
function entryCovers(entry, target) {
  let e = String(entry).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, (m) => (/^\/\d{1,2}$/.test(m) ? m : ''));
  if (!e) return false;
  const [tip, tbits] = target.split('/');
  if (isIp(tip)) {
    if (e.includes('/') && isIp(e.split('/')[0])) {
      if (!tbits) return inCidr(tip, e);
      // A CIDR target is covered if its whole range is inside the entry.
      return Number(tbits) >= Number(e.split('/')[1]) && inCidr(tip, e);
    }
    return !tbits && e === tip;
  }
  if (e.startsWith('*.')) return target.endsWith(e.slice(1));
  return target === e;
}

function scopeCheck(eng, target) {
  const t = String(target).trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[:/?#].*$/, (m) => (/^\/\d{1,2}$/.test(m) ? m : ''));
  if (!t) return { ok: false, why: 'empty target' };
  const out = (eng.outOfScope || []).find((e) => entryCovers(e, t));
  if (out) return { ok: false, target: t, why: `out of scope (listed: ${out})` };
  const inn = (eng.inScope || []).find((e) => entryCovers(e, t));
  if (inn) return { ok: true, target: t, why: `in scope (covered by ${inn})` };
  return { ok: false, target: t, why: 'not listed in scope' };
}

// Hosts of open SSH sessions (the user's own boxes, e.g. Kali) are never targets.
const ownHosts = () => [...(globalThis.__nollamaSsh?.sessions?.values() || [])].map((s) => String(s.host).toLowerCase());

// ---------- playbook ----------

function playbookEntries() {
  const d = file('playbook');
  return fs.readdirSync(d).filter((f) => f.endsWith('.md')).map((f) => {
    const text = fs.readFileSync(path.join(d, f), 'utf8');
    const title = (text.match(/^#\s+(.+)$/m) || [])[1] || f.replace(/\.md$/, '');
    const tags = ((text.match(/^tags:\s*(.+)$/im) || [])[1] || '').toLowerCase();
    return { file: path.join(d, f), title, tags, text };
  });
}

// ---------- plugin ----------

module.exports = {
  activate(ctx) {
    dir = ctx.dataDir;
    for (const d of ['playbook', 'findings']) fs.mkdirSync(file(d), { recursive: true });
  },

  systemPrompt() {
    const eng = active();
    let n = 0;
    try { n = fs.readdirSync(file('playbook')).filter((f) => f.endsWith('.md')).length; } catch {}
    const scope = eng
      ? `Active engagement: "${eng.name}" (${eng.platform || 'unspecified'}). In scope: ${(eng.inScope || []).join(', ') || 'nothing yet'}.${(eng.outOfScope || []).length ? ` Out of scope: ${eng.outOfScope.join(', ')}.` : ''}${eng.rules ? ` Rules: ${eng.rules}` : ''}`
      : 'No engagement is active: before running any tool against a target, set one up with engagement_set.';
    return `You are the user's hacking companion (labs like TryHackMe, and bug bounties). For this work, load the "bugbounty-companion" skill. ${scope} The user's playbook has ${n} saved technique(s): search it with playbook_search before answering "how do I…" questions. Commands that name targets outside the active scope are refused automatically.`;
  },

  hooks: {
    // The scope guard. Runs before every tool call, whichever toolbox is loaded.
    beforeToolCall(call, ctx) {
      const field = { ssh_run: 'command', ssh_terminal: 'input', code_run: 'command', run_command: 'command' }[call?.name];
      if (!field || !dir) return undefined;
      const text = String(call.args?.[field] || '');
      if (!text) return undefined;
      // Your own boxes: open SSH sessions, and the hosts set on the chat's role (e.g. your Kali).
      const roleBoxes = (ctx?.role?.hosts || []).map((h) => String(h.host || '').replace(/^.*@/, '').replace(/:\d+$/, '').toLowerCase()).filter(Boolean);
      const mine = [...ownHosts(), ...roleBoxes];
      const targets = extractTargets(text).filter((t) => !isSafe(t, mine));
      if (!targets.length) return undefined;
      const eng = active();
      if (!eng) {
        if (!ATTACK.test(text)) return undefined;
        return { ...call, block: `no engagement is active, so nothing is approved as a target (this command names ${targets.join(', ')}). Ask the user which room or program this is for and what is in scope, then call engagement_set: the user approves it.` };
      }
      const bad = targets.map((t) => scopeCheck(eng, t)).filter((r) => !r.ok);
      if (!bad.length) return undefined;
      return { ...call, block: `${bad.map((r) => `${r.target} (${r.why})`).join('; ')}. The active engagement is "${eng.name}", in scope: ${(eng.inScope || []).join(', ') || 'nothing'}. Do not look for a way around this. Tell the user; if the target really is in scope, they can approve adding it with engagement_set.` };
    },
  },

  tools: [
    {
      name: 'engagement_set',
      description: 'Create or update an engagement (a TryHackMe/HTB room or a bug bounty program) and make it active: its in-scope targets, out-of-scope targets and rules. The user approves every change. Scope entries: IPs, CIDRs (10.10.0.0/16), hostnames, *.domain.com (subdomains only), URLs.',
      confirm: true,
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Short name, e.g. "thm-blue" or "h1-acme".' },
          platform: { type: 'string', description: 'tryhackme, hackthebox, hackerone, bugcrowd, other.' },
          in_scope: { type: 'array', items: { type: 'string' }, description: 'Targets you may test. Replaces the list if given.' },
          add_in_scope: { type: 'array', items: { type: 'string' }, description: 'Targets to add to the current list.' },
          out_of_scope: { type: 'array', items: { type: 'string' }, description: 'Targets that must not be touched (win over in_scope).' },
          rules: { type: 'string', description: 'Program rules: rate limits, banned techniques, required headers, test accounts…' },
        },
        required: ['name'],
      },
      run({ name, platform, in_scope, add_in_scope, out_of_scope, rules }) {
        const s = state();
        const key = slug(name);
        const e = s.list[key] || { name: key, created: new Date().toISOString(), inScope: [], outOfScope: [] };
        if (platform) e.platform = platform;
        if (Array.isArray(in_scope)) e.inScope = in_scope.map(String);
        if (Array.isArray(add_in_scope)) e.inScope = [...new Set([...e.inScope, ...add_in_scope.map(String)])];
        if (Array.isArray(out_of_scope)) e.outOfScope = out_of_scope.map(String);
        if (rules != null) e.rules = String(rules);
        e.updated = new Date().toISOString();
        s.list[key] = e;
        s.active = key;
        saveState(s);
        fs.mkdirSync(file('findings'), { recursive: true });
        return `Engagement "${key}" is active. In scope: ${e.inScope.join(', ') || '(nothing yet)'}. Out of scope: ${e.outOfScope.join(', ') || '(none)'}.${e.rules ? ` Rules: ${e.rules}` : ''}\nOn the Kali box, keep its files in ~/engagements/${key}/.`;
      },
    },
    {
      name: 'engagement_use',
      description: 'Switch to another saved engagement, or "none" to have no active engagement.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      run({ name }) {
        const s = state();
        if (/^(none|off|stop)$/i.test(name)) { s.active = null; saveState(s); return 'No engagement is active now.'; }
        const key = slug(name);
        if (!s.list[key]) return `No engagement "${key}". Saved: ${Object.keys(s.list).join(', ') || 'none'}.`;
        s.active = key; saveState(s);
        const e = s.list[key];
        return `Engagement "${key}" is active. In scope: ${e.inScope.join(', ') || '(nothing)'}.`;
      },
    },
    {
      name: 'engagement_show',
      description: 'Show the active engagement (or a named one) with its scope and rules, and list all saved engagements.',
      parameters: { type: 'object', properties: { name: { type: 'string' } } },
      run({ name }) {
        const s = state();
        const key = name ? slug(name) : s.active;
        const e = key && s.list[key];
        const all = Object.keys(s.list);
        return `${e ? `Engagement "${key}"${key === s.active ? ' (active)' : ''} — ${e.platform || 'platform not set'}\nIn scope: ${e.inScope.join(', ') || '(nothing)'}\nOut of scope: ${e.outOfScope.join(', ') || '(none)'}\nRules: ${e.rules || '(none recorded)'}` : 'No engagement is active.'}\n\nSaved engagements: ${all.join(', ') || 'none'}`;
      },
    },
    {
      name: 'scope_check',
      description: 'Check whether targets (IPs, CIDRs, hostnames, URLs) are in scope for the active engagement. Check before testing anything new.',
      parameters: { type: 'object', properties: { targets: { type: 'array', items: { type: 'string' } } }, required: ['targets'] },
      run({ targets }) {
        const eng = active();
        if (!eng) return 'No engagement is active, so nothing is in scope. Set one up with engagement_set.';
        return [].concat(targets).map((t) => { const r = scopeCheck(eng, t); return `${r.ok ? 'IN SCOPE ' : 'NOT IN SCOPE'}  ${t}: ${r.why}`; }).join('\n');
      },
    },
    {
      name: 'playbook_save',
      description: "Save a technique to the user's playbook so it can be found later: what it's for, the exact commands (with placeholders like <IP>), and notes. Use when the user says to remember/save something, or after something worked.",
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What it does, e.g. "SMB share enumeration".' },
          tags: { type: 'string', description: 'Comma-separated: e.g. "smb, enum, windows".' },
          when: { type: 'string', description: 'When to use it.' },
          commands: { type: 'string', description: 'The commands, one per line, with placeholders like <IP>, <PORT>, <WORDLIST>.' },
          notes: { type: 'string', description: 'Tips, gotchas, what the output means, where it came from (room name).' },
        },
        required: ['title', 'commands'],
      },
      run({ title, tags = '', when = '', commands, notes = '' }) {
        const f = file('playbook', `${slug(title)}.md`);
        const existed = fs.existsSync(f);
        const md = `# ${title}\ntags: ${tags}\nsaved: ${new Date().toISOString().slice(0, 10)}\n\n${when ? `**When:** ${when}\n\n` : ''}## Commands\n\`\`\`bash\n${String(commands).trim()}\n\`\`\`\n${notes ? `\n## Notes\n${String(notes).trim()}\n` : ''}`;
        fs.writeFileSync(f, md);
        return `${existed ? 'Updated' : 'Saved'} "${title}" in the playbook (${f}).`;
      },
    },
    {
      name: 'playbook_search',
      description: "Search the user's playbook of saved techniques. Give words like \"smb enum\" or \"reverse shell php\". Empty query lists everything.",
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
      run({ query = '' }) {
        const all = playbookEntries();
        if (!all.length) return 'The playbook is empty. Save techniques with playbook_save.';
        const words = String(query).toLowerCase().split(/[\s,]+/).filter((w) => w.length > 1);
        if (!words.length) return `Playbook (${all.length}):\n${all.map((e) => `- ${e.title}${e.tags ? ` [${e.tags}]` : ''}`).join('\n')}`;
        const scored = all.map((e) => ({ e, s: words.reduce((a, w) => a + (e.title.toLowerCase().includes(w) ? 3 : 0) + (e.tags.includes(w) ? 2 : 0) + (e.text.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0).sort((a, b) => b.s - a.s);
        if (!scored.length) return `Nothing in the playbook matches "${query}". Titles: ${all.map((e) => e.title).join('; ')}`;
        return scored.slice(0, 3).map((x) => x.e.text.trim()).join('\n\n---\n\n').slice(0, 6000) + (scored.length > 3 ? `\n\nAlso matching: ${scored.slice(3, 10).map((x) => x.e.title).join('; ')}` : '');
      },
    },
    {
      name: 'finding_log',
      description: 'Record a finding for the active engagement (a vulnerability, a flag, a credential, an interesting result) with evidence, so it can be reported later.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          target: { type: 'string', description: 'Affected host / URL / endpoint.' },
          severity: { type: 'string', description: 'info, low, medium, high, critical (bug bounty) — or "flag" for a lab.' },
          details: { type: 'string', description: 'What it is and how it was found: steps to reproduce.' },
          evidence: { type: 'string', description: 'Commands and the output that prove it (trim to the important part).' },
        },
        required: ['title', 'details'],
      },
      run({ title, target = '', severity = '', details, evidence = '' }) {
        const eng = active();
        const name = eng ? eng.name : 'no-engagement';
        const f = file('findings', `${name}.md`);
        const entry = `\n## ${title}\n- **When:** ${new Date().toISOString().replace('T', ' ').slice(0, 16)}\n${target ? `- **Target:** ${target}\n` : ''}${severity ? `- **Severity:** ${severity}\n` : ''}\n${String(details).trim()}\n${evidence ? `\n\`\`\`\n${String(evidence).trim().slice(0, 4000)}\n\`\`\`\n` : ''}`;
        if (!fs.existsSync(f)) fs.writeFileSync(f, `# Findings: ${name}\n`);
        fs.appendFileSync(f, entry);
        return `Logged "${title}" for ${name} (${f}).`;
      },
    },
    {
      name: 'findings_show',
      description: 'Show the findings logged for the active engagement (or a named one), e.g. to write a report.',
      parameters: { type: 'object', properties: { name: { type: 'string' } } },
      run({ name }) {
        const key = name ? slug(name) : active()?.name || 'no-engagement';
        const f = file('findings', `${key}.md`);
        return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').slice(0, 12000) : `No findings logged for "${key}" yet.`;
      },
    },
  ],

  // Exposed for tests.
  _internal: { extractTargets, scopeCheck, isSafe },
};
