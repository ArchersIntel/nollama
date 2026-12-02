// Read PDFs visually: render pages and zoomed-in parts of pages as images for a vision model,
// and read the PDF's text layer with positions. Made for building plans and other large drawings.
//
// Pages are divided into a labelled grid (columns A, B, C… left to right, rows 1, 2, 3… top to bottom).
// The model looks at the whole sheet first, then zooms into cells ("C3", "B2:D4", or a quarter cell "C3b")
// where it needs to read small text. Rendering uses pdf.js and @napi-rs/canvas, installed with Nollama.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULTS = {
  maxWidth: 1280,    // longest side of each image, in pixels
  quality: 85,       // JPEG quality
  gridCells: 8,      // grid cells along the long side of a page
  maxDpi: 600,       // never render finer than this, however small the region
  maxTextLines: 300, // cap for pdf_text output
  annotations: true,  // draw markups (comments, measurements) on page images; false = the drawing only
};

let lib = null;
const seen = new Map(); // chatId -> Set of views already shown, to stop a model looking at the same spot again and again
const docs = new Map(); // absolute path -> { doc, mtime, text: Map(pageNo -> lines) }

function settings(ctx) { return { ...DEFAULTS, ...(ctx.settings || {}) }; }

async function libs(ctx) {
  if (lib) return lib;
  if (typeof ctx.import !== 'function' || typeof ctx.require?.resolve !== 'function') {
    throw new Error('Nollama needs a restart: this plugin is newer than the running app. Close Nollama completely and open it again with start.bat (it installs the PDF libraries), then retry. Tell the user this.');
  }
  let pdfjs, canvas, dir;
  try {
    pdfjs = await ctx.import('pdfjs-dist/legacy/build/pdf.mjs');
    canvas = ctx.require('@napi-rs/canvas');
    dir = path.dirname(ctx.require.resolve('pdfjs-dist/package.json'));
  } catch (e) {
    throw new Error(`The PDF libraries are not installed (${e.message}). Close Nollama and open it again with start.bat, which installs them. Tell the user this.`);
  }
  pdfjs.GlobalWorkerOptions.workerSrc = require('url').pathToFileURL(path.join(dir, 'legacy', 'build', 'pdf.worker.mjs')).href;
  lib = { pdfjs, canvas, dir };
  return lib;
}

function cleanPath(p) {
  let s = String(p || '').trim().replace(/^["']|["']$/g, '');
  if (!s) throw new Error('path is required: the full path of a PDF file, e.g. C:\\Users\\me\\Documents\\plans.pdf');
  if (s === '~' || s.startsWith('~/') || s.startsWith('~\\')) s = path.join(os.homedir(), s.slice(1));
  return path.resolve(s);
}

// Free a cached document (pdf.js v6 destroys through the loading task).
function close(entry) { entry.task.destroy().catch(() => {}); }

async function openDoc(ctx, file) {
  const { pdfjs, dir } = await libs(ctx);
  let st;
  try { st = fs.statSync(file); } catch { throw new Error(`File not found: ${file}. Ask the user for the exact path, or call pdf_info on a folder to list its PDFs.`); }
  if (st.isDirectory()) throw new Error(`${file} is a folder. Call pdf_info with the folder path to list its PDFs.`);
  const hit = docs.get(file);
  if (hit && hit.mtime === st.mtimeMs) { docs.delete(file); docs.set(file, hit); return hit; }
  if (hit) { docs.delete(file); close(hit); }
  const data = new Uint8Array(fs.readFileSync(file));
  let doc, task;
  // pdf.js wants these as folders ending in "/" (it reads them with fs in Node).
  const libDir = dir.split(path.sep).join('/');
  try {
    task = pdfjs.getDocument({
      data,
      cMapUrl: `${libDir}/cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${libDir}/standard_fonts/`,
      wasmUrl: `${libDir}/wasm/`,
      isEvalSupported: false,
      verbosity: 0,
    });
    doc = await task.promise;
  } catch (e) {
    if (/password/i.test(e.name + e.message)) throw new Error('This PDF is password protected. Ask the user to save an unprotected copy.');
    throw new Error(`Could not open the PDF: ${e.message}`);
  }
  const entry = { doc, task, mtime: st.mtimeMs, text: new Map(), ocr: new Map() };
  docs.set(file, entry);
  while (docs.size > 3) { // keep only the 3 most recently used documents in memory
    const [k, old] = docs.entries().next().value;
    docs.delete(k);
    close(old);
  }
  return entry;
}

async function getPage(entry, n) {
  const count = entry.doc.numPages;
  const p = Math.round(Number(n) || 1);
  if (p < 1 || p > count) throw new Error(`Page ${n} does not exist. The PDF has ${count} page${count > 1 ? 's' : ''} (1-${count}).`);
  return entry.doc.getPage(p);
}

// ---------- grid ----------

function gridFor(page, cells) {
  const vp = page.getViewport({ scale: 1 });
  const long = Math.max(vp.width, vp.height);
  const cols = vp.width >= vp.height ? cells : Math.max(1, Math.round(cells * vp.width / long));
  const rows = vp.height >= vp.width ? cells : Math.max(1, Math.round(cells * vp.height / long));
  return { cols, rows, width: vp.width, height: vp.height };
}

const colName = (i) => String.fromCharCode(65 + i);
const cellName = (grid, fx, fy) => `${colName(Math.min(grid.cols - 1, Math.floor(fx * grid.cols)))}${Math.min(grid.rows - 1, Math.floor(fy * grid.rows)) + 1}`;

function cellBox(grid, label) {
  const m = /^([A-Z])(\d{1,2})([ABCD])?$/.exec(label);
  if (!m) return null;
  const c = m[1].charCodeAt(0) - 65, r = Number(m[2]) - 1;
  if (c >= grid.cols || r < 0 || r >= grid.rows) {
    throw new Error(`Cell ${label} is outside the grid. This page has columns A-${colName(grid.cols - 1)} and rows 1-${grid.rows}.`);
  }
  let box = { x: c / grid.cols, y: r / grid.rows, w: 1 / grid.cols, h: 1 / grid.rows };
  if (m[3]) { // quarter cell: a b on top, c d below
    const q = 'ABCD'.indexOf(m[3]);
    box = { x: box.x + (q % 2) * box.w / 2, y: box.y + Math.floor(q / 2) * box.h / 2, w: box.w / 2, h: box.h / 2 };
  }
  return box;
}

const REGION_HELP = 'Use a cell like "C3", a range like "B2:D4", a quarter cell like "C3b" (a b on top, c d below), or "x,y,w,h" in percent of the page.';

function parseRegion(region, grid) {
  const raw = String(region ?? '').trim();
  if (!raw || /^(all|page|full|whole( page)?)$/i.test(raw)) return { x: 0, y: 0, w: 1, h: 1, label: 'whole page' };
  const s = raw.toUpperCase().replace(/\s+/g, '');
  const one = cellBox(grid, s);
  if (one) return { ...one, label: raw };
  const range = /^([A-Z]\d{1,2}[ABCD]?)[:\-–]([A-Z]\d{1,2}[ABCD]?)$/.exec(s);
  if (range) {
    const a = cellBox(grid, range[1]), b = cellBox(grid, range[2]);
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y, label: raw };
  }
  const nums = s.replace(/%/g, '').split(',').map(Number);
  if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
    let [x, y, w, h] = nums.map((n) => n / 100);
    x = Math.min(Math.max(x, 0), 0.99); y = Math.min(Math.max(y, 0), 0.99);
    w = Math.min(Math.max(w, 0.01), 1 - x); h = Math.min(Math.max(h, 0.01), 1 - y);
    return { x, y, w, h, label: `${raw} (percent)` };
  }
  throw new Error(`Can't read region "${raw}". ${REGION_HELP}`);
}

// ---------- rendering ----------

// Render part of a page. With no `scale`, it fits the image in maxWidth pixels; `grid: false` skips the overlay.
async function render(ctx, page, grid, box, { scale, overlay = true, quality } = {}) {
  const { canvas: C } = await libs(ctx);
  const cfg = settings(ctx);
  const rw = box.w * grid.width, rh = box.h * grid.height; // region size in points (1/72 in)
  scale ||= Math.min(cfg.maxWidth / Math.max(rw, rh), cfg.maxDpi / 72);
  const W = Math.max(1, Math.round(rw * scale)), H = Math.max(1, Math.round(rh * scale));
  const vp = page.getViewport({ scale, offsetX: -box.x * grid.width * scale, offsetY: -box.y * grid.height * scale });
  const cv = C.createCanvas(W, H);
  const g = cv.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, W, H);
  const { pdfjs } = await libs(ctx);
  await page.render({ canvas: cv, canvasContext: g, viewport: vp, annotationMode: cfg.annotations === false ? pdfjs.AnnotationMode.DISABLE : pdfjs.AnnotationMode.ENABLE }).promise;
  if (overlay) drawGrid(g, grid, box, W, H);
  const buf = await cv.encode('jpeg', quality || cfg.quality);
  return { buf, image: buf.toString('base64'), dpi: Math.round(scale * 72), W, H };
}

function drawGrid(g, grid, box, W, H) {
  const X = (fx) => (fx - box.x) / box.w * W;
  const Y = (fy) => (fy - box.y) / box.h * H;
  const cellPx = Math.min(W / (box.w * grid.cols), H / (box.h * grid.rows));
  const quarters = cellPx > 500; // zoomed in far enough to show quarter cells
  const font = Math.round(Math.max(13, Math.min(22, cellPx / 12)));
  g.save();
  g.font = `bold ${font}px sans-serif`;
  g.textBaseline = 'top';
  const line = (x1, y1, x2, y2) => { g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); };
  // Quarter lines first (dashed), then cell lines on top.
  if (quarters) {
    g.strokeStyle = 'rgba(220,0,0,0.35)';
    g.lineWidth = 1;
    g.setLineDash([6, 6]);
    for (let c = 0; c < grid.cols; c++) line(X((c + 0.5) / grid.cols), 0, X((c + 0.5) / grid.cols), H);
    for (let r = 0; r < grid.rows; r++) line(0, Y((r + 0.5) / grid.rows), W, Y((r + 0.5) / grid.rows));
    g.setLineDash([]);
  }
  g.strokeStyle = 'rgba(220,0,0,0.6)';
  g.lineWidth = 2;
  for (let c = 1; c < grid.cols; c++) line(X(c / grid.cols), 0, X(c / grid.cols), H);
  for (let r = 1; r < grid.rows; r++) line(0, Y(r / grid.rows), W, Y(r / grid.rows));
  // Labels in the top-left corner of every visible cell (or quarter), kept inside the image.
  const label = (text, fx, fy) => {
    const x = Math.max(0, X(fx)) + 3, y = Math.max(0, Y(fy)) + 3;
    if (x > W - 10 || y > H - 10) return;
    const w = g.measureText(text).width + 8;
    g.fillStyle = 'rgba(255,255,255,0.7)';
    g.fillRect(x, y, w, font + 6);
    g.fillStyle = '#c00';
    g.fillText(text, x + 4, y + 3);
  };
  const step = quarters ? 2 : 1;
  for (let c = 0; c < grid.cols * step; c++) {
    for (let r = 0; r < grid.rows * step; r++) {
      const fx = c / (grid.cols * step), fy = r / (grid.rows * step);
      const fx2 = (c + 1) / (grid.cols * step), fy2 = (r + 1) / (grid.rows * step);
      if (fx2 <= box.x || fx >= box.x + box.w || fy2 <= box.y || fy >= box.y + box.h) continue;
      const name = `${colName(Math.floor(c / step))}${Math.floor(r / step) + 1}${quarters ? 'abcd'[(r % 2) * 2 + (c % 2)] : ''}`;
      label(name, fx, fy);
    }
  }
  g.restore();
}

// ---------- OCR for scanned pages (Windows' built-in engine) ----------

const OCR_SCRIPT = path.join(__dirname, 'ocr.ps1');
const OCR_BUDGET_MS = 35000; // pdf_text stops starting new OCR pages after this (tools time out at 60 s by default)
const canOcr = (ctx) => process.platform === 'win32' && settings(ctx).ocr !== false;

function runOcr(files) {
  return new Promise((resolve, reject) => {
    require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', OCR_SCRIPT, ...files],
      { windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`OCR failed: ${(stderr || err.message).trim().split(/\r?\n/)[0]}`));
        // Stray control characters from OCR'd text are not valid inside JSON strings: blank them first.
        try { resolve(JSON.parse(stdout.replace(/[\u0000-\u001f\u007f]/g, ' '))); } catch { reject(new Error('OCR returned something unreadable.')); }
      });
  });
}

// OCR a whole page: render it clean (no grid) at up to 300 dpi in tiles, then map the lines back to page points.
async function ocrPage(ctx, page, grid) {
  if (!canOcr(ctx)) return [];
  const longIn = Math.max(grid.width, grid.height) / 72;
  const scale = Math.min(300, 9000 / longIn) / 72;
  const tile = 3000 / scale; // tile size in points (3000 px)
  const nx = Math.ceil(grid.width / tile), ny = Math.ceil(grid.height / tile);
  const pad = 36; // half an inch of overlap so lines on a tile edge are read whole
  const tiles = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nollama-ocr-'));
  try {
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) {
        const core = { x0: i * grid.width / nx, y0: j * grid.height / ny, x1: (i + 1) * grid.width / nx, y1: (j + 1) * grid.height / ny };
        const x0 = Math.max(0, core.x0 - pad), y0 = Math.max(0, core.y0 - pad);
        const x1 = Math.min(grid.width, core.x1 + pad), y1 = Math.min(grid.height, core.y1 + pad);
        const box = { x: x0 / grid.width, y: y0 / grid.height, w: (x1 - x0) / grid.width, h: (y1 - y0) / grid.height };
        const shot = await render(ctx, page, grid, box, { scale, overlay: false, quality: 92 });
        const file = path.join(tmp, `t${i}-${j}.jpg`);
        fs.writeFileSync(file, shot.buf);
        tiles.push({ core, x0, y0, file });
      }
    }
    const res = await runOcr(tiles.map((t) => t.file));
    const items = [];
    tiles.forEach((t, k) => {
      for (const l of [].concat(res.results[k] || [])) {
        if (!l || !l.t) continue;
        const X0 = t.x0 + l.x / scale, X1 = t.x0 + (l.x + l.w) / scale;
        const Yb = t.y0 + (l.y + l.h) / scale; // baseline-ish: bottom of the box
        const cx = (X0 + X1) / 2, cy = Yb - l.h / scale / 2;
        if (cx < t.core.x0 || cx >= t.core.x1 || cy < t.core.y0 || cy >= t.core.y1) continue; // read by a neighbouring tile
        items.push({ str: l.t, x0: X0, y0: Yb, x1: X1, y1: Yb, size: l.h / scale, angle: 0 });
      }
    });
    return items;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// OCR one region (for text that is part of a picture, like a pasted spreadsheet), as rows of text.
async function ocrView(ctx, page, grid, box) {
  const longIn = Math.max(box.w * grid.width, box.h * grid.height) / 72;
  const scale = Math.min(300, 9000 / longIn) / 72;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nollama-ocr-'));
  try {
    const shot = await render(ctx, page, grid, box, { scale, overlay: false, quality: 92 });
    const file = path.join(tmp, 'view.jpg');
    fs.writeFileSync(file, shot.buf);
    const found = [].concat((await runOcr([file])).results[0] || []).filter((l) => l && l.t);
    if (!found.length) return 'OCR found no text in this region.';
    // Group into rows by vertical overlap, left to right inside a row.
    found.sort((a, b) => a.y - b.y);
    const rows = [];
    for (const l of found) {
      const r = rows.find((r) => Math.abs((r[0].y + r[0].h / 2) - (l.y + l.h / 2)) < Math.min(r[0].h, l.h) * 0.6);
      if (r) r.push(l); else rows.push([l]);
    }
    const text = rows.map((r) => {
      r.sort((a, b) => a.x - b.x);
      const fx = box.x + (r[0].x / shot.W) * box.w, fy = box.y + ((r[0].y + r[0].h / 2) / shot.H) * box.h;
      return `[${cellName(grid, fx, fy)}] ${r.map((l) => l.t).join(' | ')}`;
    });
    return `Text in this region read by OCR (it can misread characters, check numbers against the image; | separates text that is apart on the same line):\n${text.join('\n')}`;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- text layer ----------

// The page's text lines with positions. If the page has no text layer and `ocrCtx` is given, OCR it instead
// (slow, so pdf_info doesn't). The returned array has `.ocr = true` when the text came from OCR.
async function pageText(entry, page, ocrCtx = null) {
  const n = page.pageNumber;
  if (entry.text.has(n)) {
    const t = entry.text.get(n);
    if (t.length || !ocrCtx) return t;
    if (entry.ocr.has(n)) return entry.ocr.get(n);
  }
  const vp = page.getViewport({ scale: 1 });
  let items = [];
  let ocr = false;
  if (!entry.text.has(n)) {
    const tc = await page.getTextContent();
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const [a, b, c, d, e, f] = it.transform;
      const size = Math.hypot(c, d) || Math.hypot(a, b) || 1;
      const len = Math.hypot(a, b) || 1;
      const [x0, y0] = vp.convertToViewportPoint(e, f);
      const [x1, y1] = vp.convertToViewportPoint(e + (a / len) * it.width, f + (b / len) * it.width);
      items.push({ str: it.str, x0, y0, x1, y1, size, angle: Math.round(Math.atan2(y1 - y0, x1 - x0) * 180 / Math.PI) });
    }
  }
  if (!items.length && ocrCtx) {
    if (!entry.text.has(n)) entry.text.set(n, []);
    items = await ocrPage(ocrCtx, page, gridFor(page, settings(ocrCtx).gridCells));
    ocr = true;
  }
  // Join pieces that sit on the same line next to each other (CAD exports often split words).
  const lines = [];
  for (const it of items) {
    const last = lines[lines.length - 1];
    if (last && last.angle === it.angle && Math.abs(last.size - it.size) < it.size * 0.3) {
      const rad = it.angle * Math.PI / 180, ux = Math.cos(rad), uy = Math.sin(rad);
      const along = (it.x0 - last.x1) * ux + (it.y0 - last.y1) * uy;
      const across = Math.abs(-(it.x0 - last.x1) * uy + (it.y0 - last.y1) * ux);
      if (across < it.size * 0.4 && along > -it.size * 0.5 && along < it.size * 0.8) {
        last.str += (along > it.size * 0.15 && !/\s$/.test(last.str) && !/^\s/.test(it.str) ? ' ' : '') + it.str;
        last.x1 = it.x1; last.y1 = it.y1;
        continue;
      }
    }
    lines.push({ ...it });
  }
  const out = lines.map((l) => ({
    text: l.str.replace(/\s+/g, ' ').trim(),
    fx: (l.x0 + l.x1) / 2 / vp.width,
    fy: ((l.y0 + l.y1) / 2 - (Math.abs(l.angle) < 45 ? l.size * 0.35 : 0)) / vp.height,
    size: l.size,
    rotated: Math.abs(l.angle) > 10,
    lx: Math.min(l.x0, l.x1) / vp.width, // left end, for lining up lists
    rx: Math.max(l.x0, l.x1) / vp.width, // right end, for table columns
    tol: l.size * 0.6 / vp.height, // how far apart (as a page fraction) two lines on the same row can be
  })).filter((l) => l.text);
  // Reading order: group into rows top to bottom, then left to right. `row` lets tables be read across.
  out.sort((p, q) => p.fy - q.fy);
  const rows = [];
  for (const l of out) {
    const r = rows[rows.length - 1];
    if (r && !l.rotated && !r[0].rotated && Math.abs(l.fy - r[0].fy) < Math.min(l.tol, r[0].tol)) r.push(l);
    else rows.push([l]);
  }
  rows.forEach((r, i) => { r.sort((a, b) => a.fx - b.fx); for (const l of r) l.row = i; });
  const sorted = rows.flat();
  if (ocr) { sorted.ocr = true; entry.ocr.set(n, sorted); } else entry.text.set(n, sorted);
  return sorted;
}

const inBox = (l, b) => l.fx >= b.x && l.fx <= b.x + b.w && l.fy >= b.y && l.fy <= b.y + b.h;

// The rest of a table row: text on the same line within ~30% of the page width.
function rowText(lines, hit) {
  const row = lines.filter((l) => l.row === hit.row && Math.abs(l.fx - hit.fx) < 0.3);
  return row.length > 1 ? row.map((l) => l.text).join(' | ') : null;
}

const whole0 = (b) => b.w >= 0.999 && b.h >= 0.999;

// Grow a region by a margin (15% of a cell, or 10% of the region if bigger), kept on the page.
function padBox(box, grid) {
  const px = Math.max(box.w * 0.1, 0.15 / grid.cols), py = Math.max(box.h * 0.1, 0.15 / grid.rows);
  const x = Math.max(0, box.x - px), y = Math.max(0, box.y - py);
  return { ...box, x, y, w: Math.min(1, box.x + box.w + px) - x, h: Math.min(1, box.y + box.h + py) - y };
}

// The view grown by one cell on every side, as a range name.
function around(grid, box) {
  const cw = 1 / grid.cols, ch = 1 / grid.rows;
  const x0 = Math.max(0, box.x - cw), y0 = Math.max(0, box.y - ch);
  const x1 = Math.min(1, box.x + box.w + cw) - 1e-6, y1 = Math.min(1, box.y + box.h + ch) - 1e-6;
  return `${cellName(grid, x0, y0)}:${cellName(grid, x1, y1)}`;
}

// Does text continue just outside the view (e.g. a schedule cut in half)? Suggest a wider region.
function overflowHint(lines, box, grid, req = box) { // box: what is shown; req: the cells asked for
  const inside = lines.filter((l) => inBox(l, box));
  if (!inside.length) return null;
  // Table rows: rows with at least two entries inside the view.
  const count = new Map();
  for (const l of inside) count.set(l.row, (count.get(l.row) || 0) + 1);
  const tableRow = (l) => (count.get(l.row) || 0) >= 2;
  const cw = 1 / grid.cols, ch = 1 / grid.rows;
  const r = box.x + box.w, b = box.y + box.h;
  // A list or table continuing up/down: text just past the edge, lined up with text just inside it.
  const continues = (out, edge, dir) => out.fy * dir > edge * dir && Math.abs(out.fy - edge) < 0.015
    && inside.some((m) => Math.abs(m.fy - edge) < 0.02 && (Math.abs(m.fx - out.fx) < 0.02 || Math.abs(m.lx - out.lx) < 0.005) && Math.abs(m.size - out.size) < m.size * 0.3);
  const dirs = {
    right: lines.some((l) => l.fx > r && l.fx < r + cw / 2 && tableRow(l)),
    left: lines.some((l) => l.fx < box.x && l.fx > box.x - cw / 2 && tableRow(l)),
    below: lines.some((l) => continues(l, b, 1)),
    above: lines.some((l) => continues(l, box.y, -1)),
  };
  const which = Object.keys(dirs).filter((k) => dirs[k]);
  if (!which.length) return null;
  const x0 = Math.max(0, req.x - (dirs.left ? cw : 0)), y0 = Math.max(0, req.y - (dirs.above ? ch : 0));
  const x1 = Math.min(1, req.x + req.w + (dirs.right ? cw : 0)) - 1e-6, y1 = Math.min(1, req.y + req.h + (dirs.below ? ch : 0)) - 1e-6;
  return `Text continues past the ${which.join(' and ')} edge of this view, so you may be missing part of a table or note. Widen the region, e.g. "${cellName(grid, x0, y0)}:${cellName(grid, x1, y1)}", before answering.`;
}
const fmtLine = (grid, l) => `[${cellName(grid, l.fx, l.fy)}] ${l.text}${l.rotated ? ' (rotated)' : ''}  @ ${Math.round(l.fx * 100)},${Math.round(l.fy * 100)}%`;
const inches = (pt) => Math.round(pt / 72 * 10) / 10;

function sheetTitle(lines) {
  // The biggest text on a drawing is usually the sheet number and title in the title block.
  const seen = new Set();
  return [...lines].sort((a, b) => b.size - a.size).filter((l) => l.text.length > 1 && !seen.has(l.text) && seen.add(l.text)).slice(0, 3).map((l) => l.text).join(' / ');
}

// ---------- tables (schedules) ----------

// Straight horizontal and vertical lines drawn on the page (table borders), in page fractions.
async function pageRules(ctx, entry, page) {
  entry.rules ||= new Map();
  if (entry.rules.has(page.pageNumber)) return entry.rules.get(page.pageNumber);
  const { pdfjs } = await libs(ctx);
  const OPS = pdfjs.OPS;
  const vp = page.getViewport({ scale: 1 });
  const ops = await page.getOperatorList();
  const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
  let ctm = [1, 0, 0, 1, 0, 0];
  const stack = [];
  const H = [], V = [];
  const S = []; // every straight segment at any angle, in page points: { ax, ay, bx, by } (for measuring)
  const pt = (x, y) => { const p = vp.convertToViewportPoint(ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]); return [p[0] / vp.width, p[1] / vp.height]; };
  const seg = (a, b) => {
    const dx = Math.abs(a[0] - b[0]) * vp.width, dy = Math.abs(a[1] - b[1]) * vp.height; // in points
    if (dy < 0.5 && dx > 4) H.push({ y: (a[1] + b[1]) / 2, x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]) });
    else if (dx < 0.5 && dy > 4) V.push({ x: (a[0] + b[0]) / 2, y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]) });
    if (dx * dx + dy * dy > 16) S.push({ ax: a[0] * vp.width, ay: a[1] * vp.height, bx: b[0] * vp.width, by: b[1] * vp.height });
  };
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], args = ops.argsArray[i];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.transform) ctm = mul(ctm, args);
    else if (fn === OPS.paintFormXObjectBegin) { stack.push(ctm); if (Array.isArray(args?.[0]) || ArrayBuffer.isView(args?.[0])) ctm = mul(ctm, [...args[0]]); }
    else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() || [1, 0, 0, 1, 0, 0];
    else if (fn === OPS.constructPath) {
      const data = args?.[1]?.[0];
      if (!data) continue;
      let start = null, cur = null;
      for (let k = 0; k < data.length;) {
        const op = data[k];
        if (op === 0) { cur = start = pt(data[k + 1], data[k + 2]); k += 3; }
        else if (op === 1) { const p = pt(data[k + 1], data[k + 2]); if (cur) seg(cur, p); cur = p; k += 3; }
        else if (op === 2) { cur = pt(data[k + 5], data[k + 6]); k += 7; }
        else if (op === 3) { cur = pt(data[k + 3], data[k + 4]); k += 5; }
        else if (op === 4) { if (cur && start) seg(cur, start); cur = start; k += 1; }
        else break;
      }
    }
  }
  const rules = { H, V, S, w: vp.width, h: vp.height };
  entry.rules.set(page.pageNumber, rules);
  return rules;
}

// Find the ruled table belonging to a title: the group of crossing border lines that contains the
// title or starts just under it. Returns the cell grid (column x's and row y's), or null.
function ruledTable(rules, title) {
  const tolX = 2 / rules.w, tolY = 2 / rules.h; // 2 points
  const near = (l) => l.x1 > title.lx - 0.4 && l.x0 < title.rx + 0.4;
  const H = rules.H.filter((s) => s.y > title.fy - 0.15 && s.y < title.fy + 0.5 && near(s));
  const V = rules.V.filter((s) => s.y1 > title.fy - 0.15 && s.y0 < title.fy + 0.5 && s.x > title.lx - 0.4 && s.x < title.rx + 0.4);
  if (H.length < 2 || V.length < 2) return null;
  // Union-find over crossing horizontal/vertical lines.
  const parent = [...H.keys(), ...V.keys()].map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  H.forEach((h, i) => V.forEach((v, j) => {
    if (v.x >= h.x0 - tolX && v.x <= h.x1 + tolX && h.y >= v.y0 - tolY && h.y <= v.y1 + tolY) parent[find(i)] = find(H.length + j);
  }));
  const groups = new Map();
  H.forEach((h, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, { H: [], V: [] }); groups.get(r).H.push(h); });
  V.forEach((v, j) => { const r = find(H.length + j); if (!groups.has(r)) groups.set(r, { H: [], V: [] }); groups.get(r).V.push(v); });
  let best = null;
  for (const g of groups.values()) {
    if (g.H.length < 2 || g.V.length < 2) continue;
    const x0 = Math.min(...g.H.map((h) => h.x0)), x1 = Math.max(...g.H.map((h) => h.x1));
    const y0 = Math.min(...g.V.map((v) => v.y0)), y1 = Math.max(...g.V.map((v) => v.y1));
    const tx = (title.lx + title.rx) / 2;
    if (tx < x0 - 0.01 || tx > x1 + 0.01) continue; // must be under the title
    const area = (y1 - y0) * (x1 - x0);
    if (area > 0.15) continue; // the sheet border or a title block, not a table
    const inside = title.fy >= y0 - tolY && title.fy <= y1;
    const under = y0 > title.fy && y0 - title.fy < 0.03;
    if (!inside && !under) continue;
    // Prefer the smallest frame around the title, then the closest table below it.
    const score = inside ? area - 1 : y0 - title.fy;
    if (!best || score < best.score) best = { g, x0, x1, y0, y1, score };
  }
  if (!best) return null;
  const uniq = (vals, tol) => vals.sort((a, b) => a - b).reduce((acc, v) => { if (!acc.length || v - acc[acc.length - 1] > tol) acc.push(v); return acc; }, []);
  return {
    xs: uniq(best.g.V.map((v) => v.x), tolX * 2),
    ys: uniq(best.g.H.map((h) => h.y), tolY * 2),
    x0: best.x0, x1: best.x1, y0: best.y0, y1: best.y1,
  };
}

// Put text into the cells of a ruled table. Cells spanning several columns (group headers) show once.
function layoutRuled(lines, t, title) {
  const out = [];
  const inT = lines.filter((l) => !l.rotated && l !== title && l.fx > t.x0 && l.fx < t.x1 && l.fy > t.y0 && l.fy < t.y1);
  const col = (fx) => Math.max(0, t.xs.findIndex((x, i) => fx >= x && fx < (t.xs[i + 1] ?? 2)));
  for (let r = 0; r < t.ys.length - 1; r++) {
    const ya = t.ys[r], yb = t.ys[r + 1];
    const rowLines = inT.filter((l) => l.fy >= ya && l.fy < yb);
    if (!rowLines.length) continue;
    const cells = t.xs.slice(0, -1).map(() => []);
    for (const l of rowLines.sort((a, b) => a.fy - b.fy || a.fx - b.fx)) cells[Math.min(cells.length - 1, col(l.fx))].push(l.text);
    out.push(cells.map((c) => c.join(' ')).join(' | '));
  }
  // Text above the first rule but inside the frame (titles drawn inside the box) and numbered notes under it.
  const notes = lines.filter((l) => !l.rotated && l.fy > t.y1 && l.fy < t.y1 + 0.05 && l.lx >= t.x0 - 0.01 && l.lx < t.x1)
    .sort((a, b) => a.fy - b.fy || a.fx - b.fx);
  const kept = [];
  let lastY = t.y1;
  for (const n of notes) { if (n.fy - lastY > 0.015) break; kept.push(n); lastY = n.fy; }
  if (kept.length) {
    const rowsOf = new Map();
    for (const n of kept) { if (!rowsOf.has(n.row)) rowsOf.set(n.row, []); rowsOf.get(n.row).push(n.text); }
    out.push('Notes under the table:', ...[...rowsOf.values()].map((r) => '  ' + r.join(' ')));
  }
  return out;
}

// Find the lines of a table starting at its title: take the rows below it while they keep coming
// (no big vertical gap) and stay next to what has been collected so far (no big sideways gap).
function tableFromTitle(lines, title) {
  const width = Math.max(title.rx - title.lx, 0.05);
  const below = lines.filter((l) => !l.rotated && l !== title && l.fy > title.fy + title.tol * 0.5).sort((a, b) => a.fy - b.fy);
  // Group into rows (by the row ids from pageText) so a row is taken or left as a whole.
  const rowMap = new Map();
  for (const l of below) { if (!rowMap.has(l.row)) rowMap.set(l.row, []); rowMap.get(l.row).push(l); }
  const rows = [...rowMap.values()].sort((a, b) => a[0].fy - b[0].fy);
  const picked = [title];
  // Before the first row is found, look under the title and a title-width to each side.
  let x0 = title.lx - width, x1 = title.rx + width;
  let lastY = title.fy;
  let maxPitch = 0;
  const isOtherTitle = (l) => /SCHEDULE|TABLE/i.test(l.text) && l.size >= title.size * 0.9;
  for (const r of rows) {
    if (picked.length > 1 && r.some(isOtherTitle)) break; // the next table starts
    // Split the row into side-by-side blocks (3% of the page width apart) and keep those under this table.
    const blocks = [];
    for (const l of r) {
      const b = blocks[blocks.length - 1];
      if (b && l.lx <= b.rx + 0.03) { b.items.push(l); b.rx = Math.max(b.rx, l.rx); } else blocks.push({ lx: l.lx, rx: l.rx, items: [l] });
    }
    const mine = blocks.filter((b) => b.rx >= x0 && b.lx <= x1).flatMap((b) => b.items);
    if (!mine.length) continue;
    const h = Math.max(...mine.map((l) => l.tol / 0.6)); // text height as a page fraction
    const dy = mine[0].fy - lastY;
    // Stop at a gap clearly bigger than the biggest row spacing in this table so far.
    const limit = picked.length === 1 ? Math.max(h * 4, 0.03) : Math.min(0.04, Math.max(h * 3.2, maxPitch * 1.4));
    if (dy > limit) break;
    maxPitch = Math.max(maxPitch, dy);
    picked.push(...mine);
    lastY = mine[0].fy;
    // From now on the table's width is what was actually found.
    const found = picked.slice(1);
    x0 = Math.min(...found.map((l) => l.lx), title.lx) - 0.01;
    x1 = Math.max(...found.map((l) => l.rx), title.rx) + 0.01;
  }
  return picked;
}

// Lay table text out in rows and columns. Columns come from the rows with the most entries (the data
// rows); text spanning several columns (group headers) goes in the first column it covers.
function layoutTable(tlines) {
  const byRow = new Map();
  for (const l of tlines) { if (!byRow.has(l.row)) byRow.set(l.row, []); byRow.get(l.row).push(l); }
  const rows = [...byRow.values()].map((r) => r.sort((a, b) => a.lx - b.lx)).sort((a, b) => a[0].fy - b[0].fy);
  const most = Math.max(...rows.map((r) => r.length));
  const bands = [];
  for (const r of rows.filter((r) => r.length >= Math.max(2, most * 0.6))) {
    for (const l of r) {
      const b = bands.find((b) => l.lx <= b.rx && l.rx >= b.lx);
      if (b) { b.lx = Math.min(b.lx, l.lx); b.rx = Math.max(b.rx, l.rx); } else bands.push({ lx: l.lx, rx: l.rx });
    }
  }
  bands.sort((a, b) => a.lx - b.lx);
  // Merge bands that grew into each other.
  for (let i = 1; i < bands.length; i++) if (bands[i].lx <= bands[i - 1].rx) { bands[i - 1].rx = Math.max(bands[i - 1].rx, bands[i].rx); bands.splice(i--, 1); }
  if (bands.length < 2) return rows.map((r) => r.map((l) => l.text).join(' | '));
  const col = (l) => {
    let best = -1, bestOv = -1;
    bands.forEach((b, i) => { const ov = Math.min(l.rx, b.rx) - Math.max(l.lx, b.lx); if (ov > bestOv) { bestOv = ov; best = i; } });
    if (bestOv < 0) { const c = (l.lx + l.rx) / 2; best = bands.reduce((bi, b, i) => (Math.abs((b.lx + b.rx) / 2 - c) < Math.abs((bands[bi].lx + bands[bi].rx) / 2 - c) ? i : bi), 0); }
    return best;
  };
  // Cells that wrap onto two or three lines (e.g. "4-WAY DIFFUSER," / "WHITE") show up as small rows
  // just above or below a full row. Fold them into the nearest full row, unless they hold a long note.
  const full = rows.filter((r) => r.length >= Math.max(2, most * 0.6));
  const spans = (l) => bands.filter((b) => l.lx < b.rx && l.rx > b.lx).length;
  const merged = new Map(full.map((r) => [r, [...r]]));
  const out = [];
  for (const r of rows) {
    if (merged.has(r)) { out.push(r); continue; }
    const h = r[0].tol / 0.6;
    const near = full.map((f) => ({ f, d: Math.abs(f[0].fy - r[0].fy) })).sort((a, b) => a.d - b.d)[0];
    if (near && near.d < h * 1.6 && r.length < near.f.length && r.every((l) => spans(l) <= 1)) merged.get(near.f).push(...r);
    else out.push(r);
  }
  return out.map((r) => {
    const parts = merged.get(r) || r;
    // A row with one long entry (a title or a note) reads better unsplit.
    if (parts.length === 1) return parts[0].text;
    const cells = bands.map(() => []);
    for (const l of [...parts].sort((a, b) => a.fy - b.fy)) cells[col(l)].push(l.text);
    return cells.map((c) => c.join(' ')).join(' | ');
  });
}

// ---------- measuring (scale + vector lines) ----------

// Architectural / engineering scales written on the sheet, e.g. 'SCALE: 1/8" = 1'-0"', '1" = 20'-0"', '1:100'.
// Returns [{ ftPerIn, text, fx, fy }]: real feet per inch of paper, and where the label is.
function findScales(lines) {
  const out = [];
  const inch = (s) => {
    s = s.trim().replace(/-/g, ' ');
    const m = /^(\d+)?\s*(?:(\d+)\/(\d+))?$/.exec(s);
    if (!m) return NaN;
    return (Number(m[1]) || 0) + (m[2] ? Number(m[2]) / Number(m[3]) : 0);
  };
  for (const l of lines) {
    const t = l.text.replace(/[”″“]/g, '"').replace(/[’′‘]/g, "'");
    for (const m of t.matchAll(/((?:\d+[ -])?\d+\/\d+|\d+)\s*"\s*=\s*(\d+)\s*'\s*(?:-?\s*(\d+(?:\s*\d+\/\d+)?)\s*"?)?/g)) {
      const paper = inch(m[1]);
      const real = Number(m[2]) + (m[3] ? inch(m[3]) / 12 : 0);
      if (paper > 0 && real > 0) out.push({ ftPerIn: real / paper, text: m[0].trim(), fx: l.fx, fy: l.fy });
    }
    if (/scale/i.test(t)) {
      for (const m of t.matchAll(/\b1\s*:\s*(\d{2,4})\b/g)) out.push({ ftPerIn: Number(m[1]) / 12, text: `1:${m[1]}`, fx: l.fx, fy: l.fy });
    }
  }
  return out;
}

// The scale for a part of the sheet: drawing titles (with their scale) sit under the drawing, so prefer
// a scale label below the area and roughly in line with it.
function pickScale(scales, box) {
  if (!scales.length) return null;
  const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
  const score = (s) => Math.abs(s.fx - cx) + (s.fy >= cy ? (s.fy - cy) * 0.5 : (cy - s.fy) * 3);
  return [...scales].sort((a, b) => score(a) - score(b))[0];
}

// Straight segments in a region, merged where a line was drawn in pieces, in page points.
function linesIn(rules, box) {
  const x0 = box.x * rules.w, x1 = (box.x + box.w) * rules.w, y0 = box.y * rules.h, y1 = (box.y + box.h) * rules.h;
  const inside = (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  const segs = rules.S.filter((s) => inside(s.ax, s.ay) || inside(s.bx, s.by) || inside((s.ax + s.bx) / 2, (s.ay + s.by) / 2));
  // Group by direction and offset, then join pieces that touch or overlap.
  const groups = new Map();
  for (const s of segs) {
    let ang = Math.atan2(s.by - s.ay, s.bx - s.ax);
    if (ang < 0) ang += Math.PI;
    if (ang >= Math.PI - 1e-6) ang = 0;
    const ux = Math.cos(ang), uy = Math.sin(ang);
    const off = -s.ax * uy + s.ay * ux; // perpendicular offset
    const t1 = s.ax * ux + s.ay * uy, t2 = s.bx * ux + s.by * uy;
    const key = `${Math.round(ang * 180 / Math.PI * 2)}|${Math.round(off * 2)}`; // 0.5° and 0.5 pt buckets
    if (!groups.has(key)) groups.set(key, { ang, ux, uy, off, parts: [] });
    groups.get(key).parts.push([Math.min(t1, t2), Math.max(t1, t2)]);
  }
  const lines = [];
  for (const g of groups.values()) {
    g.parts.sort((a, b) => a[0] - b[0]);
    // Join pieces across small gaps: dashes, or a line broken where a tag or text crosses it (some ducts are
    // drawn with a dashed side). Keep a joined line only if most of it is actually drawn.
    let cur = null;
    const push = () => { if (cur && cur.drawn >= (cur[1] - cur[0]) * 0.6) lines.push({ ...g, t0: cur[0], t1: cur[1] }); };
    for (const p of g.parts) {
      if (cur && p[0] <= cur[1] + 24) { cur.drawn += Math.max(0, p[1] - Math.max(p[0], cur[1])); cur[1] = Math.max(cur[1], p[1]); }
      else { push(); cur = [...p]; cur.drawn = p[1] - p[0]; }
    }
    push();
  }
  // Drop very short lines, and the sheet border (lines hugging the page edge).
  const edge = (x, y) => x < rules.w * 0.015 || x > rules.w * 0.985 || y < rules.h * 0.015 || y > rules.h * 0.985;
  return lines.filter((l) => {
    if (l.t1 - l.t0 <= 8) return false;
    const tm = (l.t0 + l.t1) / 2;
    return !edge(tm * l.ux - l.off * l.uy, tm * l.uy + l.off * l.ux);
  });
}

// Pairs of parallel lines a plausible duct width apart that run alongside each other: drawn ducts.
// `targets`: duct sizes written on the drawing (inches). A line whose partner at one of those widths exists
// pairs with that one, instead of with the closest line (often a wall or hatch line).
function ductRuns(lines, ptPerFt, { minIn = 4, maxIn = 96, minFt = 2, targets = [] } = {}) {
  const byAng = new Map();
  for (const l of lines) { const k = Math.round(l.ang * 180 / Math.PI); for (const kk of [k - 1, k, k + 1]) { if (!byAng.has(kk)) byAng.set(kk, []); } byAng.get(k).push(l); }
  const runs = [];
  for (const l of lines) {
    const k = Math.round(l.ang * 180 / Math.PI);
    let best = null;
    for (const kk of [k - 1, k, k + 1]) {
      for (const m of byAng.get(kk) || []) {
        if (m === l || Math.abs(m.ang - l.ang) > 0.02) continue;
        const sep = Math.abs(m.off - l.off) / ptPerFt * 12; // inches, real
        if (sep < minIn || sep > maxIn) continue;
        const a = Math.max(l.t0, m.t0), b = Math.min(l.t1, m.t1);
        const overlap = b - a;
        if (overlap < Math.min(l.t1 - l.t0, m.t1 - m.t0) * 0.7) continue;
        const ft = overlap / ptPerFt;
        if (ft < minFt) continue;
        // A partner at a written duct size wins; otherwise the closest partner is the other side of the same duct.
        const onTarget = targets.find((t) => Math.abs(t - sep) <= 1.5) || 0;
        const cand = { l, m, widthIn: sep, ft, a, b, onTarget };
        if (!best || (onTarget && !best.onTarget) || (onTarget === best.onTarget && sep < best.widthIn)) best = cand;
      }
    }
    if (best) runs.push(best);
  }
  // Each pair is found from both sides: keep one.
  const seen = new Set();
  return runs.filter((r) => { const k = [r.l, r.m].map((x) => `${x.off.toFixed(1)}|${x.t0.toFixed(0)}`).sort().join('/'); if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((p, q) => (!!q.onTarget - !!p.onTarget) || q.ft - p.ft); // runs at a written duct size first
}

const ftIn = (ft) => { let f = Math.floor(ft), i = Math.round((ft - f) * 12); if (i === 12) { f++; i = 0; } return `${f}'-${i}"`; };

// ---------- tools ----------

module.exports = {
  systemPrompt: 'You can read PDF files, including building plans and drawings, with pdf_info, pdf_view, pdf_text, pdf_table, pdf_measure and pdf_count_tags. For plans and drawings, load the "building-plans" skill first.',

  tools: [
    {
      name: 'pdf_info',
      description: 'Open a PDF and list its pages: sheet size, the sheet number/title found on each page, and whether it has a text layer or is a scanned image. Give a folder path instead to list the PDFs in it. Call this first.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Full path of the PDF file (or a folder to list PDFs in it).' } },
        required: ['path'],
      },
      async run({ path: p }, ctx) {
        const file = cleanPath(p);
        if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
          const pdfs = fs.readdirSync(file).filter((f) => /\.pdf$/i.test(f)).slice(0, 200);
          return pdfs.length ? `PDFs in ${file}:\n${pdfs.map((f) => path.join(file, f)).join('\n')}` : `No PDF files in ${file}.`;
        }
        const entry = await openDoc(ctx, file);
        const n = entry.doc.numPages;
        const meta = await entry.doc.getMetadata().catch(() => null);
        const out = [`${path.basename(file)}: ${n} page${n > 1 ? 's' : ''}${meta?.info?.Title ? `, title "${String(meta.info.Title).slice(0, 80)}"` : ''}.`];
        let scanned = 0;
        for (let i = 1; i <= Math.min(n, 100); i++) {
          const page = await entry.doc.getPage(i);
          const grid = gridFor(page, settings(ctx).gridCells);
          const lines = await pageText(entry, page);
          if (!lines.length) scanned++;
          out.push(`Page ${i}: ${inches(grid.width)} x ${inches(grid.height)} in, grid A-${colName(grid.cols - 1)} x 1-${grid.rows}. ${lines.length ? `Sheet: ${sheetTitle(lines) || '?'} (${lines.length} text lines)` : 'No text layer (scanned image). Zoomed pdf_view and pdf_text read it with OCR.'}`);
        }
        if (n > 100) out.push(`... ${n - 100} more pages.`);
        out.push(scanned === Math.min(n, 100)
          ? `This PDF is scanned (no text layer). ${canOcr(ctx) ? 'Zoomed pdf_view and pdf_text use OCR: a few seconds per page the first time, and it can misread characters, so check what matters against the image.' : 'Read it with pdf_view and zoom into regions to read small writing.'}`
          : 'Next: pdf_view a page to see the whole sheet, then zoom into regions. pdf_text gives the exact wording of text with grid positions, and can search all pages.');
        return out.join('\n');
      },
    },
    {
      name: 'pdf_view',
      description: 'See a PDF page as an image with a labelled red grid (columns A, B, C... left to right, rows 1, 2, 3... top to bottom). Leave region empty for the whole sheet, then zoom in by giving a cell ("C3"), a range ("B2:D4") or a quarter cell ("C3b": a b on top, c d below). Small text on a whole sheet is not readable: zoom in to read dimensions, notes and schedules. Zoomed views also list the exact text found there.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Full path of the PDF file.' },
          page: { type: 'integer', description: 'Page number, starting at 1. Default 1.' },
          region: { type: 'string', description: 'Part of the page to show: "C3", "B2:D4", "C3b", or "x,y,w,h" in percent. Empty = whole page.' },
          ocr: { type: 'boolean', description: 'true = also read this region with OCR. Use it when you can see text (e.g. a table pasted in as a picture) that the PDF text does not list.' },
        },
        required: ['path'],
      },
      async run({ path: p, page: pn = 1, region, ocr }, ctx) {
        const file = cleanPath(p);
        const entry = await openDoc(ctx, file);
        const page = await getPage(entry, pn);
        const grid = gridFor(page, settings(ctx).gridCells);
        const box = parseRegion(region, grid);
        // Show a margin around the requested cells so text sitting on a grid line isn't cut in half.
        const view = whole0(box) ? box : padBox(box, grid);
        const shot = await render(ctx, page, grid, view);
        const whole = whole0(box);
        // Zoomed views of scanned pages get OCR text (slow the first time per page, then cached).
        const lines = await pageText(entry, page, whole ? null : ctx);
        const info = [
          `Page ${page.pageNumber} of ${entry.doc.numPages}, sheet ${inches(grid.width)} x ${inches(grid.height)} in${lines.length ? ` (${sheetTitle(lines)})` : ''}. Showing: ${box.label}${whole ? '' : `, cells ${cellName(grid, box.x, box.y)} to ${cellName(grid, box.x + box.w - 1e-6, box.y + box.h - 1e-6)}, plus a small margin`}.`,
          `Grid: columns A-${colName(grid.cols - 1)} left to right, rows 1-${grid.rows} top to bottom. ${REGION_HELP}`,
          `Detail: ${shot.dpi} pixels per inch of sheet. ${shot.dpi < 100 ? 'Small text and dimensions are NOT readable at this zoom. Zoom into a cell to read them, and do not guess.' : shot.dpi < 180 ? 'Medium text is readable; zoom further for the smallest notes.' : 'Fine detail is readable.'}`,
        ];
        const key = `${file}|${page.pageNumber}|${[box.x, box.y, box.w, box.h].map((v) => v.toFixed(3))}`;
        const views = seen.get(ctx.chatId) || new Set();
        if (ctx.chatId) { seen.set(ctx.chatId, views); if (seen.size > 50) seen.delete(seen.keys().next().value); }
        if (views.has(key)) {
          info.unshift(`You already looked at exactly this view in this chat; it has not changed. If what you need is not here, it is in a different place: look at a wider range around it (e.g. "${around(grid, box)}") or at the whole page again.`);
        }
        views.add(key);
        if (!lines.length && !lines.ocr) {
          info.push(`This page has no text layer (scanned)${whole && canOcr(ctx) ? '. Zoomed views also list text read by OCR' : ''}, so read it from the image.${whole ? '' : ` If what you are looking for is not in this view, it is in a neighbouring cell: try "${around(grid, box)}".`}`);
        } else if (!whole) {
          const here = lines.filter((l) => inBox(l, view));
          const max = 80;
          info.push(here.length
            ? `${lines.ocr ? 'Text in this view read by OCR from the scan. OCR can misread look-alike characters (0/O, 1/I, 5/S, 8/B) and fractions: check numbers against the image' : 'Exact text in this view, from the PDF (trust this over what the image seems to say)'}:\n${here.slice(0, max).map((l) => fmtLine(grid, l)).join('\n')}${here.length > max ? `\n... ${here.length - max} more lines: zoom in further or use pdf_text.` : ''}`
            : lines.ocr ? `OCR found no text in this view. If what you are looking for is not here, try "${around(grid, box)}".` : 'No text from the PDF in this view: only drawing lines (or text drawn as shapes).');
          const more = overflowHint(lines, view, grid, box);
          if (more) info.push(more);
        } else {
          info.push('For exact wording use pdf_text, or zoom in: zoomed views list the text found there.');
        }
        if (ocr && !lines.ocr) {
          if (!canOcr(ctx)) info.push('OCR is only available on Windows.');
          else if (whole) info.push('OCR needs a region: zoom into the part you want read.');
          else info.push(await ocrView(ctx, page, grid, view));
        }
        return { content: info.join('\n'), images: [shot.image] };
      },
    },
    {
      name: 'pdf_text',
      description: 'Read the text of a PDF with its grid cell and position on the page. Give "query" to search every page (e.g. "KITCHEN", "D4", "SCALE", or several terms with | like "smoke|fire"). Give "region" to read only part of a page. Scanned pages are read with OCR, which is slower and can misread characters.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Full path of the PDF file.' },
          page: { type: 'integer', description: 'Page number. Required without query; with query, omit it to search all pages.' },
          query: { type: 'string', description: 'Text to search for, not case sensitive. Separate alternatives with |.' },
          region: { type: 'string', description: 'Only text in this part of the page: "C3", "B2:D4", "C3b" or "x,y,w,h" percent.' },
        },
        required: ['path'],
      },
      async run({ path: p, page: pn, query, region }, ctx) {
        const file = cleanPath(p);
        const entry = await openDoc(ctx, file);
        const cfg = settings(ctx);
        const norm = (s) => s.toLowerCase().replace(/[\u2018\u2019\u2032]/g, "'").replace(/[\u201c\u201d\u2033]/g, '"').replace(/\s+/g, ' ');
        const terms = query ? String(query).split('|').map((t) => norm(t.trim())).filter(Boolean) : null;
        const pages = pn ? [Math.round(pn)] : terms ? Array.from({ length: entry.doc.numPages }, (_, i) => i + 1) : [1];
        // OCR confuses look-alike characters, so match those loosely on scanned pages.
        const loose = (s) => s.replace(/[0o]/g, 'o').replace(/[1il|!]/g, 'i').replace(/5/g, 's').replace(/8/g, 'b');
        const started = Date.now();
        const out = [];
        let count = 0, empty = 0, ocrPages = 0, unsearched = [];
        for (const n of pages) {
          const page = await getPage(entry, n);
          const grid = gridFor(page, cfg.gridCells);
          // OCR is slow (seconds per page), so stop starting new pages before the tool times out.
          // Pages done so far are cached, so calling again carries on where this left off.
          const layer = await pageText(entry, page);
          if (!layer.length && !entry.ocr.has(n) && canOcr(ctx) && Date.now() - started > OCR_BUDGET_MS) { unsearched.push(n); continue; }
          const all = layer.length ? layer : await pageText(entry, page, ctx);
          if (all.ocr) ocrPages++;
          let lines = all;
          if (!lines.length) { empty++; continue; }
          if (region) { const box = parseRegion(region, grid); lines = lines.filter((l) => inBox(l, box)); }
          if (terms) {
            const match = all.ocr ? (l) => terms.some((t) => loose(norm(l.text)).includes(loose(t))) : (l) => terms.some((t) => norm(l.text).includes(t));
            lines = lines.filter(match);
          }
          if (!lines.length) continue;
          out.push(`--- Page ${n} (${sheetTitle(all)})${all.ocr ? ' [scanned: text read by OCR, may contain misread characters]' : ''} ---`);
          for (const l of lines) {
            if (count >= cfg.maxTextLines) break;
            out.push(fmtLine(grid, l));
            // For a search hit, show the rest of its row too: that's how schedules and tables are read.
            const row = terms && rowText(all, l);
            if (row) out.push(`    same row: ${row}`);
            // ...and what is written just under it (a room's area, a tag's description).
            const under = terms && all.find((u) => u !== l && u.fy > l.fy && (u.fy - l.fy) < l.tol * 4 && Math.abs(u.fx - l.fx) < l.tol * 4);
            if (under) out.push(`    just below: ${under.text}`);
            count++;
          }
          if (count >= cfg.maxTextLines) { out.push(`... stopped at ${cfg.maxTextLines} lines. Narrow it with region or query.`); break; }
        }
        const later = unsearched.length ? `\nNot searched yet (OCR takes time on scanned pages): pages ${unsearched.join(', ')}. Call pdf_text again with the same query to search them.` : '';
        if (empty === pages.length) return `No text found on ${pages.length > 1 ? 'these pages' : 'this page'} (scanned${canOcr(ctx) ? ', and OCR found nothing' : ''}). Read ${pages.length > 1 ? 'them' : 'it'} with pdf_view and zoom into regions.`;
        if (!out.length) return (terms ? `No text matching "${query}"${pn ? ` on page ${pn}` : ''}.${ocrPages ? ' Some pages were read by OCR, which can miss or misread text, so also look with pdf_view.' : ' Text drawn as shapes (common in some CAD exports) is not searchable: look with pdf_view instead.'}` : 'No text in that region.') + later;
        return `Positions: [cell] text @ x,y% of the page. Use the cell with pdf_view to see it.\n${out.join('\n')}${later}`;
      },
    },
    {
      name: 'pdf_table',
      description: 'Read a schedule or table (equipment, fan, RTU, register/grille, door, panel schedules...) as rows and columns. Give the title, e.g. "ROOFTOP" or "EXHAUST FAN SCHEDULE". Without a page it searches every page. Without a title it lists the tables on the page. Needs a PDF with a text layer.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Full path of the PDF file.' },
          title: { type: 'string', description: 'Words from the table title, not case sensitive.' },
          page: { type: 'integer', description: 'Page number. Omit to search all pages for the title.' },
          region: { type: 'string', description: 'Instead of a title: the part of the page the table is in, like "B4:D5".' },
        },
        required: ['path'],
      },
      async run({ path: p, title, page: pn, region }, ctx) {
        const file = cleanPath(p);
        const entry = await openDoc(ctx, file);
        const cfg = settings(ctx);
        const isTitle = (l) => /(SCHEDULE|TABLE|CALCULATIONS?|LEGEND|CONDITIONS|EQUIPMENT|EQUIVALENT)S?:?\s*$/i.test(l.text) && l.text.length < 50 && !l.rotated;
        const pages = pn ? [Math.round(pn)] : Array.from({ length: entry.doc.numPages }, (_, i) => i + 1);
        const out = [];
        const found = [];
        for (const n of pages) {
          const page = await getPage(entry, n);
          const grid = gridFor(page, cfg.gridCells);
          const lines = await pageText(entry, page, pn ? ctx : null);
          if (!lines.length) continue;
          const sheet = sheetTitle(lines);
          if (region) {
            const box = parseRegion(region, grid);
            out.push(`=== Page ${n} (${sheet}), region ${box.label} ===`, ...layoutTable(lines.filter((l) => inBox(l, box) && !l.rotated)));
            continue;
          }
          if (!title) {
            const titles = lines.filter(isTitle);
            out.push(`Tables on page ${n} (${sheet}):`, ...(titles.length ? titles.map((l) => `[${cellName(grid, l.fx, l.fy)}] ${l.text}`) : ['(none found by title; give a region instead)']));
            continue;
          }
          const want = title.toLowerCase().replace(/\s+/g, ' ').trim();
          for (const t of lines.filter((l) => !l.rotated && l.text.toLowerCase().includes(want))) found.push({ t, n, lines, grid, sheet });
        }
        if (title && !region) {
          // Prefer real titles ("... SCHEDULE") over passing mentions in notes; then the biggest text.
          const titled = found.filter((f) => isTitle(f.t));
          const use = (titled.length ? titled : found).sort((a, b) => b.t.size - a.t.size).slice(0, 4);
          use.sort((a, b) => a.n - b.n || a.t.fy - b.t.fy);
          for (const { t, n, lines, grid, sheet } of use) {
            // Ruled tables (the usual CAD schedule) are read from their border lines; otherwise guess from text layout.
            const ruled = ruledTable(await pageRules(ctx, entry, await getPage(entry, n)), t);
            const body = ruled ? layoutRuled(lines, ruled, t) : layoutTable(tableFromTitle(lines, t));
            if (body.length < 2) continue;
            out.push(`=== ${t.text}: page ${n} (${sheet}), cell ${cellName(grid, t.fx, t.fy)}${ruled ? '' : ' (no borders found; columns guessed from text positions)'} ===`, ...body, '');
          }
        }
        if (!out.length) return title ? `No table titled "${title}" found${pn ? ` on page ${pn}` : ''}. Call pdf_table without a title to list the tables on a page, or give a region.` : 'No text on that page (scanned?). Use pdf_view.';
        return `${out.join('\n').trim()}\n\nColumns are separated by |. Multi-line headers appear as several rows; empty cells are blank. Check odd values with pdf_view on the cell given.`;
      },
    },
    {
      name: 'pdf_measure',
      description: 'Measure real lengths on a drawing, using its scale (e.g. 1/8" = 1\'-0"). Give a region containing a duct: it finds runs drawn as two parallel lines and returns each run\'s length in feet and its width in inches (for a round duct, the width is its diameter), with the nearest label. Or give from and to (x,y in percent of the page) to measure a straight distance. Needs a vector PDF, not a scan.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Full path of the PDF file.' },
          page: { type: 'integer', description: 'Page number.' },
          region: { type: 'string', description: 'Where to look: "D3:F4", "E3", or "x,y,w,h" percent. Keep it to the duct and a little around it.' },
          near: { type: 'string', description: 'Instead of region: words on the drawing to measure around, e.g. "supply duct|22\\"ø". Finds those labels on the page and measures the runs around them.' },
          from: { type: 'string', description: 'Instead of finding runs: start point "x,y" in percent of the page.' },
          to: { type: 'string', description: 'End point "x,y" in percent of the page.' },
          scale: { type: 'string', description: 'Only if the sheet has no readable scale: e.g. 1/8"=1\'-0".' },
          min_width_in: { type: 'number', description: 'Smallest duct width to report, inches. Default 6.' },
          max_width_in: { type: 'number', description: 'Largest duct width to report, inches. Default 90.' },
        },
        required: ['path', 'page'],
      },
      async run({ path: p, page: pn, region, near, from, to, scale, min_width_in = 6, max_width_in = 90 }, ctx) {
        const file = cleanPath(p);
        const entry = await openDoc(ctx, file);
        const page = await getPage(entry, pn);
        const grid = gridFor(page, settings(ctx).gridCells);
        const lines = await pageText(entry, page);
        // `near`: measure around labels found on the page (one cell around each, joined into one area).
        let nearNote = '';
        if (near && !region) {
          const terms = String(near).split('|').map((t) => t.trim().toLowerCase()).filter(Boolean);
          const hits = lines.filter((l) => terms.some((t) => l.text.toLowerCase().includes(t)));
          if (!hits.length) throw new Error(`No text matching "${near}" on page ${pn}. Try other words, or give a region.`);
          const cw = 1 / grid.cols, ch = 1 / grid.rows;
          const x0 = Math.max(0, Math.min(...hits.map((h) => h.fx)) - cw), x1 = Math.min(1, Math.max(...hits.map((h) => h.fx)) + cw);
          const y0 = Math.max(0, Math.min(...hits.map((h) => h.fy)) - ch), y1 = Math.min(1, Math.max(...hits.map((h) => h.fy)) + ch);
          region = `${(x0 * 100).toFixed(1)},${(y0 * 100).toFixed(1)},${((x1 - x0) * 100).toFixed(1)},${((y1 - y0) * 100).toFixed(1)}`;
          nearNote = `Labels found: ${hits.slice(0, 8).map((h) => `"${h.text.slice(0, 50)}" (${cellName(grid, h.fx, h.fy)})`).join('; ')}${hits.length > 8 ? ` and ${hits.length - 8} more` : ''}. Measured the area around them.\n`;
        }
        const box = region ? parseRegion(region, grid) : { x: 0, y: 0, w: 1, h: 1, label: 'whole page' };
        // Scale: given, or read from the sheet.
        let sc;
        if (scale) {
          sc = findScales([{ text: String(scale), fx: 0, fy: 0 }])[0];
          if (!sc) throw new Error(`Can't read the scale "${scale}". Write it like 1/8"=1'-0" or 1:100.`);
          sc = { ...sc, source: 'given' };
        } else {
          const all = findScales(lines);
          if (!all.length) throw new Error('No scale found on this sheet (or it is a scan). Find the drawing\'s scale (look under the drawing title with pdf_view) and pass it as scale, e.g. 1/8"=1\'-0".');
          sc = { ...pickScale(all, box), source: 'sheet' };
          const others = [...new Set(all.map((s) => s.text))].filter((t) => t !== sc.text);
          if (others.length) sc.note = `Other scales on this sheet: ${others.slice(0, 4).join(', ')}. If the duct's drawing uses one of those, pass it as scale.`;
        }
        let ptPerFt = 72 / sc.ftPerIn; // page points per real foot
        const headFor = () => `Scale ${sc.text} (${sc.source === 'given' ? 'given' : `from the label at ${cellName(grid, sc.fx, sc.fy)}`}): 1 inch on paper = ${+sc.ftPerIn.toFixed(3)} ft.${sc.note ? ` ${sc.note}` : ''}`;

        if (from && to) {
          const pt = (s) => { const n = String(s).split(',').map(Number); if (n.length !== 2 || n.some((x) => !Number.isFinite(x))) throw new Error(`Can't read point "${s}": use "x,y" in percent.`); return [n[0] / 100 * grid.width, n[1] / 100 * grid.height]; };
          const [a, b] = [pt(from), pt(to)];
          const ft = Math.hypot(b[0] - a[0], b[1] - a[1]) / ptPerFt;
          return `${headFor()}\nStraight distance ${cellName(grid, a[0] / grid.width, a[1] / grid.height)} to ${cellName(grid, b[0] / grid.width, b[1] / grid.height)}: ${ft.toFixed(2)} ft (${ftIn(ft)}). Points read off an image are approximate: prefer measuring a drawn run with region.`;
        }
        if (!region) throw new Error('Give a region around the duct (e.g. "D3:F4"), or from and to points.');

        const rules = await pageRules(ctx, entry, page);
        if (!rules.S?.length) return `${headFor()}\nNo vector lines on this page (a scan?). Measure from the image with from/to points instead, or read written dimensions.`;
        const segs = linesIn(rules, box);
        // Duct sizes written in and around the region ("22"Ø", "36ø"): runs at those widths are preferred.
        const sizeRe = /(\d{1,2})\s*(?:"|''|in)?\s*(?:ø|Ø|dia\b|⌀)/i;
        const targets = [...new Set(lines.filter((t) => inBox(t, padBox(box, grid))).map((t) => (sizeRe.exec(t.text) || [])[1]).filter(Boolean).map(Number).filter((n) => n >= 12))]; // main duct runs are 12" and up
        // Several scales on the sheet: the right one makes drawn duct widths match the diameters written next
        // to them (e.g. a run labelled 22"Ø measures 22 in wide). Try each and keep the best match.
        let confirmed = '';
        if (!scale) {
          const cands = [...new Map(findScales(lines).map((s) => [s.ftPerIn, s])).values()];
          // A hit is a run with its own size label between its two sides (drafters write "22ø" in the duct),
          // and measuring that size at this scale.
          const sized = lines.map((t) => ({ t, n: Number((sizeRe.exec(t.text) || [])[1]) })).filter((x) => x.n >= 12);
          const scoreFor = (s) => {
            let hits = 0;
            for (const r of ductRuns(segs, 72 / s.ftPerIn, { minIn: min_width_in, maxIn: max_width_in, targets }).slice(0, 20)) {
              if (Math.abs(r.widthIn - Math.round(r.widthIn)) > 0.6 && !r.onTarget) continue;
              const lo = Math.min(r.l.off, r.m.off), hi = Math.max(r.l.off, r.m.off);
              const label = sized.find(({ t, n }) => {
                if (Math.abs(n - r.widthIn) > 1.5) return false;
                const px = t.fx * grid.width, py = t.fy * grid.height;
                const along = px * r.l.ux + py * r.l.uy, across = -px * r.l.uy + py * r.l.ux;
                return along >= r.a && along <= r.b && across >= lo - 2 && across <= hi + 2;
              });
              // Long runs measuring exactly the written size count most.
              if (label) hits += r.ft * (1.6 - Math.abs(label.n - r.widthIn));
            }
            return hits;
          };
          if (cands.length > 1) {
            const scored = cands.map((s) => ({ s, hits: scoreFor(s) })).sort((a, b) => b.hits - a.hits);
            if (scored[0].hits > 0 && scored[0].s.ftPerIn !== sc.ftPerIn && scored[0].hits > (scored.find((x) => x.s.ftPerIn === sc.ftPerIn)?.hits || 0)) {
              sc = { ...scored[0].s, source: 'sheet' };
              confirmed = ` Chosen because duct widths match the sizes written next to them.`;
            } else if (scored.find((x) => x.s.ftPerIn === sc.ftPerIn)?.hits) confirmed = ' Duct widths match the sizes written next to them, which confirms the scale.';
          } else if (cands.length === 1 && scoreFor(sc)) confirmed = ' Duct widths match the sizes written next to them, which confirms the scale.';
        }
        const ppf = 72 / sc.ftPerIn;
        if (sc.source === 'sheet') { const others = [...new Set(findScales(lines).map((x) => x.text))].filter((t) => t !== sc.text); sc.note = others.length ? `Other scales on this sheet: ${others.slice(0, 4).join(', ')}. If the duct's drawing uses one of those, pass it as scale.` : ''; }
        const runs = ductRuns(segs, ppf, { minIn: min_width_in, maxIn: max_width_in, targets });
        if (!runs.length) return `${headFor()}${confirmed}\nNo duct-like runs (two parallel lines ${min_width_in}-${max_width_in} in apart) in ${box.label}. Try a larger region, or check the scale.`;
        // Label each run with the nearest text (duct sizes, tags, notes).
        const labelFor = (r) => {
          const mid = (r.a + r.b) / 2;
          const off = (r.l.off + r.m.off) / 2;
          const mx = (mid * r.l.ux - off * r.l.uy) / grid.width, my = (mid * r.l.uy + off * r.l.ux) / grid.height;
          const near = lines.filter((t) => Math.hypot(t.fx - mx, (t.fy - my) * grid.height / grid.width) < 0.06)
            .sort((p, q) => (/[ø"]|duct|cfm|supply|return|exhaust/i.test(q.text) - /[ø"]|duct|cfm|supply|return|exhaust/i.test(p.text)) || Math.hypot(p.fx - mx, p.fy - my) - Math.hypot(q.fx - mx, q.fy - my));
          return { mx, my, label: near.slice(0, 2).map((t) => `"${t.text}"`).join(', ') };
        };
        const dir = (ang) => { const d = Math.round(ang * 180 / Math.PI) % 180; return d === 0 ? 'horizontal' : d === 90 ? 'vertical' : `${d}°`; };
        const out = runs.slice(0, 15).map((r, i) => {
          const { mx, my, label } = labelFor(r);
          const end = (t) => { const off = (r.l.off + r.m.off) / 2; return cellName(grid, (t * r.l.ux - off * r.l.uy) / grid.width, (t * r.l.uy + off * r.l.ux) / grid.height); };
          return `${i + 1}. ${r.onTarget ? `[MATCHES WRITTEN SIZE ${r.onTarget}"Ø] ` : ''}${r.ft.toFixed(2)} ft (${ftIn(r.ft)}) long, ${Math.round(r.widthIn)} in wide, ${dir(r.l.ang)}, ${end(r.a)} to ${end(r.b)}${label ? `; nearby text: ${label}` : ''}`;
        });
        return `${headFor()}${confirmed}\n${nearNote}Runs drawn as two parallel lines in ${box.label}, longest first (lengths are as drawn, end to end; a duct can be several runs joined by elbows):\n${out.join('\n')}${runs.length > 15 ? `\n… ${runs.length - 15} shorter runs not shown: narrow the region.` : ''}\nWalls and other ducts show up too: pick the runs whose width and label match the duct you want.`;
      },
    },
    {
      name: 'pdf_count_tags',
      description: 'Count tags on a drawing and read the number written under each, e.g. diffuser and grille tags (type letter over CFM). Give the tag names from the schedule, like "A,B,C,R,R1,EX", or equipment marks like "RTU-1,RTU-2,EF-1". Returns how many of each, the values found under them, and totals. Use this instead of counting by eye.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Full path of the PDF file.' },
          page: { type: 'integer', description: 'Page number of the plan sheet.' },
          tags: { type: 'string', description: 'Comma-separated tag names to count, exactly as written on the drawing.' },
          region: { type: 'string', description: 'Only count in this part of the page, like "C2:F5".' },
        },
        required: ['path', 'page', 'tags'],
      },
      async run({ path: p, page: pn, tags, region }, ctx) {
        const file = cleanPath(p);
        const entry = await openDoc(ctx, file);
        const page = await getPage(entry, pn);
        const grid = gridFor(page, settings(ctx).gridCells);
        let lines = await pageText(entry, page, ctx);
        if (!lines.length) return 'No text on this page, so tags cannot be counted. Look with pdf_view.';
        const all = lines;
        if (region) { const box = parseRegion(region, grid); lines = lines.filter((l) => inBox(l, box)); }
        const wanted = String(tags).split(/[,;\s]+/).map((t) => t.trim().toUpperCase()).filter(Boolean);
        const out = [`Page ${pn} (${sheetTitle(all)})${region ? `, region ${region}` : ''}${all.ocr ? ' [OCR: counts may be off]' : ''}:`];
        let grand = 0, grandN = 0;
        for (const tag of wanted) {
          const hits = lines.filter((l) => l.text.toUpperCase() === tag);
          if (!hits.length) { out.push(`${tag}: none found`); continue; }
          const values = new Map();
          let sum = 0, withVal = 0;
          for (const h of hits) {
            // The value sits just under the tag (inside the same symbol): a plain number.
            const v = all.filter((u) => /^\d[\d,]*$/.test(u.text) && u.fy > h.fy && u.fy - h.fy < h.tol * 4 && Math.abs(u.fx - h.fx) < h.tol * 3)
              .sort((a, b) => (a.fy - h.fy) - (b.fy - h.fy))[0];
            const key = v ? v.text : '(no number)';
            values.set(key, (values.get(key) || 0) + 1);
            if (v) { sum += Number(v.text.replace(/,/g, '')); withVal++; }
          }
          const parts = [...values.entries()].sort((a, b) => b[1] - a[1]).map(([k, c]) => `${c} x ${k}`);
          out.push(`${tag}: ${hits.length} found${withVal ? `, values under them: ${parts.join(', ')}; total ${sum.toLocaleString('en-US')}` : ''}`);
          out.push(`    at cells: ${[...new Set(hits.map((h) => cellName(grid, h.fx, h.fy)))].join(' ')}`);
          grand += sum; grandN += hits.length;
        }
        if (wanted.length > 1) out.push(`All listed tags: ${grandN} found${grand ? `, values total ${grand.toLocaleString('en-US')}` : ''}.`);
        out.push('Counts come from the PDF text. A tag drawn as shapes, or written differently (e.g. "A-1"), is not counted: spot-check with pdf_view.');
        return out.join('\n');
      },
    },
  ],

  async deactivate() {
    for (const e of docs.values()) close(e);
    docs.clear();
  },
};
