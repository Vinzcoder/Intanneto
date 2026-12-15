#!/usr/bin/env node
// Intaanetto - terminal web browser. Node 18+, built-in modules only.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

// ---------------- headless Chromium (JavaScript + CSS) ----------------
const chrome = (() => {
// Drives a system Chromium over --remote-debugging-pipe. Built-in modules only.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

// Linux: look for a Chromium-based browser in PATH (or set CHROME=/path/to/browser)
function find() {
  const names = ['chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome',
    'brave', 'brave-browser', 'microsoft-edge-stable', 'vivaldi-stable'];
  const dirs = (process.env.PATH || '').split(path.delimiter);
  return [process.env.CHROME, ...names.flatMap(n => dirs.map(d => path.join(d, n)))]
    .find(f => f && fs.existsSync(f));
}
const bin = find();
const styles = [];          // global table of ANSI style codes
const sleep = ms => new Promise(r => setTimeout(r, ms));
let proc = null, seq = 0, gen = 0;
const pending = new Map();

function start() {
  if (proc) return;
  const child = spawn(bin, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
    '--disable-gpu', '--window-size=1100,900', `--user-data-dir=${path.join(os.homedir(), '.intaanetto', 'chrome')}`],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  proc = child;
  const dead = () => {
    if (proc === child) proc = null;
    for (const p of pending.values()) p.reject(new Error('Chromium stopped (is another Intaanetto open?)'));
    pending.clear();
  };
  child.on('exit', dead).on('error', dead);
  child.stdio[3].on('error', () => {});
  let buf = '';
  child.stdio[4].setEncoding('utf8');
  child.stdio[4].on('data', chunk => {
    const parts = (buf + chunk).split('\0');
    buf = parts.pop();
    for (const raw of parts) {
      const m = JSON.parse(raw);
      if (m.method === 'Page.javascriptDialogOpening')
        send('Page.handleJavaScriptDialog', { accept: false }, m.sessionId).catch(() => {});
      const p = pending.get(m.id);
      if (!p) continue;
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    }
  });
}
function send(method, params = {}, sessionId) {
  return new Promise((resolve, reject) => {
    if (!proc) return reject(new Error('Chromium is not running'));
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Page timed out')); }, 20000);
    pending.set(id, {
      resolve: v => { clearTimeout(timer); resolve(v); },
      reject: e => { clearTimeout(timer); reject(e); },
    });
    proc.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

async function session(t) {
  start();
  if (t.cdp?.proc === proc) return t.cdp.sid;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId);
  // keep target=_blank and popups inside the same tab
  await send('Page.addScriptToEvaluateOnNewDocument', { source: "addEventListener('click', e => { const a = e.target.closest?.('a[target=_blank]'); if (a) a.target = '_self'; }, true); window.open = u => { if (u) location.href = u; return null; };" }, sessionId);
  const { userAgent } = await send('Browser.getVersion');
  await send('Network.setUserAgentOverride', { userAgent: userAgent.replace('Headless', '') }, sessionId);
  t.cdp = { proc, sid: sessionId, targetId };
  return sessionId;
}
async function js(t, expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, t.cdp.sid);
  if (r.exceptionDetails) throw new Error('Page script error');
  return r.result.value;
}
// wait until loaded and the DOM stops growing
async function settle(t) {
  let last = -1;
  await sleep(300);
  for (let i = 0; i < 30; i++) {
    const n = await js(t, 'document.readyState === "complete" ? document.body?.innerHTML.length || 0 : -1').catch(() => -1);
    if (n >= 0 && n === last) return;
    last = n;
    await sleep(300);
  }
}

// runs inside the page: DOM + computed CSS -> styled text
function snapshot(cols, cw, ch) {
  const items = [], frags = [], pics = [];
  window.__it = [];
  const clean = s => String(s).replace(/[\x00-\x1F\x7F-\x9F\uE000-\uF8FF\u{F0000}-\u{FFFFD}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const label = el => clean(el.getAttribute('aria-label') || el.title || el.getAttribute('alt') || el.querySelector('[aria-label],[title],img[alt]')?.getAttribute('alt') || el.querySelector('[aria-label]')?.getAttribute('aria-label') || '').slice(0, 40);

  // make every character exactly one terminal cell, so the browser's own layout fits the grid
  const probe = document.createElement('span'), fs = cw / 0.6;
  probe.textContent = 'M'.repeat(100);
  probe.style.cssText = `position:absolute;white-space:pre;font:${fs}px monospace`;
  document.body.append(probe);
  const spacing = cw - probe.getBoundingClientRect().width / 100;
  probe.remove();
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`*,*::before,*::after{font:${fs}px/${ch}px monospace!important;letter-spacing:${spacing}px!important;word-spacing:0!important}
    a[data-n]::after,summary[data-n]::after,[role=button][data-n]::after,[onclick][data-n]::after{content:" (" attr(data-n) ")"!important}
    button[data-n]::before{content:"[ "!important} button[data-n]::after{content:" ] (" attr(data-n) ")"!important}`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

  const seen = el => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const media = el => /^(IMG|VIDEO|CANVAS|IFRAME)$/.test(el.tagName);
  const marked = [];
  for (const el of document.querySelectorAll('a[href],button,summary,[role=button],[onclick],input,textarea,select,img,video,canvas,iframe,audio')) {
    const r = el.getBoundingClientRect(), tag = el.tagName;
    if (tag !== 'AUDIO' && (!seen(el) || r.width < 2 || r.height < 2 || el.type === 'hidden')) continue;
    if (media(el) && (r.width < 48 || r.height < 32)) continue;
    const field = /^(INPUT|TEXTAREA|SELECT)$/.test(tag), link = tag === 'A';
    if (!field && !media(el) && tag !== 'AUDIO' && !clean(el.innerText) && !label(el) && !el.querySelector('img,video,canvas')) continue;
    const toggle = field && /^(checkbox|radio|submit|button|reset|image)$/.test(el.type);
    const url = link && /^https?:/.test(el.href) ? el.href : null;
    const audio = tag === 'AUDIO' || url && /\.(mp3|ogg|oga|wav|flac|m4a|aac|opus)(\?|$)/i.test(url);
    const kind = audio ? 'audio' : media(el) ? 'media' : field && !toggle ? 'input' : 'click';
    window.__it.push(el);
    items.push({ kind, url, video: tag === 'VIDEO', secret: el.type === 'password', label: url || label(el) || el.name || tag.toLowerCase() });
    el.setAttribute('data-n', items.length);
    marked.push(el);
  }

  const add = (x, y, text) => {
    if (text && x + scrollX > -cw && x < innerWidth) frags.push({ x: Math.max(0, x + scrollX), y: y + scrollY, text });
  };
  const range = document.createRange();
  const text = (node, upper) => {
    const re = /\S+/g;
    let m, run;
    const flush = () => run && add(run.left, run.mid, run.text);
    while ((m = re.exec(node.nodeValue))) {
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      const r = range.getBoundingClientRect(), word = clean(upper ? m[0].toUpperCase() : m[0]);
      if (!r.width || !word) continue;
      const mid = r.top + r.height / 2;
      if (run && Math.abs(mid - run.mid) < ch / 2 && r.left >= run.right - 1 && r.left - run.right < cw * 1.5) { run.text += ' ' + word; run.right = r.right; }
      else { flush(); run = { left: r.left, right: r.right, mid, text: word }; }
    }
    flush();
  };
  const walk = el => {
    const s = getComputedStyle(el), tag = el.tagName.toUpperCase(), r = el.getBoundingClientRect(), n = el.getAttribute('data-n');
    if (tag === 'AUDIO') return add(r.left, frags.length ? frags[frags.length - 1].y - scrollY + ch : ch, `♪ ${items[n - 1]?.label || 'audio'} (${n})`);
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG)$/.test(tag) || s.display === 'none' || s.opacity === '0') return;
    if (s.position === 'absolute' && s.clip !== 'auto') return;
    const shown = s.visibility !== 'hidden';
    if (media(el)) {
      if (!n) return;
      if (tag === 'IMG' && pics.length < 24) {
        const w = Math.max(2, Math.min(cols, Math.round(r.width / cw))), h = Math.max(1, Math.min(30, Math.round(r.height / ch)));
        const mark = String.fromCharCode(0xE100 + pics.length);
        pics.push({ el, cols: w, rows: h });
        for (let i = 0; i < h; i++) add(r.left, r.top + (i + 0.5) * ch, mark.repeat(w) + (i === h - 1 && !el.closest('a[href],button') ? ` (${n})` : ''));
        return;
      }
      const w = Math.max(12, Math.min(cols, Math.round(r.width / cw))), h = Math.min(30, Math.round(r.height / ch));
      const name = `${tag === 'VIDEO' ? '▶ video' : tag === 'IMG' ? 'image' : tag.toLowerCase()} (${n}) ${label(el)}`.slice(0, w - 2);
      if (h < 3) return add(r.left, r.top + ch / 2, `[${name}]`);
      for (let i = 0; i < h; i++) {
        const mid = i === (h >> 1) ? name : '';
        const pad = Math.floor((w - 2 - mid.length) / 2);
        add(r.left, r.top + (i + 0.5) * ch, i === 0 ? '┌' + '─'.repeat(w - 2) + '┐' : i === h - 1 ? '└' + '─'.repeat(w - 2) + '┘'
          : '│' + ' '.repeat(pad) + mid + ' '.repeat(w - 2 - pad - mid.length) + '│');
      }
      return;
    }
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) {
      if (!n) return;
      const y = r.top + Math.min(r.height, ch * 2) / 2;
      if (/^(checkbox|radio)$/.test(el.type)) return add(r.left, y, `[${el.checked ? 'x' : ' '}](${n})`);
      if (/^(submit|button|reset|image)$/.test(el.type)) return add(r.left, y, `[ ${clean(el.value) || el.type} ] (${n})`);
      const value = el.type === 'password' ? '*'.repeat(el.value.length) : clean(el.value || el.placeholder || el.getAttribute('aria-label') || el.name);
      const room = Math.max(6, Math.round(r.width / cw) - 2 - n.length - 2);
      return add(r.left, y, `[${value.slice(0, room).padEnd(room, '_')}](${n})`);
    }
    if (tag === 'HR') return add(r.left, r.top, '─'.repeat(Math.max(1, Math.round(r.width / cw))));
    const start = frags.length;
    const kids = el.shadowRoot ? el.shadowRoot.childNodes : tag === 'SLOT' && el.assignedNodes().length ? el.assignedNodes() : el.childNodes;
    for (const k of kids) {
      if (k.nodeType === 1) walk(k);
      else if (k.nodeType === 3 && shown) text(k, s.textTransform === 'uppercase');
    }
    if (tag === 'LI' && s.listStyleType !== 'none' && frags.length > start) add(frags[start].x - scrollX - cw * 2, frags[start].y - scrollY, '•');
    if (!n || !shown) return;
    if (frags.length === start) add(r.left, r.top + r.height / 2, label(el));
    if (frags.length === start) return;
    const first = frags[start], last = frags[frags.length - 1];
    if (tag === 'A') for (const f of frags.slice(start)) f.text = '\uE000' + f.text + '\uE001';
    if (tag === 'BUTTON') { first.text = '[ ' + first.text; last.text += ' ]'; }
    last.text += ` (${n})`;
  };
  walk(document.body);
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter(x => x !== sheet);
  marked.forEach(el => el.removeAttribute('data-n'));

  // fragment position in px -> row and column
  const len = t => [...t.replace(/[\uE000\uE001]/g, '')].reduce((a, c) => a + (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFF00-\uFF60]/.test(c) ? 2 : 1), 0);
  frags.sort((a, b) => a.y - b.y || a.x - b.x);
  const byRow = new Map();
  for (const f of frags) {
    const k = Math.max(0, Math.round(f.y / ch - 0.5));
    if (!byRow.has(k)) byRow.set(k, []);
    byRow.get(k).push(f);
  }
  const rows = [...byRow].sort((a, b) => a[0] - b[0]).map(([k, list]) => ({ k, list }));
  const out = [];
  let prev = -1;
  for (const row of rows) {
    const at = row.k;
    for (let i = Math.min(at - prev - 1, 4); i > 0; i--) out.push('');
    prev = at;
    let line = '', n = 0;
    for (const f of row.list.sort((a, b) => a.x - b.x)) {
      let col = Math.round(f.x / cw);
      if (col < n) col = n + 1;
      line += ' '.repeat(col - n) + f.text;
      n = col + len(f.text);
    }
    out.push(line);
  }
  const shots = pics.map(p => { const r = p.el.getBoundingClientRect(); return { x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height, cols: p.cols, rows: p.rows }; });
  return { title: clean(document.title), url: location.href, text: out.join('\n').replace(/^\n+/, ''), items, table: [], media: shots };
}

function png(buf) {
  let pos = 8, w, h, ch;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos), type = buf.toString('latin1', pos + 4, pos + 8), d = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[d[9]]; }
    if (type === 'IDAT') idat.push(d);
    pos += len + 12;
  }
  const raw = require('zlib').inflateSync(Buffer.concat(idat)), row = w * ch, px = Buffer.alloc(row * h);
  for (let y = 0, i = 0; y < h; y++) {
    const f = raw[i++];
    for (let x = 0; x < row; x++, i++) {
      const o = y * row + x, a = x >= ch ? px[o - ch] : 0, b = y ? px[o - row] : 0, c = x >= ch && y ? px[o - row - ch] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      px[o] = raw[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
    }
  }
  return { w, h, ch, px };
}
const style = code => {
  const full = `\x1b[${code}m`;
  let i = styles.indexOf(full);
  if (i < 0) i = styles.push(full) - 1;
  return String.fromCodePoint(0xF0000 + i);
};
async function shot(t, m, maxW, maxH, enlarge) {
  let w = Math.max(1, Math.min(maxW, enlarge ? maxW : Math.round(m.w / 8)));
  let h = Math.max(1, Math.round(m.h / m.w * w / 2));
  if (h > maxH) { h = maxH; w = Math.max(1, Math.min(maxW, Math.round(h * 2 * m.w / m.h))); }
  if (m.cols && !enlarge) { w = m.cols; h = m.rows; }
  await send('Page.bringToFront', {}, t.cdp.sid);
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true,
    clip: { x: m.x, y: m.y, width: m.w, height: m.h, scale: w / m.w } }, t.cdp.sid);
  const img = png(Buffer.from(r.data, 'base64'));
  const gray = (x, y) => {
    const o = (Math.floor(y * img.h / (h * 2)) * img.w + Math.floor(x * img.w / w)) * img.ch;
    const v = img.ch < 3 ? img.px[o] : 0.299 * img.px[o] + 0.587 * img.px[o + 1] + 0.114 * img.px[o + 2];
    return Math.round(v / 11) * 11;
  };
  return Array.from({ length: h }, (_, y) => {
    let line = '\uE001', last = '';
    for (let x = 0; x < w; x++) {
      const a = gray(x, y * 2), b = gray(x, y * 2 + 1), code = `38;2;${a};${a};${a};48;2;${b};${b};${b}`;
      if (code !== last) line += style(last = code);
      line += '▀';
    }
    return line + style('0');
  });
}
async function frame(t, i, maxW, maxH) {
  const m = await js(t, `{ const e = window.__it[${i}];
    if (e.tagName === 'VIDEO') { e.muted = false; e.play().catch(() => {}); }
    const r = e.getBoundingClientRect(); ({ x: r.x + scrollX, y: r.y + scrollY, w: r.width, h: r.height }); }`);
  return shot(t, m, maxW, maxH, true);
}
async function read(t) {
  // lay the page out like a browser window the size of this terminal (at least 800px wide)
  const grid = Math.max(40, (process.stdout.columns || 80) - 2);
  const cw = Math.max(cell.w, 800 / grid), ch = cw * cell.h / cell.w;
  await send('Emulation.setDeviceMetricsOverride', { width: Math.round(grid * cw), height: Math.round(Math.max(10, (process.stdout.rows || 24) - 4) * ch), deviceScaleFactor: 1, mobile: false }, t.cdp.sid);
  t.view = null;
  await sleep(250);
  const s = await js(t, `(${snapshot})(${grid}, ${cw}, ${ch})`);
  const remap = s.table.map(style);
  let text = s.text.replace(/[\u{F0000}-\u{FFFFD}]/gu, c => remap[c.codePointAt(0) - 0xF0000]);
  // draw each picture into the space reserved for it
  for (const [i, m] of s.media.entries()) {
    const art = await shot(t, m, m.cols, m.rows).catch(() => []);
    let row = 0;
    text = text.replace(new RegExp(String.fromCharCode(0xE100 + i) + '+', 'g'), run => art[row++] ?? ' '.repeat(run.length));
  }
  t.live = ++gen;
  return { url: s.url, title: s.title || s.url, text, items: s.items, links: s.items.map(i => i.url || i.label),
    web: true, gen, ok: true, scroll: 0 };
}
async function open(t, url) {
  await session(t);
  const r = await send('Page.navigate', { url }, t.cdp.sid);
  if (r.errorText) throw new Error(r.errorText);
  await settle(t);
  // load lazy images
  await js(t, `(async () => {
    document.querySelectorAll('img[loading=lazy]').forEach(i => i.loading = 'eager');
    for (let y = 0; y < Math.min(document.body?.scrollHeight || 0, 8000); y += 800) { scrollTo(0, y); await new Promise(r => setTimeout(r, 80)); }
    scrollTo(0, 0);
  })()`).catch(() => {});
  await settle(t);
  // wait for video frames, then stay quiet until the user presses play
  await js(t, `(async () => {
    for (let i = 0; i < 20 && [...document.querySelectorAll('video')].some(v => v.currentSrc && v.readyState < 2); i++) await new Promise(r => setTimeout(r, 150));
    document.querySelectorAll('video,audio').forEach(m => m.pause());
  })()`).catch(() => {});
  return read(t);
}
// play/pause one item, or (no index) everything on the page
async function toggle(t, i) {
  return js(t, `(async () => {
    const all = window.__au ||= [];
    let list;
    if (${i ?? -1} >= 0) {
      let e = window.__it[${i ?? -1}];
      if (e.tagName === 'A') { e = e.__a ||= new Audio(e.href); if (!all.includes(e)) all.push(e); }
      list = [e];
    } else list = [...document.querySelectorAll('video,audio'), ...all];
    if (!list.length) return 'No audio or video on this page';
    if (list.some(m => !m.paused)) { list.forEach(m => m.pause()); return 'Paused'; }
    const m = list.find(m => m.currentSrc || m.src) || list[0];
    m.muted = false; m.volume = 1;
    try { await m.play(); return 'Playing (m = pause)'; } catch (e) { return 'Cannot play: ' + e.name; }
  })()`);
}
const pause = t => js(t, `document.querySelectorAll('video,audio').forEach(m => m.pause())`).catch(() => {});
async function activate(t, i) {
  await js(t, `{ const e = window.__it[${i}]; e.removeAttribute('target'); e.click(); }`);
  await settle(t);
  return read(t);
}
async function fill(t, i, value) {
  const v = JSON.stringify(value);
  const isSelect = await js(t, `{ const e = window.__it[${i}]; e.focus();
    if (e.tagName === 'SELECT') {
      const o = [...e.options].find(o => o.text.toLowerCase().includes(${v}.toLowerCase()));
      if (o) { e.value = o.value; e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); }
    } else e.select?.();
    e.tagName === 'SELECT'; }`);
  if (!isSelect) {
    const sid = t.cdp.sid;
    await send('Input.insertText', { text: value }, sid);
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key }, sid);
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...key }, sid);
  }
  await settle(t);
  return read(t);
}
function close(t) {
  if (proc && t.cdp?.proc === proc) send('Target.closeTarget', { targetId: t.cdp.targetId }).catch(() => {});
}
const kill = () => proc?.kill();

const cdp = async (t, method, params) => send(method, params, await session(t));
async function load(t, url) {
  const r = await send('Page.navigate', { url }, await session(t));
  if (r.errorText) throw new Error(r.errorText);
}
return { available: !!bin, js, cdp, load, styles, toggle, pause, frame, open, read, activate, fill, close, kill };
})();

const DIR = path.join(os.homedir(), '.intaanetto');
const DB = path.join(DIR, 'index.json');
const MAX_DOCS = 3000;
const UA = 'Intaanetto/1.0';
const SEARCH = 'https://search.tiago.zip/?q=';
const out = process.stdout;

/* ---------------- search engine (inverted stats + BM25) ---------------- */
let docs = {};
try { docs = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch {}
const cache = new Map();
const tokenize = s => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

function addDoc(url, title, text) {
  delete docs[url];
  docs[url] = { title, text: text.replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}▀─]|\[\d+\]/gu, '').replace(/\s+/g, ' ').slice(0, 5000) };
  cache.delete(url);
  const keys = Object.keys(docs);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_DOCS))) delete docs[k];
}
function saveIndex() {
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(DB + '.tmp', JSON.stringify(docs), { mode: 0o600 });
    fs.renameSync(DB + '.tmp', DB);
  } catch (e) { status = 'Cannot save index: ' + e.message; }
}
function stats(url) {
  if (!cache.has(url)) {
    const d = docs[url], tf = new Map();
    const words = tokenize(d.text);
    for (const w of words) tf.set(w, (tf.get(w) || 0) + 1);
    // title and URL words weigh more
    for (const w of tokenize(d.title + ' ' + url)) tf.set(w, (tf.get(w) || 0) + 4);
    cache.set(url, { tf, len: words.length || 1 });
  }
  return cache.get(url);
}
function search(query) {
  const terms = [...new Set(tokenize(query))];
  const all = Object.keys(docs).map(url => ({ url, ...stats(url) }));
  const avg = all.reduce((a, d) => a + d.len, 0) / (all.length || 1);
  const df = terms.map(t => all.filter(d => d.tf.has(t)).length);
  return all.map(d => {
    let score = 0, hits = 0;
    terms.forEach((t, i) => {
      const f = d.tf.get(t);
      if (!f) return;
      hits++;
      const idf = Math.log(1 + (all.length - df[i] + 0.5) / (df[i] + 0.5));
      score += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.len / avg));
    });
    return { url: d.url, score: score * (hits / (terms.length || 1)) };
  }).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 20);
}

/* ---------------- fetch + HTML to text ---------------- */
const clean = s => s.replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”' };
const decode = s => clean(s.replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return ENT[e.toLowerCase()] ?? m;
  const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n <= 0x10FFFF ? String.fromCodePoint(n) : m;
}));
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decode(m[1] ?? m[2] ?? m[3]) : '';
};
const resolve = (href, base) => {
  try {
    const u = new URL(href, base);
    u.hash = '';
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch { return null; }
};

function parse(html, base) {
  const title = decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '').replace(/\s+/g, ' ').trim();
  html = html.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const links = [];
  let text = '', pre = false, href = null;
  const br = (n = 1) => {
    const have = text.length - text.replace(/\n+$/, '').length;
    if (text && have < n) text += '\n'.repeat(n - have);
  };
  for (const [tok] of html.matchAll(/<[a-zA-Z\/!][^>]*>|[^<]+|</g)) {
    if (tok[0] !== '<' || tok === '<') {
      let t = decode(tok);
      if (!pre) {
        t = t.replace(/\s+/g, ' ');
        if (/[\s]$/.test(text) || !text) t = t.replace(/^ /, '');
      }
      text += t;
      continue;
    }
    const close = tok[1] === '/';
    const name = (tok.match(/^<\/?([a-z0-9]+)/i) || [])[1]?.toLowerCase();
    if (name === 'a') {
      if (href) { links.push(href); text += `\uE001[${links.length}]`; href = null; }
      if (!close) { href = resolve(attr(tok, 'href'), base); if (href) text += '\uE000'; }
    } else if (/^h[1-6]$/.test(name)) { br(2); text += close ? '\uE003' : '\uE002'; if (close) br(2); }
    else if (name === 'br') text += '\n';
    else if (name === 'li') { if (!close) { br(); text += '• '; } }
    else if (name === 'pre') { br(2); pre = !close; }
    else if (/^(p|ul|ol|table|blockquote|article|section)$/.test(name)) br(2);
    else if (/^(div|tr|header|footer|nav|main|form|dt|dd)$/.test(name)) br();
    else if (/^(td|th)$/.test(name) && close) text += '  ';
    else if (name === 'img') { const a = attr(tok, 'alt'); if (a) text += `(img: ${a}) `; }
  }
  if (href) { links.push(href); text += `\uE001[${links.length}]`; }
  return { title, text: text.trim(), links };
}

async function download(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html,text/plain,*/*;q=0.5' },
    signal: AbortSignal.timeout(15000),
  });
  const type = res.headers.get('content-type') || '';
  if (type && !/text|html|xml|json/i.test(type)) {
    await res.body?.cancel();
    throw new Error('Unsupported content: ' + clean(type));
  }
  const chunks = [];
  let size = 0;
  for await (const c of res.body || []) {
    chunks.push(c);
    if ((size += c.length) > 2e6) break;
  }
  const buf = Buffer.concat(chunks);
  const charset = (type + buf.subarray(0, 2000)).match(/charset=["']?([\w-]+)/i)?.[1] || 'utf-8';
  let body;
  try { body = new TextDecoder(charset).decode(buf); } catch { body = buf.toString(); }
  const isHtml = /html/i.test(type) || /^\s*<(!doctype|html)/i.test(body);
  const page = isHtml ? parse(body, res.url) : { title: '', text: clean(body), links: [] };
  return { ...page, url: res.url, title: page.title || res.url, ok: res.ok, scroll: 0 };
}

/* ---------------- internal pages ---------------- */
const makePage = (url, title, text, links = []) => ({ url, title, text, links, scroll: 0 });
const FONT = {
  I: ['██╗', '██║', '██║', '██║', '██║', '╚═╝'],
  N: ['███╗   ██╗', '████╗  ██║', '██╔██╗ ██║', '██║╚██╗██║', '██║ ╚████║', '╚═╝  ╚═══╝'],
  T: ['████████╗', '╚══██╔══╝', '   ██║   ', '   ██║   ', '   ██║   ', '   ╚═╝   '],
  A: [' █████╗ ', '██╔══██╗', '███████║', '██╔══██║', '██║  ██║', '╚═╝  ╚═╝'],
  E: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '███████╗', '╚══════╝'],
  O: [' ██████╗ ', '██╔═══██╗', '██║   ██║', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
};
function home() {
  const w = Math.max(10, Math.min((out.columns || 80) - 4, 96));
  const size = s => [...s.replace(/[\uE000-\uE003]/g, '')].length;
  const center = (s, n = size(s)) => ' '.repeat(Math.max(0, Math.floor((w - n) / 2))) + s;
  const banner = word => FONT.I.map((_, i) => center([...word].map(c => FONT[c][i]).join('')));
  const inner = Math.min(w - 4, 60);
  const box = (name, rows) => [`┌─ ${name} ${'─'.repeat(Math.max(0, inner - name.length - 1))}┐`,
    ...rows.map(r => `│ ${r}${' '.repeat(Math.max(0, inner - size(r)))} │`),
    `└${'─'.repeat(inner + 2)}┘`].map(l => center(l, inner + 4));
  const typing = mode === 'search';
  const query = typing ? [...input].slice(-(inner - 6)).join('') + '█' : 'Search the web...   (press s)';
  const sites = ['https://en.wikipedia.org', 'https://news.ycombinator.com', 'https://github.com', 'https://nodejs.org'];
  const art = w >= 83 ? banner('INTAANETTO') : w >= 46 ? [...banner('INTAA'), ...banner('NETTO')] : [center('INTAANETTO')];
  return makePage('about:home', 'Home', [
    '', ...art, '',
    center('インターネット  ·  terminal browser by vin'),
    center(`JS + CSS ${chrome.available ? 'ON' : 'OFF (install chromium)'}  ·  indexed pages: ${Object.keys(docs).length}`), '',
    ...box('SEARCH · search.tiago.zip', ['', `⌕  ${query}`, '']), '',
    ...box('SHORTCUTS', sites.map((u, i) => `\uE000${u.slice(8)}\uE001[${i + 1}]`)), '',
    ...box('KEYS', [
      'g  URL / search        number+Enter  open', 't  new tab             x  close tab',
      'Tab  switch tab        b ]  back/forward', 'j k Space  scroll      r  reload   u  re-read',
      'h  home                q  quit', 's  search box          m  play / pause sound', '?  menu (or click ☰)   v  picture view', 'd  bookmark            B bookmarks  Y history']), '',
    ...box('LOCAL INDEX', [':local <words>   search it', ':crawl <site>    fill it      :forget   erase it']),
  ].join('\n'), sites);
}

function results(q) {
  const found = search(q);
  const links = found.map(r => r.url);
  const body = found.map((r, i) => {
    const d = docs[r.url];
    const at = Math.max(0, d.text.toLowerCase().indexOf(tokenize(q)[0]) - 60);
    return `\uE000${d.title || r.url}\uE001[${i + 1}]\n${r.url}\n${d.text.slice(at, at + 180)}`;
  }).join('\n\n');
  return makePage('search:' + q, 'Search: ' + q,
    `\uE002Results for "${q}"\uE003\n\n` + (body || 'Nothing in your index yet. Try  :crawl <site>'), links);
}

/* ---------------- tabs + navigation ---------------- */
let tabs = [], cur = 0, mode = 'normal', input = '', caret = 0, num = '', newTabLink = false, status = '', field = 0, secret = false;
const tab = () => tabs[cur];
const page = () => tab().hist[tab().pos];

function newTab() {
  tabs.push({ hist: [home()], pos: 0, req: 0, loading: false });
  cur = tabs.length - 1;
}
function push(t, p) {
  t.hist.splice(t.pos + 1);
  t.hist.push(p);
  t.pos = t.hist.length - 1;
}
async function go(url, t = tab(), replace = false) {
  if (visual && /^https?:/i.test(url)) return visit(url, t, replace);
  const id = ++t.req;
  if (url.startsWith('about:') || url.startsWith('search:')) {
    const p = internal(url);
    if (replace) t.hist[t.pos] = p; else push(t, p);
    t.loading = false;
    return render();
  }
  t.loading = true; status = 'Loading ' + url; chrome.pause(t); render();
  try {
    const p = chrome.available && /^https?:/i.test(url) ? await chrome.open(t, url) : await download(url);
    if (id !== t.req) return;
    if (replace) t.hist[t.pos] = p; else push(t, p);
    if (p.ok) { addDoc(p.url, p.title, p.text); saveIndex(); remember(p.url, p.title); }
    status = p.ok ? '' : 'Server returned an error page';
  } catch (e) {
    if (id !== t.req) return;
    status = 'Failed: ' + (e.cause?.code || e.message);
  }
  t.loading = false;
  render();
}

// click or type into a live page (JavaScript runs in Chromium)
async function act(i, value) {
  const t = tab(), id = ++t.req;
  let p = page();
  t.loading = true; status = 'Working...'; render();
  try {
    if (t.live !== p.gen) { p = await chrome.open(t, p.url); t.hist[t.pos] = p; }
    const next = value === undefined ? await chrome.activate(t, i) : await chrome.fill(t, i, value);
    if (id !== t.req) return;
    if (next.url !== p.url) { push(t, next); addDoc(next.url, next.title, next.text); saveIndex(); }
    else { next.scroll = p.scroll; t.hist[t.pos] = next; }
    status = '';
  } catch (e) {
    if (id !== t.req) return;
    status = 'Failed: ' + e.message;
  }
  t.loading = false;
  render();
}
async function reread() {
  const t = tab(), p = page();
  if (!p.web || t.live !== p.gen) return go(p.url, t, true);
  try {
    const next = await chrome.read(t);
    next.scroll = p.scroll;
    t.hist[t.pos] = next;
  } catch (e) { status = 'Failed: ' + e.message; }
  render();
}

async function sound(i) {
  const t = tab(), p = page();
  try {
    if (!p.visual && t.live !== p.gen) { status = 'Press r to reload this page first'; return render(); }
    status = await chrome.toggle(t, i);
  } catch (e) { status = 'Failed: ' + e.message; }
  render();
}

let viewing = 0;
async function view(i) {
  const t = tab(), id = ++viewing;
  let p = page();
  mode = 'view';
  out.write('\x1b[H\x1b[2J Loading... (any key to close)');
  try {
    if (t.live !== p.gen) { p = await chrome.open(t, p.url); t.hist[t.pos] = p; }
    do {
      const art = await chrome.frame(t, i, (out.columns || 80) - 2, (out.rows || 24) - 2);
      if (id !== viewing) return;
      out.write('\x1b[H' + art.map(l => ' ' + paint(l) + '\x1b[K').join('\r\n') + '\r\n\x1b[2m any key to close\x1b[0m\x1b[J');
      if (!p.items[i]?.video) break;
      await new Promise(r => setTimeout(r, 80));
    } while (id === viewing);
  } catch (e) {
    if (id !== viewing) return;
    mode = 'normal'; status = 'Failed: ' + e.message; render();
  }
}

let crawling = false;
async function crawl(start, limit) {
  if (crawling) { status = 'A crawl is already running'; return render(); }
  const first = resolve(/^https?:\/\//i.test(start) ? start : 'https://' + start);
  if (!first) { status = 'Bad URL'; return render(); }
  crawling = true;
  const { origin } = new URL(first);
  const blocked = [];
  try {
    const r = await fetch(origin + '/robots.txt', { signal: AbortSignal.timeout(8000) });
    let mine = false;
    for (const line of r.ok ? (await r.text()).split('\n') : []) {
      const [k, ...v] = line.split('#')[0].split(':');
      const val = v.join(':').trim();
      if (/^user-agent$/i.test(k.trim())) mine = val === '*';
      else if (mine && /^disallow$/i.test(k.trim()) && val) blocked.push(val.split('*')[0]);
    }
  } catch {}
  const queue = [first], seen = new Set(queue);
  let done = 0, tries = 0;
  while (queue.length && done < limit && tries++ < limit * 3) {
    const url = queue.shift();
    if (blocked.some(b => new URL(url).pathname.startsWith(b))) continue;
    try {
      const p = await download(url);
      if (!p.ok || new URL(p.url).origin !== origin) continue;
      addDoc(p.url, p.title, p.text);
      status = `Crawling ${++done}/${limit}: ${p.url}`;
      for (const l of p.links) {
        if (l.startsWith(origin + '/') && !seen.has(l) && !/\.(png|jpe?g|gif|zip|pdf|mp4)$/i.test(l)) { seen.add(l); queue.push(l); }
      }
    } catch {}
    render();
    await new Promise(r => setTimeout(r, 300));
  }
  crawling = false;
  saveIndex();
  status = `Crawl finished: ${done} pages indexed`;
  render();
}

function submit(raw) {
  const s = raw.trim();
  if (!s) return render();
  if (s.startsWith(':crawl ')) {
    const [, url, n] = s.split(/\s+/);
    return crawl(url, Math.min(Number(n) || 30, 200));
  }
  if (s.startsWith(':local ')) return go('search:' + s.slice(7));
  if (s === ':forget') { docs = {}; cache.clear(); saveIndex(); status = 'Index erased'; return render(); }
  if (/^(https?:\/\/|about:)/i.test(s)) return go(s);
  if (!/\s/.test(s) && !s.startsWith('?') && /^(localhost(:\d+)?|[^/]+\.[a-z]{2,}(:\d+)?|\d+(\.\d+){3}(:\d+)?)(\/|$)/i.test(s))
    return go((/^(localhost|127\.)/.test(s) ? 'http://' : 'https://') + s);
  return go(SEARCH + encodeURIComponent(s.replace(/^\?/, '')));
}

/* ---------------- rendering ---------------- */
const width = ch => {
  const c = ch.codePointAt(0);
  if ((c >= 0xE000 && c <= 0xE003) || c >= 0xF0000) return 0;
  if (/\p{Mn}|\u200D/u.test(ch)) return 0;
  return (c >= 0x1100 && c <= 0x115F) || (c >= 0x2E80 && c <= 0xA4CF) || (c >= 0xAC00 && c <= 0xD7A3) ||
    (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFF00 && c <= 0xFF60) || c >= 0x1F300 ? 2 : 1;
};
const STYLE = ['\x1b[4;97m', '\x1b[24;39m', '\x1b[1;97m', '\x1b[22;39m'];
const paint = s => s.replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, c => {
  const n = c.codePointAt(0);
  return n >= 0xF0000 ? chrome.styles[n - 0xF0000] : STYLE[n - 0xE000];
}) + '\x1b[0m';
const fit = (s, w) => {
  let r = '', n = 0;
  for (const ch of s.replace(/\s/g, ' ')) {
    if (n + width(ch) > w) break;
    r += ch; n += width(ch);
  }
  return r + ' '.repeat(Math.max(0, w - n));
};

function wrap(text, w) {
  const lines = [];
  let link = false, bold = false, css = '';
  for (const para of text.replace(/\t/g, '  ').split('\n')) {
    const open = () => (link ? '\uE000' : '') + (bold ? '\uE002' : '') + css;
    let line = open(), n = 0;
    for (let word of para.split(/(?<= )/)) {
      const size = [...word].reduce((a, c) => a + width(c), 0);
      if (n && n + size > w && size <= w) { lines.push(line); line = open(); n = 0; }
      for (const ch of word) {
        if (n + width(ch) > w) { lines.push(line); line = open(); n = 0; }
        line += ch; n += width(ch);
        if (ch.codePointAt(0) >= 0xF0000) css = ch;
        if (ch === '\uE000') link = true;
        if (ch === '\uE001') link = false;
        if (ch === '\uE002') bold = true;
        if (ch === '\uE003') bold = false;
      }
    }
    lines.push(line);
  }
  return lines;
}

const viewHeight = () => Math.max(1, (out.rows || 24) - 4);
function lines() {
  const p = page(), w = Math.max(10, p.web ? (out.columns || 80) - 2 : Math.min((out.columns || 80) - 4, 96));
  if (p.url === 'about:home') p.w = null;
  if (p.w !== w) {
    if (p.url === 'about:home') p.text = home().text; p.w = w; p.lines = wrap(p.text, w); }
  p.scroll = Math.max(0, Math.min(p.scroll, p.lines.length - viewHeight()));
  return p.lines;
}

function render() {
  if (mode === 'view') return;
  if (!page().visual) clearImage();
  if (mode === 'menu') return drawMenu();
  const W = out.columns || 80, H = viewHeight(), p = page(), L = lines();
  const each = Math.max(6, Math.min(22, Math.floor(W / tabs.length)));
  const from = Math.max(0, cur - Math.floor(W / each) + 1);
  const bar = tabs.slice(from, from + Math.floor(W / each)).map((t, i) =>
    (i + from === cur ? '\x1b[7;1m' : '\x1b[2m') +
    fit(` ${i + from + 1}:${t.loading ? '… ' : ''}${t.hist[t.pos].title}`, each - 1) + '\x1b[0m│').join('') + (tabs.length * each + 3 <= W ? ' + ' : '');

  const label = ' ←  →  ⟳  ⌂ ' + (mode === 'field' ? ' TEXT ▸ ' : ' ▸ ');
  let shown = p.url, col = 0;
  if (mode !== 'normal') {
    if (mode !== 'search') {
    const chars = secret ? [...input].map(() => '*') : [...input];
    let start = 0;
    const span = a => a.reduce((n, c) => n + width(c), 0);
    while (span(chars.slice(start, caret)) > W - label.length - 4) start++;
    shown = chars.slice(start).join('');
    col = label.length + span(chars.slice(start, caret)) + 1;
    }
  }
  const screen = [bar, '\x1b[7;1m' + fit(label + shown, W - 3) + ' ☰ \x1b[0m', '\x1b[2m' + '─'.repeat(W) + '\x1b[0m'];
  for (let i = 0; i < H; i++) screen.push(' '.repeat(Math.max(1, Math.floor((W - p.w) / 2))) + paint(L[p.scroll + i] || ''));
  const pct = L.length <= H ? 100 : Math.round(100 * p.scroll / (L.length - H));
  const info = num || newTabLink ? `${newTabLink ? 'New tab link' : 'Link'}: ${num}  → ${p.links[num - 1] || ''}`
    : status || (p.visual ? 'click / f links   i type   j k scroll   v text view   c color   +/- zoom   ? menu' : 'click or number+Enter   g url   t tab   v picture view   ? menu   q quit');
  screen.push('\x1b[7m' + fit(' ' + info, W - 6) + fit(pct + '%', 6) + '\x1b[0m');

  if (p.visual) {
    const blank = img.id ? '' : Array.from({ length: H + 1 }, (_, i) => `\x1b[${i + 3};1H\x1b[2K`).join('');
    return out.write('\x1b[?25l\x1b[H' + screen[0] + '\x1b[K\r\n' + screen[1] + blank + `\x1b[${out.rows};1H` + screen[screen.length - 1] +
      (mode === 'url' ? `\x1b[2;${col}H\x1b[?25h` : ''));
  }
  out.write('\x1b[?25l\x1b[H' + screen.map(s => s + '\x1b[K').join('\r\n') +
    (mode === 'url' || mode === 'field' ? `\x1b[2;${col}H\x1b[?25h` : ''));
}

/* ---------------- web view: real page pixels via kitty graphics ---------------- */
const env = process.env;
const GFX = chrome.available && (env.INTAA_GFX ? env.INTAA_GFX === '1'
  : !!(env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || /kitty|ghostty/.test(env.TERM) || env.TERM_PROGRAM === 'WezTerm'));
let visual = false, mono = true, zoom = 1, cell = { w: 9, h: 18 }, img = { id: 0, data: '' }, hint = '', menuAt = 0, drawing = false;
const DATA = path.join(DIR, 'data.json');
let data = { marks: [], hist: [] };
try { data = { ...data, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch {}
const saveData = () => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(DATA, JSON.stringify(data), { mode: 0o600 }); } catch {} };
const visualPage = (url, title) => ({ ...makePage(url, title || url, ''), visual: true });
const remember = (url, title) => { data.hist = [{ url, title }, ...data.hist.filter(h => h.url !== url)].slice(0, 200); saveData(); };
const listPage = (url, title, list) => makePage(url, title,
  `\uE002${title.toUpperCase()}\uE003\n\n` + (list.map((e, i) => `\uE000${e.title}\uE001[${i + 1}]\n  ${e.url}`).join('\n\n') || 'Nothing here yet.'),
  list.map(e => e.url));
const internal = url => url === 'about:home' ? home() : url === 'about:bookmarks' ? listPage(url, 'Bookmarks', data.marks)
  : url === 'about:history' ? listPage(url, 'History', data.hist) : results(url.slice(7));

function clearImage() {
  if (img.id) out.write('\x1b_Ga=d,d=A,q=2\x1b\\');
  img = { id: 0, data: '' };
}
function putImage(b64) {
  const id = img.id === 1 ? 2 : 1;
  let s = '\x1b7\x1b[3;1H';
  for (let i = 0; i < b64.length; i += 4096) {
    const head = i ? '' : `a=T,f=100,i=${id},c=${out.columns},r=${out.rows - 3},C=1,q=2,`;
    s += `\x1b_G${head}m=${i + 4096 < b64.length ? 1 : 0};${b64.slice(i, i + 4096)}\x1b\\`;
  }
  if (img.id) s += `\x1b_Ga=d,d=I,i=${img.id},q=2\x1b\\`;
  out.write(s + '\x1b8');
  img = { id, data: b64 };
}
const size = () => ({ width: Math.round(out.columns * cell.w / zoom), height: Math.round((out.rows - 3) * cell.h / zoom) });

async function tick() {
  if (drawing || mode === 'menu' || !page().visual || tab().loading) return;
  drawing = true;
  const t = tab(), p = page();
  try {
    const key = JSON.stringify([size(), mono]);
    if (t.view !== key) {
      await chrome.cdp(t, 'Emulation.setDeviceMetricsOverride', { ...size(), deviceScaleFactor: zoom, mobile: false });
      await chrome.cdp(t, 'Emulation.setEmulatedVisionDeficiency', { type: mono ? 'achromatopsia' : 'none' });
      t.view = key;
    }
    const [url, title, ready] = await chrome.js(t, '[location.href, document.title, document.readyState]');
    if (page() !== p) return;
    if (url !== p.url && ready !== 'loading' && /^https?:/.test(url)) { push(t, visualPage(url, title)); remember(url, title); render(); return; }
    if (title && title !== p.title) { p.title = title; render(); }
    await chrome.cdp(t, 'Page.bringToFront');
    const shot = await chrome.cdp(t, 'Page.captureScreenshot', { format: 'png', optimizeForSpeed: true });
    if (page() === p && mode !== 'menu' && shot.data !== img.data) putImage(shot.data);
  } catch {} finally { drawing = false; }
}

async function visit(url, t, replace) {
  const id = ++t.req;
  t.loading = true; status = 'Loading ' + url; render();
  try {
    await chrome.load(t, url);
    if (id !== t.req) return;
    const p = visualPage(url);
    if (replace) t.hist[t.pos] = p; else push(t, p);
    t.loading = false; status = ''; img.data = ''; render();
    await new Promise(r => setTimeout(r, 1200));
    const [u, title, text] = await chrome.js(t, '[location.href, document.title, document.body?.innerText || ""]');
    if (id !== t.req) return;
    p.url = u; p.title = title || u;
    addDoc(u, p.title, text); saveIndex(); remember(u, p.title);
  } catch (e) {
    if (id !== t.req) return;
    t.loading = false; status = 'Failed: ' + e.message;
  }
  render();
}

/* ----- mouse, scroll, link hints, typing ----- */
const input_ = (method, params) => chrome.cdp(tab(), method, params).catch(e => { status = e.message; render(); });
const wheel = dy => input_('Input.dispatchMouseEvent', { type: 'mouseWheel', x: size().width / 2, y: size().height / 2, deltaX: 0, deltaY: dy });
async function click(x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) await input_('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  setTimeout(async () => {
    const editable = await chrome.js(tab(), `!!document.activeElement?.matches('textarea,[contenteditable=true],input:not([type=button],[type=submit],[type=checkbox],[type=radio],[type=range])')`).catch(() => false);
    if (editable && mode === 'normal') { mode = 'insert'; status = 'TYPING  (Esc to stop)'; render(); }
  }, 250);
}
async function showHints() {
  mode = 'hint'; hint = ''; status = 'Type a number + Enter  (Esc cancels)'; render();
  await chrome.js(tab(), `{ window.__h = [...document.querySelectorAll('a[href],button,input,textarea,select,summary,video,audio,[role=button],[onclick]')].filter(e => {
    const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth && getComputedStyle(e).visibility !== 'hidden'; }).slice(0, 200);
    const box = document.createElement('div'); box.id = '__hints'; box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    __h.forEach((e, i) => { const r = e.getBoundingClientRect(), s = document.createElement('b'); s.textContent = i + 1;
      s.style.cssText = 'position:fixed;font:bold 13px monospace;line-height:15px;background:#000;color:#fff;border:1px solid #fff;padding:0 3px;left:' + Math.max(0, r.left) + 'px;top:' + Math.max(0, r.top) + 'px'; box.append(s); });
    document.documentElement.append(box); }`).catch(() => {});
}
async function hintKey(str, key) {
  if (/^\d$/.test(str)) { hint += str; status = 'Link ' + hint; return render(); }
  if (key.name === 'backspace') { hint = hint.slice(0, -1); return; }
  mode = 'normal'; status = '';
  const at = await chrome.js(tab(), `{ document.getElementById('__hints')?.remove(); const r = window.__h?.[${(Number(hint) || 0) - 1}]?.getBoundingClientRect(); r ? [r.x + r.width / 2, r.y + r.height / 2] : null }`).catch(() => null);
  if (key.name === 'return' && at) await click(...at);
  render();
}
const SPECIAL = { return: ['Enter', 13, '\r'], backspace: ['Backspace', 8], tab: ['Tab', 9], delete: ['Delete', 46],
  left: ['ArrowLeft', 37], up: ['ArrowUp', 38], right: ['ArrowRight', 39], down: ['ArrowDown', 40] };
async function typeKey(str, key) {
  if (key.name === 'escape') { mode = 'normal'; status = ''; return render(); }
  const s = SPECIAL[key.name];
  if (!s) return str && !key.ctrl ? input_('Input.insertText', { text: str }) : null;
  const e = { key: s[0], code: s[0], windowsVirtualKeyCode: s[1] };
  await input_('Input.dispatchKeyEvent', { type: 'keyDown', text: s[2], ...e });
  await input_('Input.dispatchKeyEvent', { type: 'keyUp', ...e });
}

/* ----- menu ----- */
const MENU = [['New tab', 't'], ['Close tab', 'x'], ['Back', 'b'], ['Forward', ']'], ['Reload', 'r'], ['Home', 'h'], ['Open URL / search', 'g'],
  ['Bookmark this page', 'd'], ['Bookmarks', 'B'], ['History', 'Y'], ['Text view / Picture view', 'v'], ['Mono / Color', 'c'],
  ['Zoom in', '+'], ['Zoom out', '-'], ['Play / Pause sound', 'm'], ['Quit', 'q']];
function menuBox() {
  const rows = out.rows || 24, fits = Math.max(1, rows - 4), from = Math.max(0, menuAt - fits + 1);
  const list = MENU.slice(from, from + fits);
  return { from, list, left: Math.max(1, Math.floor(((out.columns || 80) - 36) / 2)), top: Math.max(1, Math.floor((rows - list.length - 2) / 2)) };
}
function drawMenu() {
  const { from, list, left, top } = menuBox();
  const rows = ['┌─ ☰ INTAANETTO ' + '─'.repeat(19) + '┐',
    ...list.map(([name, k], i) => `│${i + from === menuAt ? '\x1b[7m' : ''} ${fit(name, 29)} ${k}  \x1b[0m│`),
    '└' + '─'.repeat(34) + '┘'];
  out.write('\x1b[?25l' + rows.map((r, i) => `\x1b[${top + i};${left}H${r}`).join(''));
}
function openMenu() { mode = 'menu'; menuAt = 0; clearImage(); out.write('\x1b[2J'); render(); }
function closeMenu() { mode = 'normal'; out.write('\x1b[2J'); render(); }
function menuKey(str, key) {
  const run = c => { closeMenu(); onKey(c, { name: c }); };
  if (key.name === 'up' || str === 'k') menuAt = (menuAt + MENU.length - 1) % MENU.length;
  else if (key.name === 'down' || str === 'j') menuAt = (menuAt + 1) % MENU.length;
  else if (key.name === 'return') return run(MENU[menuAt][1]);
  else if (key.name === 'escape' || str === '?') return closeMenu();
  else if (MENU.some(m => m[1] === str)) return run(str);
  out.write('\x1b[2J'); drawMenu();
}

// keys added by the web view; returns true when handled
function extraKey(str, key) {
  const p = page(), t = tab(), k = key.name;
  const redraw = () => { img.data = ''; render(); };
  if (str === '?' || k === 'escape' && !t.loading) openMenu();
  else if (str === 'd') {
    if (!data.marks.some(m => m.url === p.url)) data.marks.push({ url: p.url, title: p.title });
    saveData(); status = '★ Bookmarked'; render();
  } else if (str === 'B') go('about:bookmarks');
  else if (str === 'Y') go('about:history');
  else if (str === 'v') {
    if (!chrome.available) return false;
    visual = !visual && GFX;
    clearImage(); out.write('\x1b[2J');
    if (!GFX) { status = 'Web view needs Konsole, Kitty, WezTerm or Ghostty'; render(); }
    else if (/^https?:/.test(p.url)) go(p.url, t, true); else render();
  } else if (str === 'c') { mono = !mono; status = mono ? 'Monochrome' : 'Color'; redraw(); }
  else if (str === '+' || str === '=') { zoom = Math.min(2.5, zoom + 0.1); redraw(); }
  else if (str === '-') { zoom = Math.max(0.5, zoom - 0.1); redraw(); }
  else if (!p.visual) return false;
  else if (str === 'f') showHints();
  else if (str === 'i') { mode = 'insert'; status = 'TYPING  (Esc to stop)'; render(); }
  else if (str === 'j' || k === 'down') wheel(80);
  else if (str === 'k' || k === 'up') wheel(-80);
  else if (str === ' ' || k === 'pagedown') wheel(size().height * 0.8);
  else if (k === 'pageup') wheel(-size().height * 0.8);
  else return false;
  return true;
}

function mouse(b, x, y) {
  const p = page(), cols = out.columns, press = (str, name = str) => onKey(str, { name });
  if (b === 64 || b === 65) {
    const d = b === 64 ? -1 : 1;
    if (mode === 'menu') return;
    if (p.visual) return wheel(d * 100);
    p.scroll += d * 3; return render();
  }
  if (b !== 0) return;
  if (mode === 'menu') {
    const m = menuBox(), i = y - m.top - 1;
    if (i >= 0 && i < m.list.length && x >= m.left && x < m.left + 36) { menuAt = i + m.from; return press('\r', 'return'); }
    return closeMenu();
  }
  if (mode !== 'normal') { mode = 'normal'; status = ''; }
  if (y === 1) {
    const each = Math.max(6, Math.min(22, Math.floor(cols / tabs.length)));
    const i = Math.max(0, cur - Math.floor(cols / each) + 1) + Math.floor((x - 1) / each);
    if (i < tabs.length) { cur = i; img.data = ''; } else newTab();
    return render();
  }
  if (y === 2) {
    if (x > cols - 3) return openMenu();
    return press(x <= 3 ? 'b' : x <= 6 ? ']' : x <= 9 ? 'r' : x <= 12 ? 'h' : 'g');
  }
  if (y >= out.rows) return;
  if (p.visual) return click((x - 0.5) * cell.w / zoom, (y - 2.5) * cell.h / zoom);
  // reader view: follow the [n] nearest to the click
  const line = (lines()[p.scroll + y - 4] || '').replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
  const col = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
  const hit = [...line.matchAll(/[\[(](\d+)[\])]/g)].find(m => col <= m.index + m[0].length);
  if (hit) { num = hit[1]; press('\r', 'return'); }
}

/* ---------------- input ---------------- */
function quit(err) {
  chrome.kill();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  clearImage();
  out.write('\x1b[?1000l\x1b[?1006l\x1b[0m\x1b[?25h\x1b[?1049l');
  if (err) console.error(err);
  process.exit(err ? 1 : 0);
}

function editKey(str, key) {
  const a = [...input];
  if (key.name === 'return') {
    const was = mode;
    mode = 'normal';
    return was === 'field' ? act(field, input) : submit(input);
  }
  if (key.name === 'escape') mode = 'normal';
  else if (key.name === 'backspace') { if (caret) a.splice(--caret, 1); }
  else if (key.name === 'delete') a.splice(caret, 1);
  else if (key.name === 'left') caret = Math.max(0, caret - 1);
  else if (key.name === 'right') caret = Math.min(a.length, caret + 1);
  else if (key.name === 'home') caret = 0;
  else if (key.name === 'end') caret = a.length;
  else if (key.ctrl && key.name === 'u') { a.length = 0; caret = 0; }
  else if (str && !key.ctrl && !key.meta) {
    const add = [...clean(str).replace(/\s/g, ' ')];
    a.splice(caret, 0, ...add); caret += add.length;
  }
  input = a.join('');
  render();
}

function onKey(str, key = {}) {
  const k = key.name, p = page(), t = tab();
  if (key.ctrl && k === 'c') return quit();
  if (mode === 'view') { viewing++; chrome.pause(tab()); mode = 'normal'; out.write('\x1b[2J'); return render(); }
  if (mode === 'menu') return menuKey(str, key);
  if (mode === 'insert') return typeKey(str, key);
  if (mode === 'hint') return hintKey(str, key);
  if (mode !== 'normal') return editKey(str, key);
  status = '';
  if (extraKey(str, key)) return;
  if (/^\d$/.test(str)) { num += str; return render(); }
  if (str === 'n') { newTabLink = true; return render(); }
  if (k === 'return' && num && p.web) {
    const i = num - 1, item = p.items[i], inNew = newTabLink;
    num = ''; newTabLink = false;
    if (!item) status = 'No such item';
    else if (inNew && item.url) { newTab(); return go(item.url); }
    else if (item.kind === 'media') return view(i);
    else if (item.kind === 'audio') return sound(i);
    else if (item.kind === 'input') { mode = 'field'; field = i; secret = item.secret; input = ''; caret = 0; }
    else return act(i);
    return render();
  }
  if (k === 'return' && num) {
    const url = p.links[num - 1], inNew = newTabLink;
    num = ''; newTabLink = false;
    if (!url) { status = 'No such link'; return render(); }
    if (inNew) newTab();
    return go(url);
  }
  num = ''; newTabLink = false;

  if (p.url === 'about:home' && (str === 's' || str === '/' || k === 'return')) {
    mode = 'search'; secret = false; input = ''; caret = 0; p.scroll = 0;
    return render();
  }
  if (str === 'm' && (p.web || p.visual)) return sound();
  if (str === 'g' || str === '/' || (key.ctrl && k === 'l')) {
    mode = 'url'; secret = false;
    input = str === '/' || p.url === 'about:home' ? '' : p.url.replace(/^search:/, '');
    caret = [...input].length;
  } else if (str === 't' || (key.ctrl && k === 't')) newTab();
  else if (str === 'x' || (key.ctrl && k === 'w')) {
    t.req++;
    chrome.close(t);
    tabs.splice(cur, 1);
    if (!tabs.length) return quit();
    cur = Math.min(cur, tabs.length - 1);
  } else if (k === 'tab') cur = (cur + (key.shift ? tabs.length - 1 : 1)) % tabs.length;
  else if (str === 'b' && t.pos > 0 || str === ']' && t.pos < t.hist.length - 1) {
    t.req++; t.loading = false; t.pos += str === 'b' ? -1 : 1; img.data = '';
    if (page().visual) return go(page().url, t, true);
  }
  else if (str === 'r') return go(p.url, t, true);
  else if (str === 'u') return reread();
  else if (str === 'h') return go('about:home');
  else if (str === 'q') return quit();
  else if (str === 'j' || k === 'down') p.scroll++;
  else if (str === 'k' || k === 'up') p.scroll--;
  else if (str === ' ' || k === 'pagedown') p.scroll += viewHeight() - 1;
  else if (k === 'pageup') p.scroll -= viewHeight() - 1;
  else if (k === 'escape') t.req++, t.loading = false;
  render();
}

/* ---------------- start ---------------- */
if (!process.stdin.isTTY || !out.isTTY) { console.error('Run Intaanetto in an interactive terminal.'); process.exit(1); }
if (typeof fetch !== 'function') { console.error('Node.js 18 or newer is required.'); process.exit(1); }
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);
const keys = new (require('stream').PassThrough)();
readline.emitKeypressEvents(keys);
keys.on('keypress', onKey);
process.stdin.setRawMode(true);
process.stdin.on('data', chunk => {
  const s = chunk.toString()
    .replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, b, x, y, k) => { if (k === 'M') mouse(+b, +x, +y); return ''; })
    .replace(/\x1b\[([46]);(\d+);(\d+)t/g, (_, type, h, w) => {
      if (+h && +w) cell = type === '6' ? { w: +w, h: +h } : { w: Math.floor(w / out.columns), h: Math.floor(h / out.rows) };
      return '';
    });
  if (s) keys.write(s);
});
out.on('resize', () => { clearImage(); out.write('\x1b[2J\x1b[14t\x1b[16t'); render();
  clearTimeout(resizing); resizing = setTimeout(() => { if (page().web) reread(); }, 500); });
let resizing;
setInterval(tick, 130);
out.write('\x1b[?1049h\x1b[2J\x1b[?1000h\x1b[?1006h\x1b[14t\x1b[16t');
process.on('exit', chrome.kill);
newTab();
render();
if (process.argv[2]) submit(process.argv.slice(2).join(' '));
