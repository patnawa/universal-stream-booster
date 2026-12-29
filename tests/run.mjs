// Plays every page in tests/pages with the extension's scripts injected, in
// headless browsers with throwaway profiles. See "Tests" in README.md.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const content = read('extension/content.js'), early = read('extension/early.js');
const PARALLEL = 6;

const browser = [process.env.CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium'].find((p) => p && fs.existsSync(p));

// ---- checks without a browser ----
function staticChecks() {
  const bad = [];
  const version = JSON.parse(read('extension/manifest.json')).version;
  const user = read('universal-stream-booster.user.js').split('\n');
  if (!content.includes(`const VERSION = '${version}'`)) bad.push('VERSION in content.js differs from manifest.json');
  if (!user.some((l) => /@version/.test(l) && l.trim().endsWith(' ' + version))) bad.push('userscript @version differs from manifest.json');
  if (user.slice(9).join('\n') !== content) bad.push('userscript body differs from content.js');

  const grab = (n) => { const i = content.indexOf(`  function ${n}(`); return content.slice(i, content.indexOf('\n  }\n', i) + 4); };
  const film = [[1280, 534, 2e6], [1920, 800, 5e6], [3840, 1600, 16e6]].map(([width, height, bitrate]) => ({ width, height, bitrate }));
  for (const [screen, want] of [[720, 0], [1080, 1], [1440, 2], [2160, 2]]) {
    const got = new Function('ls', `const CFG={maxHeight:0,capToScreen:true,adaptQuality:true},S={netDrop:0,decodeDrop:0},screenCap=()=>${screen};
      ${grab('fullHeight')}${grab('pickLevel')} return pickLevel(ls.map((l)=>({height:fullHeight(l),bitrate:l.bitrate})))`)(film);
    if (got !== want) bad.push(`widescreen film on a ${screen}p screen: level ${got}, expected ${want}`);
  }

  // download speed: one late answer does not count, a slow transfer or a server that is always late does
  const speedOf = new Function('segs', `${grab('segmentSpeed')} return segmentSpeed({ levels: [{ details: { fragments:
    segs.map(([wait, ms], i) => ({ stats: { loaded: 1e6, loading: { start: i * 1e4, first: i * 1e4 + wait, end: i * 1e4 + wait + ms } } })) } }] }) / 1e6`);
  const quick = [10, 40];
  for (const [what, segs, lo, hi] of [
    ['one late answer', [quick, quick, quick, quick, [2700, 40]], 100, 200],
    ['two late answers', [quick, quick, quick, [1200, 40], [2700, 40]], 100, 200],
    ['slow transfers', Array(5).fill([10, 4000]), 1.5, 2.5],
    ['line turned slow', [quick, quick, quick, quick, [10, 4000]], 5, 15],
    ['always late', Array(5).fill([4000, 10]), 1.5, 2.5],
  ]) {
    const got = speedOf(segs);
    if (!(got >= lo && got <= hi)) bad.push(`speed, ${what}: ${got} Mbit/s, expected ${lo}-${hi}`);
  }
  return bad;
}

// ---- browser session ----
let nextPort = 9700;
async function open(page, { extension = true, patch = (s) => s } = {}) {
  const port = nextPort++, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usbtest-'));
  const proc = spawn(browser, ['--headless=new', '--mute-audio', '--autoplay-policy=no-user-gesture-required',
    '--no-first-run', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, 'about:blank'], { stdio: 'ignore' });
  const close = async () => { proc.kill(); await sleep(800); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
  try {
    let tab;
    for (let i = 0; i < 60 && !tab; i++) {
      await sleep(250);
      try { tab = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === 'page'); } catch {}
    }
    const ws = new WebSocket(tab.webSocketDebuggerUrl), waiting = new Map(), errors = [];
    await new Promise((r) => { ws.onopen = r; });
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) waiting.get(m.id)?.(m.result || {});
      else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) errors.push(`HTTP ${m.params.response.status} ${m.params.response.url}`);
      else if (m.method === 'Network.loadingFailed' && !m.params.canceled) errors.push(`load failed: ${m.params.errorText} (${m.params.type})`);
      else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    };
    let id = 0;
    const cdp = (method, params = {}) => new Promise((r) => { waiting.set(++id, r); ws.send(JSON.stringify({ id, method, params })); setTimeout(() => r({}), 8000); });
    const js = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.value;
    await cdp('Page.enable'); await cdp('Runtime.enable'); await cdp('Network.enable');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false, screenWidth: 2560, screenHeight: 1440 });
    if (extension) await cdp('Page.addScriptToEvaluateOnNewDocument', { source: early });
    await cdp('Page.navigate', { url: `http://localhost:${server.address().port}/${page}.html` });
    for (let i = 0; i < 40 && await js('document.readyState') !== 'complete'; i++) await sleep(250);
    if (extension) await js(patch(content).replace('const S = {', 'const S = window.__S = {'));
    const state = async () => JSON.parse(await js(`(() => {
      const S = window.__S, v = S && S.video, a = S && S.ad;
      if (!v) return '{}';
      let ahead = 0, levels = [];
      for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + .5) ahead = v.buffered.end(i) - v.currentTime;
      try { levels = a.levels().map((l) => l.height); } catch (e) {}
      const hud = document.getElementById('universal-stream-booster-hud');
      return JSON.stringify({ player: a && a.name, levels, t: +v.currentTime.toFixed(1), height: v.videoHeight, ahead: Math.round(ahead),
        paused: v.paused, auto: !!(a && a.abr), locked: !!(a && a.locked && a.locked()), hud: hud && hud.textContent,
        hudTop: hud && Math.round(hud.getBoundingClientRect().top - v.getBoundingClientRect().top) });
    })()`) || '{}');
    const until = async (ok, ms) => {
      const start = Date.now(); let s;
      do { s = await state(); if (ok(s)) return { ...s, took: Math.round((Date.now() - start) / 1000) }; await sleep(500); } while (Date.now() - start < ms);
      throw new Error('not reached: ' + ok + '\n      last state ' + JSON.stringify(s));
    };
    const click = async (sel) => {
      const [x, y] = await js(`(() => { const r = document.querySelector('${sel}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
      for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    };
    const move = (x, y) => cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    const speed = (mbit) => cdp('Network.emulateNetworkConditions', { offline: false, latency: mbit ? 80 : 0, downloadThroughput: mbit ? mbit * 125000 : -1, uploadThroughput: -1 });
    return { js, state, until, click, move, speed, errors, close };
  } catch (e) { await close(); throw e; }
}

// ---- tests ----
// The player is found, plays, and drops to a lower picture when the PC cannot keep up.
const attaches = (page, player) => async (b) => {
  const s = await b.until((s) => s.player && s.levels.length > 1 && s.t > 3 && !s.paused && s.height >= 1080, 30000);
  if (s.player !== player) throw new Error(`found as ${s.player}, expected ${player}`);
  await b.js('__S.decodeDrop = 2; __S.lastStep = performance.now(); __S.ad.forced = -1; __S.applyTries = 0; 0');
  const low = await b.until((s) => s.height < 1080 && !s.paused, 25000);
  return `${s.height} -> ${low.height} in ${low.took}s`;
};
const start = (b) => b.until((s) => s.player && s.t > 5 && s.height >= 1080 && s.auto, 30000);
const slowSpell = async (b) => {
  await start(b);
  await b.speed(2);
  await b.js('document.querySelector("video").currentTime = 400; 0');
  const slow = await b.until((s) => s.t > 401 && s.height < 1080, 40000);
  await sleep(6000);
  await b.speed(0);
  const back = await b.until((s) => s.height >= 1080, 45000);
  return `plays after ${slow.took}s at 2 Mbit/s, 1080p again ${back.took}s after recovery`;
};

const tests = {
  dash5: attaches('dash5', 'dash.js'), dash4: attaches('dash4', 'dash.js'), dashreact: attaches('dashreact', 'dash.js'),
  vidstackdash: attaches('vidstackdash', 'dash.js'), vidstack: attaches('vidstack', 'vidstack'),
  vue2: attaches('vue2', 'hls.js'), vue3data: attaches('vue3data', 'hls.js'), vue3setup: attaches('vue3setup', 'hls.js'),
  react: attaches('react', 'hls.js'), hlsvideo: attaches('hlsvideo', 'hls.js'), mux: attaches('mux', 'hls.js'),
  artplayer: attaches('artplayer', 'hls.js'), dplayer: attaches('dplayer', 'hls.js'),
  shakaui: attaches('shakaui', 'shaka'), shakapriv: attaches('shakapriv', 'shaka'),
  'slow-pinned': slowSpell, 'slow-vidstack': slowSpell,
  // Plain files: no player to control, and the badge says who does the buffering.
  mp4: async (b) => {
    const s = await b.until((s) => s.t > 2 && /MP4 \(browser buffer\)/.test(s.hud || ''), 25000);
    if (s.player) throw new Error('unexpected player ' + s.player);
    return s.hud;
  },
  // Social feeds: no badge over the video, only a short note during a hold.
  feed: async (b) => {
    await b.until((s) => s.t > 2, 25000);
    for (let i = 0; i < 8; i++) { await b.move(300 + i * 5, 300); await sleep(250); }
    let s = await b.state();
    if (s.hud) throw new Error('badge covers the video: ' + s.hud);
    const hold = (on) => b.js(`__S.held = ${on}; document.dispatchEvent(new Event('fullscreenchange'));
      (() => { const h = document.getElementById('universal-stream-booster-hud'); return h && h.style.opacity + h.textContent; })()`);
    const during = await hold(true), after = await hold(false);
    if (during !== '1rebuffering…' || !after.startsWith('0')) throw new Error('hold note: ' + during + ' / ' + after);
    return 'no badge; note only during a hold';
  },
  // Paused, and the file arrives while the badge is already up: with the mouse
  // moving, the badge must not keep its first, empty text.
  mp4paused: async (b) => {
    await b.until((s) => s.hud, 10000);
    await b.js('load(); 0');
    for (let i = 0; i < 40; i++) {
      await b.move(300 + i * 5, 300);
      await sleep(250);
      const s = await b.state();
      if (s.paused && /buffer: [1-9]\d*s .*MP4/.test(s.hud)) return s.hud;
    }
    throw new Error('stale badge: ' + JSON.stringify(await b.state()));
  },
  // hls.js gets no speed measurement and the site pins a low level: still reaches the top.
  nospeed: async (b) => {
    const s = await b.until((s) => s.height >= 1080 && s.auto, 40000);
    if (!/HLS$/.test(s.hud)) throw new Error('badge does not say HLS: ' + s.hud);
    return `480 -> 1080 in ${s.took}s`;
  },
  // A quality the user clicks stays: under CPU trouble, on a slow network and on the next video.
  pick: async (b) => {
    const s = await start(b);
    const version = JSON.parse(read('extension/manifest.json')).version;
    if (!s.hud || !s.hud.startsWith('v' + version)) throw new Error('badge does not show the version: ' + s.hud);
    if (!/HLS$/.test(s.hud)) throw new Error('badge does not say HLS: ' + s.hud);
    if (s.hudTop < 40) throw new Error('badge is too high: ' + s.hudTop);
    await b.click('#q480');
    await b.until((s) => s.locked && s.height === 480, 15000);
    await b.js('__S.decodeDrop = 2; __S.ad.forced = -1; __S.applyTries = 0; 0');
    await sleep(5000);
    let now = await b.state();
    if (now.height !== 480 || !now.locked) throw new Error('overridden: ' + JSON.stringify(now));
    await b.js('nextVideo(); 0');
    await b.until((s) => s.t > 3 && s.t < 15 && s.locked && s.height === 480, 20000);
    await b.js('__S.decodeDrop = 0; 0');
    await b.click('#auto');
    await b.until((s) => s.auto && !s.locked && s.height >= 1080, 30000);
    return 'kept, also on the next video; Auto hands back';
  },
};
const pageOf = { 'slow-pinned': 'react', 'slow-vidstack': 'vidstack', pick: 'react', feed: 'mp4' };
const patchOf = { feed: (s) => s.replace("noHudHosts: [", "noHudHosts: ['localhost', ") };

const wanted = process.argv.slice(2), names = Object.keys(tests).filter((n) => !wanted.length || wanted.includes(n));
const unknown = wanted.filter((n) => !tests[n]);
if (unknown.length) { console.error('unknown test: ' + unknown.join(', ') + '\nknown: ' + Object.keys(tests).join(', ')); process.exit(2); }
if (!browser) { console.error('No Chrome, Edge or Brave found; set CHROME to its path.'); process.exit(2); }

let failed = 0;
const bad = staticChecks();
console.log(bad.length ? 'FAIL static\n    ' + bad.join('\n    ') : 'ok   static');
failed += bad.length ? 1 : 0;

const server = createServer((req, res) => {
  const f = path.join(import.meta.dirname, 'pages', path.basename(new URL(req.url, 'http://x').pathname));
  if (!fs.existsSync(f) || !fs.statSync(f).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(fs.readFileSync(f));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));

// longest first, so the slow ones do not run alone at the end
const queue = names.sort((a, b) => (pageOf[b] ? 1 : 0) - (pageOf[a] ? 1 : 0));
await Promise.all(Array.from({ length: PARALLEL }, async () => {
  while (queue.length) {
    const name = queue.shift(); let b;
    try {
      b = await open(pageOf[name] || name, { patch: patchOf[name] });
      const note = await tests[name](b);
      console.log(`ok   ${name.padEnd(14)} ${note}`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name.padEnd(14)} ${e.message}${b && b.errors.length ? '\n      page error: ' + b.errors[0].slice(0, 200) : ''}`);
    } finally { if (b) await b.close(); }
  }
}));
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
