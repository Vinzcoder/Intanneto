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
  let proc = null, seq = 0, gen = 0, adHits = 0, dlHook = null;
  const pending = new Map();

  function start() {
    if (proc) return;
    const child = spawn(bin, ['--headless=new', '--remote-debugging-pipe', '--no-first-run', '--autoplay-policy=no-user-gesture-required',
                        '--disable-gpu', '--window-size=1100,900', `--user-data-dir=${path.join(os.homedir(), '.intaanetto', 'chrome')}`],
                        { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    proc = child;
    // save downloads to ~/Downloads and report progress through dlHook
    send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: path.join(os.homedir(), 'Downloads'), eventsEnabled: true }).catch(() => {});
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
        if (m.method === 'Network.loadingFailed' && m.params?.blockedReason === 'InspectedByDevTools') adHits++;
        if (m.method === 'Browser.downloadWillBegin' && dlHook) dlHook('begin', m.params.suggestedFilename || 'download', 0, 0);
        if (m.method === 'Browser.downloadProgress' && dlHook) dlHook(m.params.state || '', '', m.params.receivedBytes || 0, m.params.totalBytes || 0);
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
    // private tabs get their own browser context: separate cookies, wiped on close
    const ctx = t.priv ? (await send('Target.createBrowserContext', { disposeOnDetach: true })).browserContextId : undefined;
    const { targetId } = await send('Target.createTarget', { url: 'about:blank', ...(ctx ? { browserContextId: ctx } : {}) });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    // keep target=_blank and popups inside the same tab
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "addEventListener('click', e => { const a = e.target.closest?.('a[target=_blank]'); if (a) a.target = '_self'; }, true); window.open = u => { if (u) location.href = u; return null; };" }, sessionId);
    const { userAgent } = await send('Browser.getVersion');
    await send('Network.setUserAgentOverride', { userAgent: userAgent.replace('Headless', '') }, sessionId);
    t.cdp = { proc, sid: sessionId, targetId, ctx };
    // ad blocker: block ad/tracker requests + hide ad elements in every new document
    if (cfg.adblock && !siteExempt(t.hist?.[t.pos]?.url)) {
      try {
        await send('Network.enable', {}, sessionId);
        await send('Network.setBlockedURLs', { urls: adPatterns() }, sessionId);
        t.cdp.adScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: AD_COSMETIC }, sessionId)).identifier;
      } catch {}
    }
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
  // flip ad blocking for a live target (toggle key / settings page)
  async function adblockSet(t, on) {
    if (!t.cdp || t.cdp.proc !== proc) return;
    const sid = t.cdp.sid;
    try {
      await send('Network.enable', {}, sid);
      await send('Network.setBlockedURLs', { urls: on ? adPatterns() : [] }, sid);
    } catch {}
    try {
      if (t.cdp.adScript) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: t.cdp.adScript }, sid);
      t.cdp.adScript = 0;
      if (on) t.cdp.adScript = (await send('Page.addScriptToEvaluateOnNewDocument', { source: AD_COSMETIC }, sid)).identifier;
    } catch {}
    js(t, on ? AD_COSMETIC : AD_UNCOSMETIC).catch(() => {});
  }
  function close(t) {
    if (proc && t.cdp?.proc === proc) {
      send('Target.closeTarget', { targetId: t.cdp.targetId }).catch(() => {});
      if (t.cdp.ctx) send('Target.disposeBrowserContext', { browserContextId: t.cdp.ctx }).catch(() => {});
    }
  }
  const kill = () => proc?.kill();

  const cdp = async (t, method, params) => send(method, params, await session(t));
  async function load(t, url) {
    const r = await send('Page.navigate', { url }, await session(t));
    if (r.errorText) throw new Error(r.errorText);
  }
  return { available: !!bin, js, cdp, load, styles, toggle, pause, frame, open, read, activate, fill, close, kill, adblock: adblockSet, adCount: () => adHits, downloadHook: f => dlHook = f };
})();

const DIR = path.join(os.homedir(), '.intaanetto');
const UA = 'Intaanetto/1.0';
const ENGINES = {
  duckduckgo: 'https://duckduckgo.com/?q=',
  google: 'https://www.google.com/search?q=',
  bing: 'https://www.bing.com/search?q=',
  brave: 'https://search.brave.com/search?q=',
  startpage: 'https://www.startpage.com/sp/search?query=',
  mojeek: 'https://www.mojeek.com/search?q=',
};
const BANGS = { yt: 'https://www.youtube.com/results?search_query=', gh: 'https://github.com/search?q=',
  w: 'https://en.wikipedia.org/w/index.php?search=', so: 'https://stackoverflow.com/search?q=',
  mdn: 'https://developer.mozilla.org/en-US/search?q=', aw: 'https://wiki.archlinux.org/index.php?search=',
  dd: ENGINES.duckduckgo, g: ENGINES.google, b: ENGINES.bing };
  function searchURL(q) {
    const m = String(q).match(/^(\w+)\s+(.+)$/);
    if (m && BANGS[m[1].toLowerCase()]) return BANGS[m[1].toLowerCase()] + encodeURIComponent(m[2]);
    const eng = String(cfg.search?.engine || 'duckduckgo').toLowerCase();
    if (eng === 'custom' && cfg.search?.custom) {
      const tpl = String(cfg.search.custom);
      return tpl.includes('%s') ? tpl.replace('%s', encodeURIComponent(q)) : tpl + encodeURIComponent(q);
    }
    return (ENGINES[eng] || ENGINES.duckduckgo) + encodeURIComponent(q);
  }
  const out = process.stdout;
  try { fs.rmSync(path.join(DIR, 'index.json'), { force: true }); } catch {}   // local index feature removed

  /* ---------------- ad blocker ---------------- */
  let adsBlocked = 0;   // this session: ad links and ad images filtered in text mode

  const AD_HOSTS = ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "google-analytics.com", "googletagmanager.com", "adnxs.com", "adsrvr.org", "adroll.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "mgid.com", "revcontent.com", "zedo.com", "adform.net", "casalemedia.com", "pubmatic.com", "rubiconproject.com", "openx.net", "smartadserver.com", "teads.tv", "yieldmo.com", "bidswitch.net", "sharethrough.com", "sonobi.com", "gumgum.com", "media.net", "amazon-adsystem.com", "moatads.com", "adsafeprotected.com", "doubleverify.com", "demdex.net", "agkn.com", "rlcdn.com", "scorecardresearch.com", "quantserve.com", "hotjar.com", "mixpanel.com", "amplitude.com", "mouseflow.com", "fullstory.com", "clarity.ms", "luckyorange.com", "crazyegg.com", "bat.bing.com", "ads.yahoo.com", "advertising.com", "static.ads-twitter.com", "analytics.twitter.com", "ads.linkedin.com", "ads.reddit.com", "ads.tiktok.com", "an.facebook.com", "ct.pinterest.com", "ads.snapchat.com", "popads.net", "popcash.net", "hilltopads.net", "adsterra.com", "clickadu.com", "exoclick.com", "exosrv.com", "realsrv.com", "juicyads.com", "trafficjunky.net", "inmobi.com"];
  const hostOf = u => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
  // host-based check only: path patterns like /sponsors/, /banner/ or /affiliate/ also
  // match legitimate pages (github.com/sponsors/...), so they are never blocked here
  function isAdHost(u) {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return AD_HOSTS.some(d => h === d || h.endsWith('.' + d));
    } catch { return false; }
  }
  // per-site whitelist: :adblock off situs.com adds the host to cfg.exceptions
  function siteExempt(u) {
    const h = hostOf(u);
    return !!h && (cfg.exceptions || []).some(d => h === d || h.endsWith('.' + d));
  }
  function adsBlockedOn(u) { return cfg.adblock && !siteExempt(u); }
  const AD_TRACK = new Set(['gclid', 'gclsrc', 'dclid', 'wbraid', 'gbraid', 'fbclid', 'msclkid', 'yclid', 'twclid',
                           'ttclid', 'li_fat_id', 'mc_cid', 'mc_eid', 'igshid', 'ref_src', 'ref_url', 'spm', 'scm', 'si', 'vd_source', '_ga', '_gl']);
  const stripTrack = u => {
    try {
      const x = new URL(u);
      const keep = [...x.searchParams].filter(([k]) => !AD_TRACK.has(k.toLowerCase()) && !/^utm_/i.test(k));
      x.search = '';
      for (const [k, v] of keep) x.searchParams.append(k, v);
      return x.href;
    } catch { return u; }
  };
  // patterns handed to Chromium's Network.setBlockedURLs in the web view
  const adPatterns = () => AD_HOSTS.flatMap(d => [`*://*.${d}/*`, `*://${d}/*`, `*://*.${d}:*/*`, `*://${d}:*/*`]).concat(['*pagead/*']);
  // cosmetic hiding for the web view: runs in every new document while the blocker is on
  const AD_COSMETIC = `(function(){
    var H = ["doubleclick.net", "googlesyndication.com", "googleadservices.com", "adservice.google.com", "google-analytics.com", "googletagmanager.com", "adnxs.com", "adsrvr.org", "adroll.com", "criteo.com", "criteo.net", "taboola.com", "outbrain.com", "mgid.com", "revcontent.com", "zedo.com", "adform.net", "casalemedia.com", "pubmatic.com", "rubiconproject.com", "openx.net", "smartadserver.com", "teads.tv", "yieldmo.com", "bidswitch.net", "sharethrough.com", "sonobi.com", "gumgum.com", "media.net", "amazon-adsystem.com", "moatads.com", "adsafeprotected.com", "doubleverify.com", "demdex.net", "agkn.com", "rlcdn.com", "scorecardresearch.com", "quantserve.com", "hotjar.com", "mixpanel.com", "amplitude.com", "mouseflow.com", "fullstory.com", "clarity.ms", "luckyorange.com", "crazyegg.com", "bat.bing.com", "ads.yahoo.com", "advertising.com", "static.ads-twitter.com", "analytics.twitter.com", "ads.linkedin.com", "ads.reddit.com", "ads.tiktok.com", "an.facebook.com", "ct.pinterest.com", "ads.snapchat.com", "popads.net", "popcash.net", "hilltopads.net", "adsterra.com", "clickadu.com", "exoclick.com", "exosrv.com", "realsrv.com", "juicyads.com", "trafficjunky.net", "inmobi.com"];
    document.documentElement.setAttribute('data-it-adb', '1');
    function adHost(u) { try { var h = new URL(u, location.href).hostname; for (var i = 0; i < H.length; i++) { var d = H[i]; if (h === d || h.endsWith('.' + d)) return true; } } catch (e) {} return false; }
    function scan() {
      if (document.documentElement.getAttribute('data-it-adb') !== '1' || !document.body) return;
      if (!document.getElementById('it-adb')) { var s = document.createElement('style'); s.id = 'it-adb'; s.textContent = '[data-it-ad]{display:none!important}'; (document.head || document.documentElement).appendChild(s); }
      document.querySelectorAll('iframe,img,video,source,a,embed').forEach(function(e) {
        var u = e.currentSrc || e.getAttribute('src') || e.getAttribute('href') || '';
        if (u && adHost(u)) e.setAttribute('data-it-ad', 'y');
      });
        document.querySelectorAll('ins.adsbygoogle,[id^="google_ads"],[id^="div-gpt-ad"],[id^="google_dart"],[id^="taboola-"],[class*="OUTBRAIN"],[class*="ad-banner"],[aria-label="Advertisement"]').forEach(function(e) { e.setAttribute('data-it-ad', 'y'); });
        overlays();
    }
    // cookie banners + popups: hide big fixed overlays that cover the text,
    // and click a reject/close button once if there is one
    function overlays() {
      document.querySelectorAll('[id*="cookie" i],[class*="cookie" i],[id*="onetrust" i],[class*="consent" i],[id*="gdpr" i],[class*="gdpr" i],[class*="overlay" i],[class*="modal" i],[class*="popup" i],[role="dialog"][aria-modal="true"]').forEach(function(e) {
        var s = getComputedStyle(e);
        if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) return;
        var r = e.getBoundingClientRect();
        if ((s.position === 'fixed' || s.position === 'absolute') && r.width > innerWidth * 0.55 && r.height > innerHeight * 0.45) e.setAttribute('data-it-ad', 'y');
      });
        if (window.__itConsent || !document.body) return;
        var btns = Array.prototype.slice.call(document.querySelectorAll('button,[role=button],a[role=button]')).filter(function(b) {
          var t = ((b.innerText || b.getAttribute('aria-label') || '') + '').trim().toLowerCase();
          return t.length > 0 && t.length < 32 && /^(reject( all)?|tolak( semua)?|necessary( cookies)?( only)?|only necessary|essential only|deny|decline|no thanks|tutup|close|dismiss|got it|\u00d7|\u2715|\u2716)$/.test(t);
        });
        if (btns.length) { window.__itConsent = 1; try { btns[0].click(); } catch (e) {} }
    }
    scan();
    document.addEventListener('DOMContentLoaded', scan);
    var n = 0, t = setInterval(function() { if (++n > 12 || document.readyState === 'complete') clearInterval(t); scan(); }, 500);
  })();`;
  const AD_UNCOSMETIC = `(function(){ document.documentElement.removeAttribute('data-it-adb');
    document.querySelectorAll('[data-it-ad]').forEach(function(e) { e.removeAttribute('data-it-ad'); });
    var s = document.getElementById('it-adb'); s && s.remove(); })();`;
    function toggleAds(force) {
      cfg.adblock = force === undefined ? !cfg.adblock : !!force;
      saveCfg();
      status = 'Ad blocker ' + (cfg.adblock ? 'ON' : 'OFF') + (/^https?:/.test(page().url) ? '  \u00b7  press r to reload' : '');
      applyAds();
      render();
    }
    const applyAds = () => { for (const t of tabs) if (t.cdp) chrome.adblock(t, adsBlockedOn(t.hist[t.pos]?.url)).catch(() => {}); };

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
            if (!close) {
              href = resolve(attr(tok, 'href'), base);
              if (adsBlockedOn(base) && href) {
                if (isAdHost(href)) { adsBlocked++; href = null; }
                else href = stripTrack(href);
              }
              if (href) text += '\uE000';
            }
          } else if (/^h[1-6]$/.test(name)) { br(2); text += close ? '\uE003' : '\uE002'; if (close) br(2); }
          else if (name === 'br') text += '\n';
          else if (name === 'li') { if (!close) { br(); text += '• '; } }
          else if (name === 'pre') { br(2); pre = !close; }
          else if (/^(p|ul|ol|table|blockquote|article|section)$/.test(name)) br(2);
          else if (/^(div|tr|header|footer|nav|main|form|dt|dd)$/.test(name)) br();
          else if (/^(td|th)$/.test(name) && close) text += '  ';
          else if (name === 'img') {
            const a = attr(tok, 'alt'), src = attr(tok, 'src') || attr(tok, 'data-src');
            if (adsBlockedOn(base) && src && isAdHost(src)) adsBlocked++;
            else if (a) text += `(img: ${a}) `;
          }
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
      const disp = res.headers.get('content-disposition') || '';
      // attachments and non-text content are downloaded to ~/Downloads
      if (/attachment/i.test(disp) || (type && !/text|html|xml|json/i.test(type))) return saveFile(res, url);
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

    // stream a non-text response to ~/Downloads with a progress indicator
    async function saveFile(res, url) {
      const dir = path.join(os.homedir(), 'Downloads');
      try { fs.mkdirSync(dir, { recursive: true }); } catch {}
      const disp = res.headers.get('content-disposition') || '';
      let base = '';
      try { base = new URL(url).pathname.split('/').filter(Boolean).pop() || ''; } catch {}
      base = decodeURIComponent(disp.match(/filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i)?.[1] || base || 'download').trim().replace(/[\\/\x00-\x1F]/g, '_') || 'download';
      let name = base;
      for (let i = 1; fs.existsSync(path.join(dir, name)); i++) name = base.replace(/(\.[^.]+)?$/, ` (${i})$1`);
      const ws = fs.createWriteStream(path.join(dir, name));
      const total = +res.headers.get('content-length') || 0;
      const kb = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB';
      let got = 0, last = 0;
      for await (const c of res.body || []) {
        ws.write(c);
        got += c.length;
        if (Date.now() - last > 300) { last = Date.now(); status = `Downloading ${name}  ${kb(got)}${total ? ' / ' + kb(total) : ''}`; render(); }
      }
      await new Promise(r => ws.end(r));
      status = `Saved ${name} (${kb(got)}) to ~/Downloads`;
      return makePage(res.url, 'Download', `Downloaded file.\n\n\uE002${name}\uE003\n\n${kb(got)}${total ? ' of ' + kb(total) : ''}\nSaved to ~/Downloads/${name}`, []);
    }

    /* ---------------- internal pages ---------------- */
    const makePage = (url, title, text, links = []) => ({ url, title, text, links, scroll: 0 });
    const FONT = {
      A: [' █████╗ ', '██╔══██╗', '███████║', '██╔══██║', '██║  ██║', '╚═╝  ╚═╝'],
      B: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔══██╗', '██████╔╝', '╚═════╝ '],
      C: [' ██████╗', '██╔════╝', '██║     ', '██║     ', '╚██████╗', ' ╚═════╝'],
      D: ['██████╗ ', '██╔══██╗', '██║  ██║', '██║  ██║', '██████╔╝', '╚═════╝ '],
      E: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '███████╗', '╚══════╝'],
      F: ['███████╗', '██╔════╝', '█████╗  ', '██╔══╝  ', '██║     ', '╚═╝     '],
      G: [' ██████╗ ', '██╔════╝ ', '██║  ███╗', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
      H: ['██╗  ██╗', '██║  ██║', '███████║', '██╔══██║', '██║  ██║', '╚═╝  ╚═╝'],
      I: ['██╗', '██║', '██║', '██║', '██║', '╚═╝'],
      J: ['     ██╗', '     ██║', '     ██║', '██   ██║', '╚█████╔╝', ' ╚════╝ '],
      K: ['██╗  ██╗', '██║ ██╔╝', '█████╔╝ ', '██╔═██╗ ', '██║  ██╗', '╚═╝  ╚═╝'],
      L: ['██╗     ', '██║     ', '██║     ', '██║     ', '███████╗', '╚══════╝'],
      M: ['███╗   ███╗', '████╗ ████║', '██╔████╔██║', '██║╚██╔╝██║', '██║ ╚═╝ ██║', '╚═╝     ╚═╝'],
      N: ['███╗   ██╗', '████╗  ██║', '██╔██╗ ██║', '██║╚██╗██║', '██║ ╚████║', '╚═╝  ╚═══╝'],
      O: [' ██████╗ ', '██╔═══██╗', '██║   ██║', '██║   ██║', '╚██████╔╝', ' ╚═════╝ '],
      P: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔═══╝ ', '██║     ', '╚═╝     '],
      Q: [' ██████╗ ', '██╔═══██╗', '██║   ██║', '██║▄▄ ██║', '╚██████╔╝', ' ╚═════╝ '],
      R: ['██████╗ ', '██╔══██╗', '██████╔╝', '██╔══██╗', '██║  ██║', '╚═╝  ╚═╝'],
      S: ['███████╗', '██╔════╝', '███████╗', '     ██║', '███████║', '╚══════╝'],
      T: ['████████╗', '╚══██╔══╝', '   ██║   ', '   ██║   ', '   ██║   ', '   ╚═╝   '],
      U: ['██╗  ██╗', '██║  ██║', '██║  ██║', '██║  ██║', '███████║', '╚══════╝'],
      V: ['██╗   ██╗', '██║   ██║', '██║   ██║', '╚██╗ ██╔╝', ' ╚████╔╝ ', '  ╚═══╝  '],
      W: ['██╗    ██╗', '██║    ██║', '██║    ██║', '██║    ██║', '╚██╗  ██╔╝', ' ╚══════╝ '],
      X: ['██╗  ██╗', '╚██╗██╔╝', ' ╚███╔╝ ', ' ██╔██╗ ', '██╔╝ ██╗', '╚═╝  ╚═╝'],
      Y: ['██╗   ██╗', '╚██╗ ██╔╝', ' ╚████╔╝ ', '  ╚██╔╝  ', '   ██║   ', '   ╚═╝   '],
      Z: ['███████╗', ' ╚════██║', '  █████╔╝', '  ╚═══██╗', ' ██████╔╝', ' ╚═════╝ '],
    };
    const FONTH = {
      A: ['  #  ', ' # # ', '#####', '#   #', '#   #'],
      B: ['#### ', '#   #', '#### ', '#   #', '#### '],
      C: [' ####', '#    ', '#    ', '#    ', ' ####'],
      D: ['#### ', '#   #', '#   #', '#   #', '#### '],
      E: ['#####', '#    ', '#### ', '#    ', '#####'],
      F: ['#####', '#    ', '#### ', '#    ', '#    '],
      G: [' ####', '#    ', '#  ##', '#   #', ' ####'],
      H: ['#   #', '#   #', '#####', '#   #', '#   #'],
      I: ['###', ' # ', ' # ', ' # ', '###'],
      J: ['  ###', '   # ', '   # ', '#  # ', ' ##  '],
      K: ['#   #', '#  # ', '###  ', '#  # ', '#   #'],
      L: ['#    ', '#    ', '#    ', '#    ', '#####'],
      M: ['#   #', '## ##', '# # #', '#   #', '#   #'],
      N: ['#   #', '##  #', '# # #', '#  ##', '#   #'],
      O: [' ### ', '#   #', '#   #', '#   #', ' ### '],
      P: ['#### ', '#   #', '#### ', '#    ', '#    '],
      Q: [' ### ', '#   #', '#  ##', ' ## #', '#### '],
      R: ['#### ', '#   #', '#### ', '#  # ', '#   #'],
      S: [' ####', '#    ', ' ### ', '    #', '#### '],
      T: ['#####', '  #  ', '  #  ', '  #  ', '  #  '],
      U: ['#   #', '#   #', '#   #', '#   #', ' ### '],
      V: ['#   #', '#   #', '#   #', ' # # ', '  #  '],
      W: ['#   #', '#   #', '# # #', '## ##', '#   #'],
      X: ['#   #', ' # # ', '  #  ', ' # # ', '#   #'],
      Y: ['#   #', ' # # ', '  #  ', '  #  ', '  #  '],
      Z: ['#####', '   # ', '  #  ', ' #   ', '#####'],
    };
    function home() {
      const w = Math.max(10, Math.min((out.columns || 80) - 4, 96));
      const center = (s, n = dlen(s)) => ' '.repeat(Math.max(0, Math.floor((w - n) / 2))) + s;
      const T = cfg.theme, B = fg(T.border), A = fg(T.accent, true), TX = fg(T.text), D = fg(T.dim);
      const inner = Math.min(w - 4, 60);
      const box = (name, rows, bc) => {
        const b = bc ? fg(bc) : B;
        return [b + '╭─ ' + A + name + b + ' ' + '─'.repeat(Math.max(0, inner - dlen(name) - 1)) + '╮',
        ...rows.map(r => b + '│ ' + TX + r + ' '.repeat(Math.max(0, inner - dlen(r))) + b + ' │'),
        b + '╰' + '─'.repeat(inner + 2) + '╯'].map(l => center(l, inner + 4));
      };
      const typing = mode === 'search';
      const query = typing ? [...input].slice(-(inner - 6)).join('') + '█' : String(cfg.searchHint);
      const sites = ['about:config'];
      const L = ['', ...logoLines(w).map(l => center(l)), ''];
      if (String(cfg.greeting).trim()) L.push(center(D + cfg.greeting));
      if (cfg.show.stats) L.push(center(D + `JS + CSS ${chrome.available ? 'ON' : 'OFF (install chromium)'}  ·  adblock ${cfg.adblock ? 'ON' : 'OFF'}  ·  ads blocked: ${adsBlocked + chrome.adCount()}`));
      L.push('');
      L.push(...box('SEARCH · ' + (cfg.search?.engine || 'duckduckgo'), ['', '  ' + A + '»  ' + (typing ? TX : D) + query, ''], T.accent), '');
      if (cfg.show.keys) L.push(...box('KEYS', [
        'g  URL / search        number+Enter  open', 't  new tab             x  close tab',
        'Tab  switch tab        b ]  back/forward', 'j k Space  scroll      r  reload   u  re-read',
        'h  home                q  quit', 's  search box          ctrl+s  spotlight (center)',
                                       'ctrl+f  find in page   P  private tab', 'd  bookmark            T  reopen closed tab',
                                       '?  menu (or click ☰)   v  picture view', 'B bookmarks  Y history :clear history|all',
                                       ',  home settings       n  open link in new tab', 'a  adblock ON/OFF      m  play / pause sound']), '');
      L.push('', center(D + 'customize this page: press ' + A + ',' + D + ' or open ' + `\uE000settings\uE001[1]`));
      return makePage('about:home', 'Home', L.join('\n'), sites);
    }

    /* ---------------- tabs + navigation ---------------- */
    let tabs = [], cur = 0, mode = 'normal', input = '', caret = 0, num = '', newTabLink = false, status = '', field = 0, secret = false;
    let closed = [];   // closed tabs, for reopen (T)
    const TYPE_MODES = new Set(['url', 'search', 'field', 'cfginput', 'find', 'spotlight']);
    const tab = () => tabs[cur];
    const page = () => tab().hist[tab().pos];

    function newTab(priv) {
      tabs.push({ hist: [home()], pos: 0, req: 0, loading: false, priv: !!priv });
      cur = tabs.length - 1;
      saveSession();
    }
    function reopenTab() {
      if (!closed.length) { status = 'No closed tab to reopen'; return render(); }
      const t = closed.pop();
      tabs.push(t);
      cur = tabs.length - 1;
      img.data = '';
      saveSession();
      render();
    }
    function push(t, p) {
      t.hist.splice(t.pos + 1);
      t.hist.push(p);
      t.pos = t.hist.length - 1;
      saveSession();
    }
    async function go(url, t = tab(), replace = false) {
      if (visual && /^https?:/i.test(url)) return visit(url, t, replace);
      const id = ++t.req;
      if (url.startsWith('about:')) {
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
        if (p.ok && !t.priv) remember(p.url, p.title);
        applyAds();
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
        if (next.url !== p.url) push(t, next);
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

    function submit(raw) {
      const s = raw.trim();
      if (!s) return render();
      if (s === ':config' || s === ':settings') return go('about:config');
      if (s.startsWith(':adblock')) {
        const parts = s.split(/\s+/), arg = parts[1];
        const host = (parts[2] || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();
        if ((arg === 'on' || arg === 'off') && host) {
          cfg.exceptions = (cfg.exceptions || []).filter(d => d !== host);
          if (arg === 'off') cfg.exceptions.push(host);
          saveCfg();
          applyAds();
          status = `Ad blocker ${arg === 'off' ? 'OFF' : 'ON'} for ${host}  ·  press r to reload`;
          return render();
        }
        return toggleAds(arg === 'on' ? true : arg === 'off' ? false : undefined);
      }
      if (s.startsWith(':clear')) {
        const what = s.slice(6).trim().toLowerCase() || 'all';
        const t = tab();
        if (what === 'history' || what === 'all') { data.hist = []; if (page().url === 'about:history') t.hist[t.pos] = internal('about:history'); }
        if (what === 'bookmarks' || what === 'all') { data.marks = []; if (page().url === 'about:bookmarks') t.hist[t.pos] = internal('about:bookmarks'); }
        if (what === 'cookies' || what === 'cache' || what === 'all') {
          (async () => {
            let n = 0;
            for (const x of tabs) if (x.cdp) {
              try {
                await chrome.cdp(x, 'Network.enable');
                if (what !== 'cookies') await chrome.cdp(x, 'Network.clearBrowserCache');
                await chrome.cdp(x, 'Network.clearBrowserCookies');
                n++;
              } catch {}
            }
            status = what === 'cookies' ? `Cookies cleared (${n} tab${n === 1 ? '' : 's'})` : 'Cookies + cache cleared';
            render();
          })();
        }
        saveData();
        status = what === 'all' ? 'History, bookmarks, cookies + cache cleared' : `Cleared ${what}`;
        return render();
      }
      if (/^(https?:\/\/|about:)/i.test(s)) return go(s);
      if (!/\s/.test(s) && !s.startsWith('?') && /^(localhost(:\d+)?|[^/]+\.[a-z]{2,}(:\d+)?|\d+(\.\d+){3}(:\d+)?)(\/|$)/i.test(s))
        return go((/^(localhost|127\.)/.test(s) ? 'http://' : 'https://') + s);
        return go(searchURL(s.replace(/^\?/, '')));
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

    // ---- find in page (ctrl+f): live highlight, Enter jumps to the next hit ----
    function findHits(p) {
      const q = input.trim().toLowerCase();
      if (!q || !p.lines) return { q, hits: [], idx: 0 };
      const hits = [];
      p.lines.forEach((line, li) => {
        const chars = [...line], vis = [], map = [];
        for (let ci = 0; ci < chars.length; ci++) if (width(chars[ci]) > 0) { map.push(ci); vis.push(chars[ci].toLowerCase()); }
        const v = vis.join('');
        let at = v.indexOf(q);
        while (at >= 0 && hits.length < 500) {
          hits.push({ li, s: map[at], e: map[at + q.length - 1] + 1 });
          at = v.indexOf(q, at + 1);
        }
      });
      return { q, hits, idx: 0 };
    }
    function markLine(p, raw, li) {
      const hs = p.find.hits.filter(h => h.li === li);
      if (!hs.length) return raw;
      const cur = p.find.hits[p.find.idx];
      const chars = [...raw];
      let res = '';
      for (let ci = 0; ci <= chars.length; ci++) {
        for (const h of hs) if (ci === h.s) res += h === cur ? '\x1b[43m' : '\x1b[7m';
        if (ci < chars.length) res += chars[ci];
        for (const h of hs) if (ci === h.e) res += h === cur ? '\x1b[49m' : '\x1b[27m';
      }
      return res;
    }
    function jumpToHit() {
      const p = page(), h = p.find?.hits?.[p.find.idx];
      if (!h) return;
      const vh = viewHeight();
      p.scroll = Math.max(0, Math.min(Math.max(0, (p.lines?.length || 1) - vh), h.li - (vh >> 1)));
    }
    function findKey(str, key) {
      const p = page(), k = key.name;
      if (k === 'escape' || (key.ctrl && k === 'f')) { mode = 'normal'; status = ''; p.find = null; return render(); }
      if (k === 'return') {
        if (!p.find?.hits?.length) return render();
        p.find.idx = (p.find.idx + 1) % p.find.hits.length;
        jumpToHit();
        status = `Hit ${p.find.idx + 1}/${p.find.hits.length}  Enter=next · Esc=close`;
        return render();
      }
      editKey(str, key);
    }

    const viewHeight = () => Math.max(1, (out.rows || 24) - 4);
    function lines() {
      const p = page(), w = Math.max(10, p.web ? (out.columns || 80) - 2 : Math.min((out.columns || 80) - 4, 96));
      if (p.url === 'about:home' || CFG_URL.test(p.url)) p.w = null;
      if (p.w !== w) {
        if (p.url === 'about:home') p.text = home().text;
        else if (CFG_URL.test(p.url)) p.text = cfgText(p.url);
        p.w = w; p.lines = wrap(p.text, w);
      }
      p.scroll = Math.max(0, Math.min(p.scroll, p.lines.length - viewHeight()));
      return p.lines;
    }

    function render() {
      if (mode === 'view') return;
      if (!page().visual) clearImage();
      if (mode === 'menu') return drawMenu();
      const W = out.columns || 80, H = viewHeight(), p = page(), t = tab(), L = lines();
      const each = Math.max(6, Math.min(22, Math.floor(W / tabs.length)));
      const from = Math.max(0, cur - Math.floor(W / each) + 1);
      const bar = tabs.slice(from, from + Math.floor(W / each)).map((tt, i) =>
      (i + from === cur ? '\x1b[7;1m' : '\x1b[2m') +
      fit(` ${i + from + 1}${tt.priv ? '*' : ''}:${tt.loading ? '… ' : ''}${tt.hist[tt.pos].title}`, each - 1) + '\x1b[0m│').join('') + (tabs.length * each + 3 <= W ? ' + ' : '');

      const label = ' ←  →  ⟳  ⌂ ' + (mode === 'field' ? ' TEXT ▸ ' : mode === 'cfginput' ? ` ${String(cfgInput?.label || 'edit').slice(0, 14)} ▸ `
      : mode === 'find' ? ' FIND ▸ ' : mode === 'spotlight' ? ' SPOTLIGHT ▸ ' : ' ▸ ');
      const span = a => a.reduce((n, c) => n + width(c), 0);
      let shown = p.url, col = 0;
      // only real text-entry modes show the typed text; everything else keeps the URL visible
      if (TYPE_MODES.has(mode) && mode !== 'spotlight') {
        const chars = secret ? [...input].map(() => '*') : [...input];
        let start = 0;
        while (span(chars.slice(start, caret)) > W - label.length - 4) start++;
        shown = chars.slice(start).join('');
        col = label.length + span(chars.slice(start, caret)) + 1;
      }
      const screen = [bar, '\x1b[7;1m' + fit(label + shown, W - 3) + ' ☰ \x1b[0m', '\x1b[2m' + '─'.repeat(W) + '\x1b[0m'];
      for (let i = 0; i < H; i++) {
        const li = p.scroll + i, raw = L[li] || '';
        const seg = p.find?.hits?.some(h => h.li === li) ? markLine(p, raw, li) : raw;
        screen.push(' '.repeat(Math.max(1, Math.floor((W - p.w) / 2))) + paint(seg));
      }
      const pct = L.length <= H ? 100 : Math.round(100 * p.scroll / (L.length - H));
      const info = (num || newTabLink ? `${newTabLink ? 'New tab link' : 'Link'}: ${num}  → ${p.links[num - 1] || ''}`
      : status || (CFG_URL.test(p.url) ? 'j k move · Enter change · Esc back · , settings · q quit'
      : p.visual ? 'click/f links   i type   j k scroll   a adblock   v text view   c color   +/- zoom   ? menu'
      : 'click/number+Enter  g url  t tab  ^f find  ^s search  ? menu  q quit')) + (t.priv ? '  ·  PRIVATE TAB' : '');
      screen.push('\x1b[7m' + fit(' ' + info, W - 6) + fit(pct + '%', 6) + '\x1b[0m');

      let spot = null;
      if (mode === 'spotlight') {          // centered spotlight-style search box
        const bw = Math.min(64, Math.max(24, W - 10)), left = Math.max(1, Math.floor((W - bw - 4) / 2));
        const top = 3 + Math.max(0, Math.floor(H / 2) - 4);
        const b = fg(cfg.theme.accent) || '\x1b[36m', TX2 = fg(cfg.theme.text), D2 = fg(cfg.theme.dim), R2 = '\x1b[0m';
        const q = [...input].slice(0, caret).slice(-(bw - 6)).join('') + '█';
        const hint = 'url, search or :command · Enter';
        const rows = [
          b + '╭' + '─'.repeat(bw + 2) + '╮' + R2,
          b + '│' + R2 + ' ' + fg(cfg.theme.accent, true) + '» ' + R2 + TX2 + q + ' '.repeat(Math.max(0, bw - 2 - dlen(q))) + b + ' │' + R2,
          b + '│' + R2 + ' ' + D2 + hint + ' '.repeat(Math.max(0, bw - dlen(hint))) + b + ' │' + R2,
          b + '╰' + '─'.repeat(bw + 2) + '╯' + R2,
        ];
        // paint() is what turns the deferred style markers (U+F0000+) that fg()
        // returns into real ANSI codes; without it the raw private-use characters
        // reached the terminal and Konsole rendered them as font-fallback icon
        // glyphs ("ghost icons" around and inside the spotlight box)
        rows.forEach((r, i) => { if (screen[top + i] !== undefined) screen[top + i] = ' '.repeat(left) + paint(r); });
        spot = { row: top + 2, col: left + 5 + Math.min(span([...input].slice(0, caret).slice(-(bw - 6))), bw - 5) };
      }
      const typeCursor = mode === 'url' || mode === 'field' || mode === 'cfginput' || mode === 'find';
      if (p.visual) {
        const blank = img.id ? '' : Array.from({ length: H + 1 }, (_, i) => `\x1b[${i + 3};1H\x1b[2K`).join('');
        return out.write('\x1b[?25l\x1b[H' + screen[0] + '\x1b[K\r\n' + screen[1] + blank + `\x1b[${out.rows};1H` + screen[screen.length - 1] +
        (typeCursor ? `\x1b[2;${col}H\x1b[?25h` : ''));
      }
      out.write('\x1b[?25l\x1b[H' + screen.map(s => s + '\x1b[K').join('\r\n') +
      (spot ? `\x1b[${spot.row};${spot.col}H\x1b[?25h` : typeCursor ? `\x1b[2;${col}H\x1b[?25h` : ''));
    }

    /* ---------------- web view: real page pixels via kitty graphics ---------------- */
    const env = process.env;
    const GFX = chrome.available && (env.INTAA_GFX ? env.INTAA_GFX === '1'
    : !!(env.KITTY_WINDOW_ID || env.KONSOLE_VERSION || /kitty|ghostty/.test(env.TERM) || env.TERM_PROGRAM === 'WezTerm'));
    let visual = false, mono = true, zoom = 1, cell = { w: 9, h: 18 }, img = { id: 0, data: '' }, hint = '', menuAt = 0, drawing = false;
    const DATA = path.join(DIR, 'data.json');
    let data = { marks: [], hist: [], session: [] };
    try { data = { ...data, ...JSON.parse(fs.readFileSync(DATA, 'utf8')) }; } catch {}
    const saveData = () => { try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(DATA, JSON.stringify(data), { mode: 0o600 }); } catch {} };
    // session: the open tabs come back on the next start (private tabs are never saved)
    const saveSession = () => {
      try {
        data.session = tabs.filter(x => !x.priv && x.hist[x.pos] && /^(https?:|about:)/.test(x.hist[x.pos].url))
        .map(x => ({ url: x.hist[x.pos].url, title: x.hist[x.pos].title, scroll: x.hist[x.pos].scroll || 0 }));
        saveData();
      } catch {}
    };
    const restoreSession = () => {
      const saved = Array.isArray(data.session) ? data.session.filter(s => s && /^(https?:|about:)/.test(s.url || '')) : [];
      if (!saved.length) return false;
      for (const s of saved.slice(0, 12)) {
        const p = makePage(s.url, s.title || s.url, '');
        p.stale = true;
        tabs.push({ hist: [p], pos: 0, req: 0, loading: false, stale: true });
      }
      cur = 0;
      return true;
    };
    // a restored tab reloads its page the first time it is shown
    const wake = t => { if (t?.stale) { t.stale = false; go(t.hist[t.pos].url, t, true); return true; } return false; };
    const visualPage = (url, title) => ({ ...makePage(url, title || url, ''), visual: true });
    const remember = (url, title) => { data.hist = [{ url, title }, ...data.hist.filter(h => h.url !== url)].slice(0, 200); saveData(); };
    const listPage = (url, title, list) => makePage(url, title,
                                                    `\uE002${title.toUpperCase()}\uE003\n\n` + (list.map((e, i) => `\uE000${e.title}\uE001[${i + 1}]\n  ${e.url}`).join('\n\n') || 'Nothing here yet.'),
                                                    list.map(e => e.url));
    const internal = url => url === 'about:home' ? home() : url === 'about:bookmarks' ? listPage(url, 'Bookmarks', data.marks)
    : url === 'about:history' ? listPage(url, 'History', data.hist)
    : CFG_URL.test(url) ? cfgPage(url)
    : makePage(url, 'Intaanetto', `No such page.\n\n\uE002${url}\uE003\n\n\uE000Go home\uE001[1]`, ['about:home']);

    /* ---------------- home page config (homeconfig.json) ---------------- */
    const CFG_URL = /^about:(config|palette)/;
    const CFG_FILE = path.join(DIR, 'homeconfig.json');
    const DEF_CFG = {
      logo: { text: 'INTAANETTO', font: 'shadow', colors: ['#ffffff'] },
      theme: { accent: '#00d7ff', border: '#767676', text: '#e6e6e6', dim: '#8a8a8a' },
      preset: 'default',
      search: { engine: 'duckduckgo', custom: '' },
      greeting: 'インターネット  ·  terminal browser by vin',
      searchHint: 'Search the web...   (press s)',
      adblock: true,
      exceptions: [],
      show: { keys: true, stats: true },
    };
    const THEMES = {
      default: { theme: { accent: '#00d7ff', border: '#767676', text: '#e6e6e6', dim: '#8a8a8a' }, colors: ['#ffffff'] },
        sunset:  { theme: { accent: '#ff5f87', border: '#af5f5f', text: '#ffd7af', dim: '#af875f' }, colors: ['#ff5f87', '#ffd75f'] },
        fire:    { theme: { accent: '#ff8700', border: '#af5f5f', text: '#ffafaf', dim: '#af5f5f' }, colors: ['#ff8700', '#d70000'] },
        gold:    { theme: { accent: '#ffd75f', border: '#af875f', text: '#ffefc0', dim: '#8a8a8a' }, colors: ['#ffd75f', '#ff8700'] },
        matrix:  { theme: { accent: '#5fd700', border: '#005f00', text: '#afff5f', dim: '#585858' }, colors: ['#5fd700'] },
        ocean:   { theme: { accent: '#00afff', border: '#005f87', text: '#bde8ff', dim: '#5f87af' }, colors: ['#00d7ff', '#005fff'] },
        violet:  { theme: { accent: '#af5fff', border: '#5f5f87', text: '#e0d0ff', dim: '#8787af' }, colors: ['#af5fff', '#ff5fd7'] },
        mono:    { theme: { accent: '#eeeeee', border: '#888888', text: '#cccccc', dim: '#777777' }, colors: ['#ffffff'] },
    };
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')); } catch {}
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
    cfg = {
      ...DEF_CFG, ...cfg,
      logo: {
        text: String(cfg.logo?.text || DEF_CFG.logo.text).toUpperCase().replace(/[^A-Z ]/g, '').trim() || DEF_CFG.logo.text,
        font: cfg.logo?.font === 'hash' ? 'hash' : 'shadow',
        colors: (Array.isArray(cfg.logo?.colors) && cfg.logo.colors.length ? cfg.logo.colors : DEF_CFG.logo.colors).map(c => String(c)),
      },
      theme: { ...DEF_CFG.theme, ...cfg.theme },
      search: { ...DEF_CFG.search, ...cfg.search },
      preset: cfg.preset === undefined ? DEF_CFG.preset : THEMES[cfg.preset] ? cfg.preset : 'custom',
      exceptions: Array.isArray(cfg.exceptions) ? cfg.exceptions.map(x => String(x).toLowerCase()) : [],
      adblock: cfg.adblock !== false,
      show: { ...DEF_CFG.show, ...cfg.show },
    };
    const saveCfg = () => {
      try {
        fs.mkdirSync(DIR, { recursive: true });
        fs.writeFileSync(CFG_FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
      } catch (e) { status = 'Cannot save homeconfig.json: ' + e.message; }
    };
    if (!fs.existsSync(CFG_FILE)) saveCfg();   // write defaults on first run so the file can be hand-edited

    const style = code => {
      const full = `\x1b[${code}m`;
      let i = chrome.styles.indexOf(full);
      if (i < 0) i = chrome.styles.push(full) - 1;
      return String.fromCodePoint(0xF0000 + i);
    };
    const NAMED = { black: '#000000', white: '#ffffff', red: '#d70000', orange: '#ff8700', yellow: '#ffd75f', gold: '#ffd75f', green: '#5fd700', lime: '#afff5f', mint: '#00ffaf', teal: '#00d7af', cyan: '#00d7ff', blue: '#0087ff', sky: '#87d7ff', navy: '#005fff', purple: '#af5fff', violet: '#875fff', magenta: '#ff00ff', pink: '#ff5fd7', rose: '#ff5f87', salmon: '#ff8787', coral: '#ff7043', crimson: '#dc143c', brown: '#af875f', beige: '#ffd7af', grey: '#8a8a8a', gray: '#8a8a8a', darkgray: '#444444', lightgray: '#c0c0c0', silver: '#c0c0c0' };
    function hex2rgb(s) {
      if (Array.isArray(s) && s.length === 3) return s.map(v => Math.max(0, Math.min(255, Number(v) || 0)));
      if (typeof s !== 'string') return null;
      s = NAMED[s.trim().toLowerCase()] || s.trim();
      const short = s.match(/^#?([0-9a-f]{3})$/i);
      const hex = short ? short[1].split('').map(c => c + c).join('') : (s.match(/^#?([0-9a-f]{6})$/i) || [])[1];
      if (!hex) return null;
      const n = parseInt(hex, 16);
      return [n >> 16 & 255, n >> 8 & 255, n & 255];
    }
    const rgb2hex = (r, g, b) => '#' + [r, g, b].map(v => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');
    const fg = (c, bold) => {
      const rgb = hex2rgb(c);
      if (!rgb) return '';
      const r = Math.round(rgb[0]), g = Math.round(rgb[1]), b = Math.round(rgb[2]);
      return style(`${bold ? '1;' : ''}38;2;${r};${g};${b}`);
    };
    const dlen = s => [...String(s).replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '')].reduce((n, ch) => n + width(ch), 0);
    function grad(colors, n) {
      const stops = (colors || []).map(hex2rgb).filter(Boolean);
      if (!stops.length || n < 1) return [];
      if (stops.length === 1 || n === 1) return Array(n).fill(stops[0]);
      const out = [];
      for (let i = 0; i < n; i++) {
        const t = i / (n - 1) * (stops.length - 1), lo = stops[Math.floor(t)], hi = stops[Math.min(stops.length - 1, Math.floor(t) + 1)];
        out.push([0, 1, 2].map(j => lo[j] + (hi[j] - lo[j]) * (t % 1)));
      }
      return out;
    }
    function logoLines(w) {
      const F = cfg.logo.font === 'hash' ? FONTH : FONT;
      const word = String(cfg.logo.text ?? 'INTAANETTO').toUpperCase().replace(/[^A-Z]/g, '') || 'INTAANETTO';
      const cols = grad(cfg.logo.colors, word.length);
      const block = (letters, off) => F.A.map((_, i) => letters.map((c, j) => fg(cols[off + j] || cols[0]) + (F[c] || F.A)[i]).join(''));
      const wof = s => s.split('').reduce((a, c) => a + ((F[c] || F.A)[0]?.length || 0), 0);
      if (w >= wof(word)) return block([...word], 0);
      const half = Math.ceil(word.length / 2);
      if (w >= Math.max(wof(word.slice(0, half)), wof(word.slice(half))))
        return [...block([...word.slice(0, half)], 0), ...block([...word.slice(half)], half)];
      return [[...word].map((c, j) => fg(cols[j]) + c).join('')];
    }
    const PALETTE = ['#ffffff', '#ff5f87', '#ff005f', '#d70000', '#ff8700', '#ffaf00', '#ffd75f', '#ffff87',
'#d7ff5f', '#afff5f', '#5fd700', '#00d700', '#00d75f', '#00ffaf', '#00d7af', '#00d7d7',
'#00d7ff', '#0087ff', '#005fff', '#5f5fff', '#875fff', '#af5fff', '#d75fff', '#ff00ff',
'#ff5fd7', '#ff87af', '#ffafaf', '#ffd7af', '#af875f', '#af5f5f', '#875f5f', '#5f5f87',
'#c0c0c0', '#a8a8a8', '#909090', '#787878', '#606060', '#484848', '#303030', '#181818',
'#ff5252', '#4e93f6', '#a0c8ff', '#c9c9c9', '#ff7043', '#ff8f1f', '#5fff87', '#ff8fd7'];
let cfgCur = 0, cfgSaved = null, cfgModel = [], cfgRows = [], palHits = [], cfgInput = null, cfgPal = null, cfgConfirm = 0;
const getPath = p => p.reduce((o, k) => (o ?? {})[k], cfg);
function setPath(p, v) { let o = cfg; for (let i = 0; i < p.length - 1; i++) o = o[p[i]] = o[p[i]] ?? {}; o[p[p.length - 1]] = v; }

function cfgText(url) {
  const T = cfg.theme, A = fg(T.accent, true), TX = fg(T.text), D = fg(T.dim), R = style('0');
  const w = Math.max(10, Math.min((out.columns || 80) - 4, 96));
  cfgModel = []; cfgRows = []; palHits = [];
  const L = [], model = cfgModel, rows = cfgRows;
  const add = s => L.push(s ?? '');
  const mark = i => i === cfgCur ? A + '❯ ' : '  ';
  const lbl = (i, name) => mark(i) + TX + name.padEnd(15);
  const row = (desc, mk) => { const i = model.length; model.push(desc); rows.push({ line: L.length, i }); add(mk(i)); };
  const sw = c => fg(c) + '██' + R + D;
  const val = (v, n) => D + String(v ?? '').slice(0, n);
  const cur = cfgPal ? getPath(cfgPal.target) : '';
  if (url === 'about:config') {
    add();
    add('  ' + A + 'HOME SETTINGS' + R + D + '   ·   ' + CFG_FILE);
    add();
    for (const ln of logoLines(w)) add(' '.repeat(Math.max(0, (w - dlen(ln)) >> 1)) + ln);
    add();
    add('  ' + A + 'LOGO' + R + D + '   ·   one color = solid · more = gradient');
    cfg.logo.colors.forEach((c, i) => row({ t: 'logoColor', i }, j => lbl(j, 'Logo color ' + (i + 1)) + sw(c) + '  ' + val(c, 10) + (cfg.logo.colors.length > 1 ? TX + '   x removes' : '')));
    row({ t: 'addColor' }, j => mark(j) + D + '+ add a gradient color');
    row({ t: 'text', key: 'logo.text', label: 'Logo text' }, j => lbl(j, 'Logo text') + val(cfg.logo.text, 24));
    row({ t: 'font' }, j => lbl(j, 'Logo font') + A + cfg.logo.font + R);
    add();
    add('  ' + A + 'THEME');
    row({ t: 'preset' }, j => lbl(j, 'Preset theme') + A + (cfg.preset || 'custom') + R);
    for (const [k, label] of [['accent', 'Accent color'], ['border', 'Border color'], ['text', 'Text color'], ['dim', 'Dim color']])
      row({ t: 'color', key: 'theme.' + k, label }, j => lbl(j, label) + sw(T[k]) + '  ' + val(T[k], 10));
    add();
    add('  ' + A + 'TEXT');
    for (const [k, label] of [['greeting', 'Greeting'], ['searchHint', 'Search hint']])
      row({ t: 'text', key: k, label }, j => lbl(j, label) + val(cfg[k], 40));
    add();
    add('  ' + A + 'SEARCH' + R + D + '   ·   bangs: yt gh w so mdn aw dd g b');
    row({ t: 'engine' }, j => lbl(j, 'Engine') + A + (cfg.search?.engine || 'duckduckgo') + R);
    if ((cfg.search?.engine || '') === 'custom')
      row({ t: 'text', key: 'search.custom', label: 'Custom URL' }, j => lbl(j, 'Custom URL') + val(cfg.search?.custom, 40));
    add();
    add('  ' + A + 'ADBLOCKER' + R + D + '   ·   press a anywhere to flip');
    row({ t: 'adblock' }, j => lbl(j, 'Ad blocker') + (cfg.adblock ? A + 'ON' : D + 'OFF') + R);
    add('  ' + D + 'ad + tracker hosts + tracking params · :adblock off situs.com');
    if ((cfg.exceptions || []).length) add('  ' + D + 'adblock off for: ' + cfg.exceptions.join(', '));
    add('  ' + D + `${adsBlocked + chrome.adCount()} ads blocked this session`);
    add();
    add('  ' + A + 'SECTIONS');
    for (const [k, label] of [['keys', 'KEYS help box'], ['stats', 'Stats line']])
      row({ t: 'toggle', key: 'show.' + k, label }, j => lbl(j, label) + (cfg.show[k] ? A + 'shown' : D + 'hidden') + R);
    add();
    row({ t: 'reset' }, j => mark(j) + TX + 'Reset everything to defaults');
    add();
    add('  ' + D + 'j k move · Enter change · Esc back · saved to homeconfig.json');
  } else {
    add();
    add('  ' + A + 'PICK A COLOR' + R + D + '   ·   ' + String(cfgPal?.label || ''));
    add('  ' + D + 'current:  ' + sw(String(cur ?? '')) + ' ' + val(cur, 10));
    add();
    for (let r = 0; r < PALETTE.length; r += 8) {
      const cells = [];
      for (let k = 0; k < 8 && r + k < PALETTE.length; k++) {
        const idx = r + k, c = PALETTE[idx];
        model.push({ t: 'swatch', i: idx });
        palHits.push({ line: L.length, x0: 2 + k * 6, x1: 2 + k * 6 + 5, i: idx });
        cells.push(idx === cfgCur ? R + ' [' + fg(c) + '██' + R + '] ' : '  ' + fg(c) + '██' + '  ');
      }
      add('  ' + cells.join(''));
    }
    add();
    row({ t: 'hex' }, j => mark(j) + TX + 'type a hex code or color name');
    row({ t: 'back' }, j => mark(j) + TX + 'back');
    add();
    add('  ' + D + 'hjkl / arrows move · Enter picks · click a swatch · Esc back');
  }
  if (cfgCur >= model.length) cfgCur = Math.max(0, model.length - 1);
  return L.join('\n');
}
const cfgPage = url => ({ url, title: url === 'about:config' ? 'Home settings' : 'Color', text: cfgText(url), links: [], scroll: 0 });
function cfgScroll() {
  const p = page(), at = cfgRows.find(r => r.i === cfgCur);
  if (!at) return;
  if (at.line < p.scroll) p.scroll = at.line;
  else if (at.line >= p.scroll + viewHeight()) p.scroll = at.line - viewHeight() + 1;
  p.scroll = Math.max(0, p.scroll);
}
function cfgAsk(label, value, run) {
  cfgInput = { label: String(label), run };
  mode = 'cfginput'; secret = false;
  input = String(value ?? ''); caret = [...input].length;
  render();
}
function cfgCommit(v) { const cb = cfgInput; cfgInput = null; cb?.run(v); }
function cfgBack() {
  const t = tab();
  if (t.pos > 0) {
    t.req++; t.loading = false; t.pos--; img.data = '';
    if (cfgSaved != null) { cfgCur = cfgSaved; cfgSaved = null; }
    if (page().visual) return go(page().url, t, true);
    return render();
  }
  cfgSaved = null;
  go('about:home');
}
function openPalette(target, label) {
  cfgPal = { target, label };
  cfgSaved = cfgCur;
  const cur = String(getPath(target) ?? '');
  cfgCur = Math.max(0, PALETTE.findIndex(c => c.toLowerCase() === cur.toLowerCase()));
  go('about:palette');
}
function applyPick(hex) {
  if (!cfgPal) return render();
  setPath(cfgPal.target, hex);
  cfg.preset = 'custom';
  saveCfg();
  status = 'Saved: ' + hex;
  cfgBack();
}
function cfgEnter() {
  const m = cfgModel[cfgCur];
  if (!m) return render();
  const twoStep = () => {
    if (cfgConfirm > Date.now() - 4000) { cfgConfirm = 0; return true; }
    cfgConfirm = Date.now();
    status = 'Press Enter again to confirm';
    render();
    return false;
  };
  if (m.t === 'swatch') return applyPick(PALETTE[m.i]);
  if (m.t === 'hex') return cfgAsk('hex or name', '#', v => {
    const rgb = hex2rgb(v);
    if (!rgb) { status = 'Not a color: ' + v; return render(); }
    applyPick(rgb2hex(rgb[0], rgb[1], rgb[2]));
  });
  if (m.t === 'back') return cfgBack();
  if (m.t === 'color') return openPalette(m.key.split('.'), m.label);
  if (m.t === 'logoColor') return openPalette(['logo', 'colors', m.i], 'Logo color ' + (m.i + 1));
  if (m.t === 'text') {
    const p = m.key.split('.');
    return cfgAsk(m.label, getPath(p) ?? '', v => {
      let v2 = String(v).trim();
      if (!v2) v2 = m.key === 'greeting' ? DEF_CFG.greeting : m.key === 'logo.text' ? DEF_CFG.logo.text
        : m.key === 'search.custom' ? DEF_CFG.search.custom : DEF_CFG.searchHint;
      if (m.key === 'logo.text') v2 = v2.toUpperCase().replace(/[^A-Z ]/g, '').trim() || DEF_CFG.logo.text;
      setPath(p, v2);
      saveCfg(); status = 'Saved';
      render();
    });
  }
  if (m.t === 'toggle') { const p = m.key.split('.'); setPath(p, !getPath(p)); saveCfg(); status = 'Saved'; return render(); }
  if (m.t === 'adblock') return toggleAds();
  if (m.t === 'addColor') { cfg.logo.colors.push(cfg.logo.colors[cfg.logo.colors.length - 1] || '#ffffff'); saveCfg(); return render(); }
  if (m.t === 'preset') {
    const names = Object.keys(THEMES);
    const next = names[(names.indexOf(cfg.preset) + 1) % names.length] || names[0];
    cfg.preset = next;
    cfg.theme = { ...THEMES[next].theme };
    cfg.logo.colors = [...THEMES[next].colors];
    saveCfg(); status = 'Theme preset: ' + next;
    return render();
  }
  if (m.t === 'font') { cfg.logo.font = cfg.logo.font === 'hash' ? 'shadow' : 'hash'; saveCfg(); status = 'Logo font: ' + cfg.logo.font; return render(); }
  if (m.t === 'engine') {
    const list = [...Object.keys(ENGINES), 'custom'];
    const next = list[(list.indexOf(cfg.search?.engine || 'duckduckgo') + 1) % list.length];
    cfg.search = { ...(cfg.search || {}), engine: next };
    if (next === 'custom' && !cfg.search.custom) cfg.search.custom = 'https://search.example.com/?q=%s';
      saveCfg(); status = 'Search engine: ' + next;
    return render();
  }
  if (m.t === 'reset') {
    if (!twoStep()) return;
    cfg = JSON.parse(JSON.stringify(DEF_CFG));
    saveCfg(); status = 'Settings reset to defaults';
    return render();
  }
  render();
}
function cfgKey(str, key) {
  const k = key.name, url = page().url, m = cfgModel[cfgCur];
  const grid = url.startsWith('about:palette');
  const move = d => {
    let nd = d;
    if (grid && m?.t === 'swatch' && Math.abs(d) > 1) {
      if (d > 0) { const room = PALETTE.length - 1 - cfgCur; nd = room >= 8 ? 8 : Math.max(1, room); }
      else nd = -Math.min(8, cfgCur);
    }
    cfgCur = Math.max(0, Math.min(cfgModel.length - 1, cfgCur + nd));
    cfgScroll(); render();
  };
  if (k === 'return') { cfgEnter(); return true; }
  if (k === 'escape') { cfgBack(); return true; }
  if (/^\d$/.test(str)) return true;
  if (k === 'down' || str === 'j') { move(grid && m?.t === 'swatch' ? 8 : 1); return true; }
  if (k === 'up' || str === 'k') { move(grid && m?.t === 'swatch' ? -8 : -1); return true; }
  if (grid && (k === 'right' || str === 'l')) { move(1); return true; }
  if (grid && (k === 'left' || str === 'h')) { move(-1); return true; }
  if (str === 'x' && m?.t === 'logoColor' && cfg.logo.colors.length > 1) {
    cfg.logo.colors.splice(m.i, 1);
    saveCfg(); status = 'Logo color removed';
    render(); return true;
  }
  return false;
}

function clearImage() {
  // always send the kitty deletes, never guard on img.id: a fresh process has
  // img.id 0, so images left on screen by a previous session (crash, killed
  // terminal tab, OOM) were never deleted and floated over the text UI as
  // ghost icons leaking through the spotlight box
  out.write('\x1b_Ga=d,d=A,q=2\x1b\\\x1b_Ga=d,d=I,i=1,q=2\x1b\\\x1b_Ga=d,d=I,i=2,q=2\x1b\\');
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
    if (url !== p.url && ready !== 'loading' && /^https?:/.test(url)) { push(t, visualPage(url, title)); if (!t.priv) remember(url, title); render(); return; }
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
    if (!t.priv) remember(u, p.title);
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
  const MENU = [['New tab', 't'], ['New private tab', 'P'], ['Reopen closed tab', 'T'], ['Close tab', 'x'], ['Find in page', 'ctrl+f'], ['Spotlight search', 'ctrl+s'], ['Back', 'b'], ['Forward', ']'], ['Reload', 'r'], ['Home', 'h'], ['Home settings', ','], ['Ad blocker on/off', 'a'], ['Open URL / search', 'g'],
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
  const run = c => { closeMenu(); c.startsWith('ctrl+') ? onKey('', { name: c.slice(5), ctrl: true }) : onKey(c, { name: c }); };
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
  else if (str === ',') go('about:config');
  else if (str === 'T') reopenTab();
  else if (str === 'P') { newTab(true); status = 'New private tab  (history + cookies are not saved)'; render(); }
  else if (str === 'a') toggleAds();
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
  if (b === 1) return middleClick(p, x, y, cols);          // middle click: open link in new tab
  if (b === 2) {                                            // right click: close tab / menu
    if (mode === 'menu') return closeMenu();
    if (mode !== 'normal') { mode = 'normal'; status = ''; }
    if (y === 1) {
      const each = Math.max(6, Math.min(22, Math.floor(cols / tabs.length)));
      const i = Math.max(0, cur - Math.floor(cols / each) + 1) + Math.floor((x - 1) / each);
      if (i < tabs.length) {
        const t = tabs[i];
        t.req++; chrome.close(t);
        closed.push(tabs.splice(i, 1)[0]);
        if (closed.length > 24) closed.shift();
        if (!tabs.length) return quit();
        cur = Math.min(cur, tabs.length - 1);
        saveSession();
      }
      return render();
    }
    return openMenu();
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
    if (i < tabs.length) { cur = i; img.data = ''; wake(tabs[i]); } else newTab();
    return render();
  }
  if (y === 2) {
    if (x > cols - 3) return openMenu();
    return press(x <= 3 ? 'b' : x <= 6 ? ']' : x <= 9 ? 'r' : x <= 12 ? 'h' : 'g');
  }
  if (y >= (out.rows || 24)) return;
  if (p.visual) return click((x - 0.5) * cell.w / zoom, (y - 2.5) * cell.h / zoom);
  if (CFG_URL.test(p.url)) {
    const li = p.scroll + y - 4, cx = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
    const sw = palHits.find(h => h.line === li && cx >= h.x0 && cx <= h.x1);
    if (sw) { cfgCur = sw.i; return applyPick(PALETTE[sw.i]); }
    const hit = cfgRows.find(r => r.line === li);
    if (hit) { cfgCur = hit.i; cfgScroll(); cfgEnter(); }
    return render();
  }
  // reader view: follow the [n] nearest to the click
  const line = (lines()[p.scroll + y - 4] || '').replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
  const col = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
  const hit = [...line.matchAll(/[\[(](\d+)[\])]/g)].find(m => col <= m.index + m[0].length);
  if (hit) { num = hit[1]; press('\r', 'return'); }
}

// middle click: open the link under the cursor in a new tab
function middleClick(p, x, y, cols) {
  if (mode === 'menu' || mode === 'view') return;
  const t = tab();
  if (p.visual) {
    const px = (x - 0.5) * cell.w / zoom, py = (y - 2.5) * cell.h / zoom;
    return chrome.js(t, `(document.elementFromPoint(${px},${py})?.closest('a[href]')||{}).href||''`)
    .then(u => { if (/^https?:/.test(u || '')) { newTab(); go(u); } }).catch(() => {});
  }
  if (y < 3 || y >= (out.rows || 24)) return;
  const line = (lines()[p.scroll + y - 4] || '').replace(/[\uE000-\uE003\u{F0000}-\u{FFFFD}]/gu, '');
  const col = x - 1 - Math.max(1, Math.floor((cols - p.w) / 2));
  const hit = [...line.matchAll(/[\[(](\d+)[\])]/g)].find(m => col <= m.index + m[0].length);
  const url = hit && /^https?:/.test(p.links[hit[1] - 1] || '') ? p.links[hit[1] - 1] : null;
  if (url) { newTab(); go(url); }
}

/* ---------------- input ---------------- */
function quit(err) {
  try { saveSession(); } catch {}
  chrome.kill();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  clearImage();
  out.write('\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l');
  if (err) console.error(err);
  process.exit(err ? 1 : 0);
}

function editKey(str, key) {
  const a = [...input];
  if (key.name === 'return') {
    const was = mode;
    mode = 'normal';
    return was === 'field' ? act(field, input) : was === 'cfginput' ? cfgCommit(input) : submit(input);
  }
  if (key.name === 'escape') { if (mode === 'cfginput') cfgInput = null; mode = 'normal'; }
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
  if (mode === 'find') {
    const p = page();
    p.find = findHits(p);
    status = p.find.hits.length ? `Hit ${Math.min(p.find.idx + 1, p.find.hits.length)}/${p.find.hits.length}  Enter=next · Esc=close`
    : p.find.q ? 'No matches' : '';
  }
  render();
}

function onKey(str, key = {}) {
  const k = key.name, p = page(), t = tab();
  if (key.ctrl && k === 'c') return quit();
  if (mode === 'view') { viewing++; chrome.pause(tab()); mode = 'normal'; out.write('\x1b[2J'); return render(); }
  if (mode === 'menu') return menuKey(str, key);
  if (mode === 'insert') return typeKey(str, key);
  if (mode === 'hint') return hintKey(str, key);
  if (mode === 'find') return findKey(str, key);
  if (mode !== 'normal') return editKey(str, key);
  status = '';
  if (CFG_URL.test(p.url) && cfgKey(str, key)) return;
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
  if (key.ctrl && k === 's') {
    if (p.visual) { status = 'Press v for text view first'; return render(); }
    mode = 'spotlight'; secret = false; input = ''; caret = 0;
    clearImage(); out.write('\x1b[2J');   // spotlight opens over a fully wiped screen, like the menu
    return render();
  }
  if (key.ctrl && k === 'f') {
    if (p.visual) { status = 'Press v for text view first'; return render(); }
    mode = 'find'; secret = false; input = ''; caret = 0; p.find = null;
    clearImage(); out.write('\x1b[2J');   // find opens over a fully wiped screen too
    return render();
  }
  if (str === 'g' || str === '/' || (key.ctrl && k === 'l')) {
    mode = 'url'; secret = false;
    input = str === '/' || p.url === 'about:home' ? '' : p.url;
    caret = [...input].length;
  } else if (str === 't' || (key.ctrl && k === 't')) newTab();
  else if (str === 'x' || (key.ctrl && k === 'w')) {
    t.req++;
    chrome.close(t);
    closed.push(tabs.splice(cur, 1)[0]);
    if (closed.length > 24) closed.shift();
    if (!tabs.length) return quit();
    cur = Math.min(cur, tabs.length - 1);
    saveSession();
  } else if (k === 'tab') { cur = (cur + (key.shift ? tabs.length - 1 : 1)) % tabs.length; wake(tab()); }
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
const VERSION = '1.1.1';
const argv = process.argv.slice(2);
const FLAG_RE = /^(--help|-h|--version|-v|--private|-p)$/;
const flags = argv.filter(a => FLAG_RE.test(a));
const args = argv.filter(a => !FLAG_RE.test(a));
if (flags.includes('--help') || flags.includes('-h')) {
  console.log(`Intaanetto ${VERSION} - a terminal web browser (Node 18+, built-in modules only)

  Usage: intaanetto [url | search terms | :command] [options]

  Options:
  -h, --help      show this help and exit
  -v, --version   show the version and exit
  -p, --private   start in a private tab (own cookies, nothing saved)

  Keys:  g url · t tab · x close · ctrl+f find · ctrl+s spotlight
  P private tab · T reopen closed tab · a adblock · ? menu · q quit

  Commands:  :config  :adblock [on|off [host]]  :clear history|bookmarks|cookies|all`);
  process.exit(0);
}
if (flags.includes('--version') || flags.includes('-v')) { console.log('Intaanetto ' + VERSION); process.exit(0); }
const privArg = flags.includes('--private') || flags.includes('-p');
if (!process.stdin.isTTY || !out.isTTY) { console.error('Run Intaanetto in an interactive terminal.'); process.exit(1); }
if (typeof fetch !== 'function') { console.error('Node.js 18 or newer is required.'); process.exit(1); }
process.on('uncaughtException', quit);
process.on('unhandledRejection', quit);
const keys = new (require('stream').PassThrough)();
readline.emitKeypressEvents(keys);
keys.on('keypress', onKey);
process.stdin.setRawMode(true);
// bracketed paste: ESC[200~ ... ESC[201~ — strip the markers and the newlines,
// so pasting a URL never also sends Enter
let pasteOn = false, pasteAcc = '';
function deliverPaste(text) {
  text = String(text).replace(/\r\n?|\n/g, ' ').replace(/ {2,}/g, ' ').trim();
  if (!text) return;
  if (TYPE_MODES.has(mode)) {
    const a = [...input], add = [...text];
    a.splice(caret, 0, ...add); caret += add.length; input = a.join('');
    if (mode === 'find') { const p = page(); p.find = findHits(p); status = p.find.hits.length ? `Hit 1/${p.find.hits.length}` : 'No matches'; }
    render();
  } else if (mode === 'normal') submit(text);
}
function feed(s) {
  for (;;) {
    if (pasteOn) {
      const e = s.indexOf('\x1b[201~');
      if (e < 0) { pasteAcc = (pasteAcc + s).slice(-65536); return; }
      pasteAcc += s.slice(0, e); s = s.slice(e + 6);
      pasteOn = false; deliverPaste(pasteAcc); pasteAcc = '';
      continue;
    }
    const b = s.indexOf('\x1b[200~');
    if (b < 0) break;
    if (b) keys.write(s.slice(0, b));
    s = s.slice(b + 6);
    pasteOn = true;
  }
  if (s) keys.write(s);
}
process.stdin.on('data', chunk => {
  const s = chunk.toString()
  .replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, b, x, y, k) => { if (k === 'M') mouse(+b, +x, +y); return ''; })
  .replace(/\x1b\[([46]);(\d+);(\d+)t/g, (_, type, h, w) => {
    if (+h && +w) cell = type === '6' ? { w: +w, h: +h } : { w: Math.floor(w / out.columns), h: Math.floor(h / out.rows) };
    return '';
  });
  feed(s);
});
out.on('resize', () => { clearImage(); out.write('\x1b[2J\x1b[14t\x1b[16t'); render();
  clearTimeout(resizing); resizing = setTimeout(() => { if (page().web) reread(); }, 500); });
let resizing;
setInterval(tick, 130);
// wipe images a previous session may have left on screen, enter the alt screen
// and wipe again (some terminals keep kitty image placements across the switch)
out.write('\x1b_Ga=d,d=A,q=2\x1b\\\x1b[?1049h\x1b_Ga=d,d=A,q=2\x1b\\\x1b[2J\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[14t\x1b[16t');
process.on('exit', chrome.kill);
// download progress from Chromium
let dlName = '', dlLast = 0;
chrome.downloadHook((st, name, got, total) => {
  if (st === 'begin') dlName = name || 'download';
  const kb = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' kB';
  status = st === 'completed' ? `Saved ${dlName} to ~/Downloads`
  : st === 'canceled' ? 'Download canceled'
  : st === 'begin' ? `Downloading ${dlName}...`
  : `Downloading ${dlName}  ${kb(got)}${total ? ' / ' + kb(total) : ''}`;
  if (Date.now() - dlLast > 250) { dlLast = Date.now(); render(); }
});
const restored = restoreSession();
if (privArg || !restored) newTab(privArg);
render();
wake(tab());
if (args.length) submit(args.join(' '));
