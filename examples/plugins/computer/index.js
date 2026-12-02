// computer: lets the model see your screen and use your mouse and keyboard (Windows).
//
// How it stays under your control:
//  - Every tool has confirm: true. The first call in a chat asks you; choose "Allow all for this chat"
//    to stop being asked for the rest of that chat. A new chat asks again.
//  - Ctrl+Alt+Esc (from any app) stops the chat immediately.
//  - Failsafe: push the mouse into the top-left corner of your desktop and every input action is refused
//    and the chat stops.
//  - The Nollama window is minimized while the model works (so it isn't in the screenshots) and comes back
//    when the reply finishes or when it needs your approval.
//
// Screenshots go to whatever model the chat uses. With Ollama that stays on your PC; with a cloud
// provider your screen is uploaded to it.
const { spawn } = require('child_process');
const readline = require('readline');
const path = require('path');

const HELPER = path.join(__dirname, 'helper', 'helper.ps1');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULTS = {
  maxWidth: 1280,          // screenshots are scaled down to this width
  quality: 70,             // JPEG quality
  grid: true,              // draw a labelled 100 px grid to help the model aim
  settleMs: 700,           // wait after an action before the automatic screenshot
  screenshotAfter: true,   // return a fresh screenshot after every action
  minimizeNollama: true,   // get the Nollama window out of the way while working
};

// ---------------- helper process ----------------
class Helper {
  constructor(log) { this.log = log; this.proc = null; this.ready = null; this.waiters = []; this.queue = Promise.resolve(); }

  start() {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER], { windowsHide: true });
      this.proc = p;
      let stderr = '';
      p.stderr.on('data', (d) => { stderr += d; this.log.warn(String(d).trim()); });
      p.on('exit', (code) => {
        if (this.proc === p) { this.proc = null; this.ready = null; }
        const err = new Error(`Desktop helper exited (code ${code}). ${stderr.trim().slice(-500)}`);
        for (const w of this.waiters.splice(0)) w.reject(err);
        reject(err);
      });
      p.on('error', (e) => { this.ready = null; reject(e); });
      readline.createInterface({ input: p.stdout }).on('line', (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return this.log.warn('helper: ' + line.slice(0, 200)); }
        if (msg.ready) return resolve();
        const w = this.waiters.shift();
        if (!w) return;
        msg.ok ? w.resolve(msg.result) : w.reject(new Error(msg.error));
      });
    });
    return this.ready;
  }

  // Requests run one at a time, in order.
  call(cmd, args = {}, timeoutMs = 20000) {
    const run = async () => {
      await this.start();
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w.resolve !== res);
          this.kill(); // a stuck helper would block everything after it
          reject(new Error(`Desktop helper timed out on "${cmd}"`));
        }, timeoutMs);
        const res = (v) => { clearTimeout(t); resolve(v); };
        this.waiters.push({ resolve: res, reject: (e) => { clearTimeout(t); reject(e); } });
        this.proc.stdin.write(JSON.stringify({ id: Date.now(), cmd, args }) + '\n');
      });
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  kill() {
    const p = this.proc;
    this.proc = null;
    this.ready = null;
    try { p?.kill(); } catch {}
  }
}

// ---------------- state ----------------
let helper = null;
let lastShot = null;      // { left, top, scale, width, height, monitor, sticky }
let lastElements = [];    // UI elements from list_ui_elements, physical coordinates
let minimizedByUs = false;

const settingsOf = (ctx) => ({ ...DEFAULTS, ...(ctx.settings || {}) });

// Plugins hot-reload but the app's core doesn't. An app started before this plugin existed can't pass
// screenshots to the model, so say so plainly instead of failing in a confusing way.
function requireHost(ctx) {
  if (!ctx.app || typeof ctx.app.isMinimized !== 'function') {
    throw new Error('Nollama needs a restart: this plugin is newer than the running app. Close Nollama completely and open it again (start.bat), then retry. Tell the user this.');
  }
}

async function outOfTheWay(ctx) {
  requireHost(ctx);
  // Only during a chat (not when testing from the Extensions page).
  if (!ctx.chatId || !settingsOf(ctx).minimizeNollama || ctx.app.isMinimized()) return;
  ctx.app.minimize();
  minimizedByUs = true;
  await sleep(450);
}

async function shoot(ctx, monitor) {
  const s = settingsOf(ctx);
  await outOfTheWay(ctx);
  const r = await helper.call('screenshot', { maxWidth: s.maxWidth, quality: s.quality, grid: s.grid, monitor: monitor || 0 });
  lastShot = { left: r.screenLeft, top: r.screenTop, scale: r.scale, width: r.width, height: r.height, monitor: r.monitor, sticky: !!monitor };
  const fg = r.foreground ? ` Active window: "${r.foreground.title}" (${r.foreground.process}).` : '';
  const content =
    `Screenshot of monitor ${r.monitor} of ${r.monitors}${r.primary ? ' (primary)' : ''}, ${r.width}x${r.height} px. ` +
    `Mouse coordinates are pixels in this image${s.grid ? ' (magenta grid lines every 100 px, labelled at the edges)' : ''}. ` +
    `The red circle is the mouse pointer.${fg}`;
  return { content, images: [r.image] };
}

// Screenshot pixel -> physical screen pixel.
function toScreen(x, y) {
  if (!lastShot) throw new Error('Take a screenshot first: coordinates are pixels in the latest screenshot.');
  x = Number(x); y = Number(y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('x and y must be numbers');
  if (x < 0 || y < 0 || x >= lastShot.width || y >= lastShot.height) {
    throw new Error(`(${x}, ${y}) is outside the latest screenshot (${lastShot.width}x${lastShot.height}).`);
  }
  return { x: Math.round(lastShot.left + x / lastShot.scale), y: Math.round(lastShot.top + y / lastShot.scale) };
}

// Physical screen pixel -> latest screenshot pixel, or null when it's on another monitor.
function toImage(x, y) {
  if (!lastShot) return null;
  const ix = Math.round((x - lastShot.left) * lastShot.scale), iy = Math.round((y - lastShot.top) * lastShot.scale);
  return ix >= 0 && iy >= 0 && ix < lastShot.width && iy < lastShot.height ? { x: ix, y: iy } : null;
}

// Run an input action, then (by default) return a fresh screenshot so the model can check the result.
async function act(ctx, summary, fn) {
  await outOfTheWay(ctx);
  try {
    await fn();
  } catch (e) {
    if (/FAILSAFE/.test(e.message)) {
      ctx.app.restore();
      ctx.stop?.();
    }
    throw e;
  }
  const s = settingsOf(ctx);
  if (!s.screenshotAfter) return summary;
  await sleep(s.settleMs);
  const shot = await shoot(ctx, lastShot?.sticky ? lastShot.monitor : 0);
  return { content: `${summary}\n\nAfter the action: ${shot.content}`, images: shot.images };
}

const P = (properties, required = []) => ({ type: 'object', properties, required });

module.exports = {
  activate(ctx) {
    if (process.platform !== 'win32') throw new Error('The computer plugin only works on Windows for now.');
    helper = new Helper(ctx);
    lastShot = null;
    lastElements = [];
  },

  deactivate() {
    helper?.kill();
    helper = null;
  },

  systemPrompt:
    'You can use this Windows PC like a person: see the screen with `screenshot`, then use the mouse and keyboard tools. ' +
    'Work in small steps and check the screenshot returned after every action before the next one. ' +
    'Prefer, in this order: keyboard shortcuts (`keyboard_press`), `focus_window` to switch apps, `list_ui_elements` + `click_ui_element` for buttons and fields, and only then `mouse_click` with coordinates from the latest screenshot. ' +
    'Never enter passwords or payment details, and stop and ask the user before deleting things, sending messages or buying anything.',

  hooks: {
    // Bring Nollama back when the reply is finished.
    afterRun(_chat, ctx) {
      if (minimizedByUs) { minimizedByUs = false; ctx.app.restore(); }
    },
  },

  tools: [
    {
      name: 'screenshot',
      confirm: true,
      description: 'See the screen. Returns an image of one monitor; by default the one showing the active window. Take one before using the mouse, since mouse coordinates are pixels in the latest screenshot.',
      parameters: P({ monitor: { type: 'integer', description: 'Monitor number (1 = leftmost). Omit for the monitor with the active window.' } }),
      run: ({ monitor }, ctx) => shoot(ctx, monitor),
    },
    {
      name: 'mouse_click',
      confirm: true,
      description: 'Click at a point in the latest screenshot (x, y are image pixels, use the grid labels to aim). Returns a new screenshot.',
      parameters: P({
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Default left' },
        clicks: { type: 'integer', description: '1 (default), 2 = double-click, 3 = triple-click' },
      }, ['x', 'y']),
      run({ x, y, button = 'left', clicks = 1 }, ctx) {
        const p = toScreen(x, y);
        return act(ctx, `${clicks > 1 ? `${clicks}x ` : ''}${button}-clicked at (${x}, ${y}).`, () => helper.call('click', { x: p.x, y: p.y, button, count: clicks }));
      },
    },
    {
      name: 'mouse_drag',
      confirm: true,
      description: 'Press the mouse button at one point and release it at another (drag and drop, selecting text, moving sliders). Points are pixels in the latest screenshot.',
      parameters: P({ from_x: { type: 'number' }, from_y: { type: 'number' }, to_x: { type: 'number' }, to_y: { type: 'number' } }, ['from_x', 'from_y', 'to_x', 'to_y']),
      run({ from_x, from_y, to_x, to_y }, ctx) {
        const a = toScreen(from_x, from_y), b = toScreen(to_x, to_y);
        return act(ctx, `Dragged from (${from_x}, ${from_y}) to (${to_x}, ${to_y}).`, () => helper.call('drag', { x1: a.x, y1: a.y, x2: b.x, y2: b.y }));
      },
    },
    {
      name: 'mouse_scroll',
      confirm: true,
      description: 'Scroll with the mouse wheel, optionally over a point in the latest screenshot.',
      parameters: P({
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', description: 'Wheel notches, default 5' },
        x: { type: 'number', description: 'Optional point to scroll over' },
        y: { type: 'number' },
      }, ['direction']),
      run({ direction, amount = 5, x, y }, ctx) {
        const args = { amount: ['up', 'left'].includes(direction) ? -Math.abs(amount) : Math.abs(amount), horizontal: ['left', 'right'].includes(direction) };
        if (x != null && y != null) Object.assign(args, toScreen(x, y));
        return act(ctx, `Scrolled ${direction} ${Math.abs(amount)} notches.`, () => helper.call('scroll', args));
      },
    },
    {
      name: 'keyboard_type',
      confirm: true,
      description: 'Type text into whatever has keyboard focus, as if typed on the keyboard. Click the field first (click_ui_element or mouse_click) so the text goes to the right place.',
      parameters: P({ text: { type: 'string' }, press_enter: { type: 'boolean', description: 'Press Enter afterwards' } }, ['text']),
      run({ text, press_enter }, ctx) {
        text = String(text ?? '');
        if (text.length > 5000) throw new Error('Text is too long (max 5000 characters per call)');
        return act(ctx, `Typed ${text.length} characters${press_enter ? ' and pressed Enter' : ''}.`, async () => {
          await helper.call('type', { text }, 20000 + text.length * 20);
          if (press_enter) await helper.call('keys', { combo: 'enter' });
        });
      },
    },
    {
      name: 'keyboard_press',
      confirm: true,
      description: 'Press keys or shortcuts. One combo like "ctrl+s", "alt+tab", "win+r", "enter", "esc", "f5", or several separated by commas: "ctrl+a, delete".',
      parameters: P({ keys: { type: 'string' }, repeat: { type: 'integer', description: 'Press the whole sequence this many times (default 1, max 50)' } }, ['keys']),
      run({ keys, repeat = 1 }, ctx) {
        const combos = String(keys || '').split(',').map((k) => k.trim().replace(/\s+/g, '')).filter(Boolean);
        if (!combos.length) throw new Error('No keys given');
        const times = Math.max(1, Math.min(50, repeat));
        return act(ctx, `Pressed ${combos.join(', ')}${times > 1 ? ` ${times} times` : ''}.`, async () => {
          for (let i = 0; i < times; i++) for (const combo of combos) { await helper.call('keys', { combo }); await sleep(60); }
        });
      },
    },
    {
      name: 'list_windows',
      confirm: true,
      description: 'List the open app windows (title, program, monitor position, which one is active).',
      parameters: P({}),
      async run(_args, ctx) {
        requireHost(ctx);
        const list = await helper.call('windows');
        return list.map((w) => `- "${w.title}" (${w.process})${w.foreground ? ' [active]' : ''}${w.minimized ? ' [minimized]' : ''}`).join('\n') || 'No windows.';
      },
    },
    {
      name: 'focus_window',
      confirm: true,
      description: 'Bring a window to the front by (part of) its title or program name, e.g. "Notepad" or "chrome". Returns a screenshot of it.',
      parameters: P({ title: { type: 'string' } }, ['title']),
      async run({ title }, ctx) {
        const q = String(title || '').toLowerCase();
        const list = (await helper.call('windows')).filter((w) => !/^Nollama$/.test(w.title));
        const match = list.find((w) => w.title.toLowerCase() === q)
          || list.find((w) => w.title.toLowerCase().includes(q))
          || list.find((w) => w.process.toLowerCase() === q || w.process.toLowerCase().includes(q));
        if (!match) throw new Error(`No window matches "${title}". Open windows:\n${list.map((w) => `- "${w.title}" (${w.process})`).join('\n')}`);
        let focused = true;
        const result = await act(ctx, `Focused "${match.title}" (${match.process}).`, async () => {
          if (lastShot) lastShot.sticky = false; // follow the window to its monitor
          focused = (await helper.call('focus', { hwnd: match.hwnd })).focused;
        });
        if (!focused) {
          const note = '\nWindows may not have brought it fully to the front; check the screenshot.';
          if (typeof result === 'string') return result + note;
          result.content += note;
        }
        return result;
      },
    },
    {
      name: 'list_ui_elements',
      confirm: true,
      description: 'List the buttons, fields, links, menu items and tabs in the active window, numbered, using Windows accessibility info. More reliable than guessing coordinates: then use click_ui_element with the number.',
      parameters: P({ filter: { type: 'string', description: 'Only show elements whose name or type contains this text' } }),
      async run({ filter }, ctx) {
        await outOfTheWay(ctx);
        const r = await helper.call('uia', { max: 200 }, 45000);
        const seen = new Set();
        lastElements = r.elements
          .filter((e) => { const k = `${e.type}|${e.name}|${e.x}|${e.y}|${e.width}|${e.height}`; return !seen.has(k) && seen.add(k); })
          .map((e) => ({ ...e, cx: Math.round(e.x + e.width / 2), cy: Math.round(e.y + e.height / 2) }));
        const f = String(filter || '').toLowerCase();
        const lines = [];
        lastElements.forEach((e, i) => {
          if (f && !`${e.type} ${e.name}`.toLowerCase().includes(f)) return;
          const at = toImage(e.cx, e.cy);
          lines.push(`#${i + 1} ${e.type} "${e.name}"${e.enabled ? '' : ' (disabled)'} ${at ? `at (${at.x}, ${at.y})` : '(not on the latest screenshot)'}`);
        });
        const head = `Window "${r.window?.title}" (${r.window?.process}): ${lines.length} element(s)${r.total > lastElements.length ? ` (first ${lastElements.length} of ${r.total})` : ''}.`;
        return `${head}\n${lines.join('\n') || 'Nothing matched. Try without a filter, or use a screenshot.'}`;
      },
    },
    {
      name: 'click_ui_element',
      confirm: true,
      description: 'Click an element by its number from the latest list_ui_elements. Returns a new screenshot.',
      parameters: P({
        id: { type: 'integer' },
        button: { type: 'string', enum: ['left', 'right'] },
        clicks: { type: 'integer', description: '2 = double-click' },
      }, ['id']),
      run({ id, button = 'left', clicks = 1 }, ctx) {
        const e = lastElements[Number(id) - 1];
        if (!e) throw new Error(`No element #${id}. Call list_ui_elements first (the numbers change every time).`);
        return act(ctx, `Clicked #${id} ${e.type} "${e.name}".`, () => helper.call('click', { x: e.cx, y: e.cy, button, count: clicks }));
      },
    },
    {
      name: 'wait',
      confirm: true,
      description: 'Wait for something to finish loading, then take a screenshot.',
      parameters: P({ seconds: { type: 'number', description: '1 to 30' } }, ['seconds']),
      async run({ seconds }, ctx) {
        const s = Math.max(0.5, Math.min(30, Number(seconds) || 1));
        await sleep(s * 1000);
        const shot = await shoot(ctx, lastShot?.sticky ? lastShot.monitor : 0);
        return { content: `Waited ${s} s. ${shot.content}`, images: shot.images };
      },
    },
  ],
};
