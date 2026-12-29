// ==UserScript==
// @name         Universal Stream Booster
// @namespace    https://github.com/patnawa/universal-stream-booster
// @version      3.8.3
// @description  Autodetects the main video on any site, picks the best sustainable quality, rebuffers cleanly on stalls, shows a stats HUD
// @match        *://*/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==
(function () {
  'use strict';
  if (window.__universalStreamBooster) return; // never double-install in one frame
  window.__universalStreamBooster = 12;

  const VERSION = '3.8.3'; // keep equal to manifest.json (tests/run.mjs checks)

  // ---- Tunables -----------------------------------------------------------
  const CFG = {
    forceTopQuality: true,    // pick the highest quality level that is sustainable
    maxHeight: 0,             // hard cap on forced quality (e.g. 1080); 0 = no cap
    capToScreen: true,        // never force more pixels than the screen can show
    adaptQuality: true,       // step down on stalls / dropped frames, back up when healthy
    stallsToStepDown: 2,      // real stalls within stallWindowMs before stepping down
    stallWindowMs: 60000,
    starveMs: 6000,           // frozen on an empty buffer this long (e.g. after a seek) => step down hard
    drainBufferSec: 3,        // buffer this low AND filling slower than real time => step down
    stepUpWaitMs: 30000,      // trouble-free time before trying one level higher
    stepUpMaxWaitMs: 300000,  // a failed step-up doubles the wait, up to this
    droppedFrameRatio: 0.15,  // a 5s window with >15% dropped frames is "bad"
    droppedFrameWindows: 3,   // this many bad windows in a row => the PC cannot decode this level
    cpuRetryMs: 120000,       // then try the higher level again after this long (doubles on failure)
    cpuRetryMaxMs: 900000,
    startupHold: false,       // true = also pause at startup to fill the deep buffer
    targetBufferSec: 45,      // startup hold target (only with startupHold)
    resumeBufferSec: 15,      // rebuffer target after a stall
    fastResumeSec: 5,         // ...but resume this early when the buffer refills faster than it plays
    playerBufferSec: 60,      // ask the player to buffer this far ahead (hls.js, Shaka, Video.js); 0 = leave it
    playerBufferMB: 110,      // ...but no more than this: browsers cap video buffers near 150 MB (4K)
    noHoldHosts: ['fli.cx'],  // sites that refill after a stall themselves: never pause there
    maxStartupWaitMs: 12000,  // never hold playback longer than this
    minBufferFloorSec: 3,     // stall-release needs at least this much buffered
    stallReleaseMs: 2500,     // buffer stopped growing this long => player is full, resume
    regateCooldownMs: 8000,   // after a release, do not gate again for this long
    adaptive: true,           // shorten a hold according to the measured refill rate
    resumeAfterBuffer: true,  // auto-resume once the buffer target is reached
    showHud: true,            // floating stats badge (quality + buffer)
    // social feeds: small videos the badge would cover, and no quality control to
    // report on. Only a short "rebuffering…" note is shown there, during a hold.
    noHudHosts: ['x.com', 'twitter.com', 'facebook.com', 'instagram.com', 'threads.com', 'threads.net', 'tiktok.com', 'reddit.com'],
    hudAutoHide: true,        // badge fades in when the mouse moves, out when it rests
    hudHideMs: 2500,          // ...this long after the last movement
    hudPosition: 'top-left',  // corner OF THE VIDEO: top-left | top-right | bottom-left | bottom-right
                              // (the bottom corners sit on top of most players' controls)
    hudTopOffset: 84,         // distance below the top edge, clear of the site's title bar
    tickMs: 1000,             // HUD/gate tick, only runs while playing or holding
    maxPlayerBindTries: 20,   // stop looking for a player API after this many ticks
    // --- main-video autodetection ---
    minVideoWidth: 200,       // ignore thumbnails, hover previews, ad tiles
    minVideoHeight: 110,
    minDurationSec: 60,       // never pre-buffer-gate short clips / reels / ads
    switchFactor: 1.5,        // another video must score this much higher to take over
  };

  // ---- Design note ----------------------------------------------------------
  // This script is injected into every frame of every page, so it must cost
  // nothing where there is no video. It has NO MutationObserver and NO
  // always-on timer: videos are discovered through capture-phase media events
  // on the document (plus a play() hook for videos inside shadow DOM), and the
  // single 1 Hz ticker only runs while the adopted video is playing or held.
  //
  // Site support is generic: the stall hold and HUD work on any HTML5 <video>.
  // Choosing quality needs a player API, found by the adapters below
  // (JW Player, Video.js, Shaka, YouTube, Vidstack, hls.js, dash.js, Plyr). Without one the
  // booster still rebuffers on stalls and shows the real decoded resolution.
  //
  // Playback policy (modelled on how YouTube behaves):
  //  - start immediately; only hold when playback really stalls, then refill
  //    to resumeBufferSec in one pause instead of stuttering
  //  - quality = highest level the screen can show, minus steps taken for a
  //    slow network or a PC that keeps dropping frames (both retried later)

  // ---- State ---------------------------------------------------------------
  let hud = null;
  const hookedPlayers = new WeakSet();
  const S = {
    ad: null, bindTries: 0, applyTries: 0,
    video: null,
    userWantsPlay: false, held: false, hasGated: false,
    gateSince: 0, lastRelease: -1e9, lastBuf: 0, lastGrow: 0,
    ticker: null,
    fill: null, deepened: false,    // refill measurement of the current hold / player buffer raised
    lastHud: '',
    // adaptive quality
    netDrop: 0, decodeDrop: 0,      // steps below the top level, by cause
    rungs: [], pos: 0,              // usable levels [{h, bitrate}], low to high / current rung
    stalls: [], lastTrouble: -1e9, lastStep: -1e9, lastStepUp: -1e9, lastSeek: -1e9,
    upWait: 0, drainTicks: 0, endHist: [], fq: null, maxShown: 0, upBitrate: 0, bwDeferAt: 0,
    starveAt: 0, badWins: 0, lastVh: 0, vhChangedAt: -1e9, cpuWait: 0, lastCpuUp: -1e9,
    resumeAt: 0, noGate: false,     // resume watchdog / holds disabled for this video
    hudVisible: false, hudAt: 0, hudUntil: 0, hudTimer: null, hudOff: false, hudXf: '',
    hudW: 0, hudH: 0,
  };

  const onHost = (list) => list.some((h) => location.hostname === h || location.hostname.endsWith('.' + h));
  const quietHud = onHost(CFG.noHudHosts);

  // ---- Helpers --------------------------------------------------------------
  function bufferAhead(v) {
    if (!v) return 0;
    try {
      const b = v.buffered, t = v.currentTime;
      // use the range containing the playhead, not just the last range
      for (let i = b.length - 1; i >= 0; i--) {
        if (b.start(i) <= t + 0.5 && b.end(i) >= t) {
          // segmented streams leave tiny holes between ranges that players
          // step over; counting only the first range under-reports the buffer
          let end = b.end(i);
          for (let j = i + 1; j < b.length && b.start(j) - end <= 0.3; j++) end = b.end(j);
          return Math.max(0, end - t);
        }
      }
    } catch (e) {}
    return 0;
  }

  function parseHeight(label) {
    const s = String(label == null ? '' : label);
    const m = /(\d{3,4})\s*p/i.exec(s) || /x\s*(\d{3,4})\b/i.exec(s) || /^\s*(\d{3,4})\s*$/.exec(s);
    if (m) return +m[1];
    if (/\b8k\b/i.test(s)) return 4320;
    if (/\b4k\b|uhd/i.test(s)) return 2160;
    if (/\b2k\b|qhd/i.test(s)) return 1440;
    return 0;
  }

  // Live streams have nothing ahead to buffer. Some players (hls.js) give a
  // live stream a finite, growing duration, so the player is asked as well.
  function isLive(v) {
    if (!v) return false;
    if (v.duration === Infinity) return true;
    try { return !!(S.ad && S.ad.live && S.ad.live()); } catch (e) { return false; }
  }

  // ---- Main-video autodetection ------------------------------------------------
  // A page can hold many <video>s: hover previews, ad tiles, muted background
  // loops, the real player. Only the real one should be boosted.
  function eligible(v) {
    if (!v || !v.isConnected) return false;
    if (v.loop && v.muted) return false;           // background / preview loop
    try { if (v.srcObject && typeof MediaStream !== 'undefined' && v.srcObject instanceof MediaStream) return false; } catch (e) {} // webcam / call
    const r = v.getBoundingClientRect();
    return r.width >= CFG.minVideoWidth && r.height >= CFG.minVideoHeight;
  }

  function score(v) {
    const r = v.getBoundingClientRect();
    let s = r.width * r.height;
    if (!v.paused && !v.ended) s *= 3;                       // actually playing
    if (!v.muted && v.volume > 0) s *= 2;                    // with sound
    if (isFinite(v.duration) && v.duration >= CFG.minDurationSec) s *= 2; // long-form
    if (r.bottom > 0 && r.top < window.innerHeight) s *= 1.5; // on screen
    return s;
  }

  // Should `v` replace the currently adopted video?
  function shouldAdopt(v) {
    if (!eligible(v)) return false;
    const cur = S.video;
    if (!cur || !cur.isConnected) return true;
    if (S.held) return false;                      // never switch mid-hold
    if (!eligible(cur)) return true;
    return score(v) > score(cur) * CFG.switchFactor;
  }

  // ---- Hold target ------------------------------------------------------------
  // How much buffer playback needs before it can safely resume. The video is
  // paused during a hold, so buffer growth is the pure download rate in
  // video-seconds per second. Refilling clearly faster than real time: a small
  // cushion is enough. Slower: enough to cover the shortfall for a minute.
  function gateTarget(max) {
    const f = S.fill;
    // two growth steps, so one segment that was already in flight is not a "rate"
    if (!CFG.adaptive || !S.held || !f || f.steps < 2) return max;
    const dt = (performance.now() - f.t) / 1000;
    if (dt < 1) return max;
    const rate = (S.lastBuf - f.buf) / dt / 1.3;           // 30% safety margin
    return Math.min(max, CFG.fastResumeSec + Math.max(0, 1 - rate) * 60);
  }

  // Effective target for the current phase (shared by gate + HUD), capped to
  // what is left of the video so the end of a film never waits for the timeout.
  function currentTarget() {
    const deep = CFG.startupHold && !S.hasGated; // only a startup hold aims for the deep target
    let tgt = gateTarget(deep ? CFG.targetBufferSec : CFG.resumeBufferSec);
    const v = S.video;
    if (v && isFinite(v.duration)) tgt = Math.min(tgt, Math.max(0, v.duration - v.currentTime - 0.5));
    return tgt;
  }

  // ---- Player adapters ---------------------------------------------------------
  // Each factory returns null, or:
  //   { name, key,                  key = underlying player object
  //     levels() -> [{height, bitrate, label}],
  //     set(i, gentle),             force level i; gentle = keep what is already buffered
  //     bw()?,                      player's throughput estimate, bits/s
  //     live()?,                    true when the stream is live
  //     deepen(sec)?,               raise the player's forward buffer goal to sec
  //     abr?,                       true when set() is only a ceiling and the player
  //                                 keeps adapting to the network below it
  //     refresh()?,                 per-second hook while playing (swap out a low-res buffer)
  //     locked()?,                  true when the user picked a fixed quality
  //     stale()?,                   true when the player object no longer drives v
  //     label() -> string|'',       current quality for the HUD
  //     play()?,                    preferred resume path
  //     on(cb)? }                   call cb when the level list changes

  // Many sites bundle their player library, so no global points at the player
  // object. Frameworks do leave a trail from the <video> to the component that
  // holds it. ok(x) decides whether x is the wanted player for this video.
  // Not reachable: players kept only in a closure (e.g. Vue <script setup>).
  function findPlayer(v, ok) {
    let hit = null;
    const test = (x) => {
      if (hit || !x || typeof x !== 'object') return !!hit;
      try { if (ok(x)) hit = x.__v_raw || x; } catch (e) {}   // __v_raw: behind Vue's reactive proxy
      return !!hit;
    };
    // x itself, or a ref / small wrapper around it
    const near = (x) => {
      if (!x || typeof x !== 'object' || x.nodeType) return !!hit;
      if (test(x)) return true;
      for (const k of ['current', 'value', 'hls', '_hls', 'dash', 'shaka', 'player', 'api', 'instance']) {
        try { if (test(x[k])) return true; } catch (e) {}
      }
      return false;
    };
    const fields = (o) => {
      if (!o || typeof o !== 'object') return false;
      let keys = [];
      try { keys = Object.keys(o); } catch (e) {}
      for (let i = 0; i < keys.length && i < 200; i++) {
        try { if (near(o[keys[i]])) return true; } catch (e) {}
      }
      return false;
    };

    // custom elements: <hls-video>, <dash-video>, <shaka-video>, <mux-player>
    for (let r = v.getRootNode(), n = 0; r && r.host && n < 5; n++, r = r.host.getRootNode()) {
      for (const k of ['api', '_hls', 'hls', 'player']) {
        try { if (test(r.host[k])) return hit; } catch (e) {}
      }
    }
    if (fields(v)) return hit;                                // v.hls, v.player, ...

    // page globals (plain data only: never run a page's getters)
    const globals = Object.getOwnPropertyNames(window);
    for (let i = globals.length - 1, n = 0; i >= 0 && n < 400; i--, n++) { // newest first
      const d = Object.getOwnPropertyDescriptor(window, globals[i]);
      if (d && d.value && typeof d.value === 'object' && d.value !== window && near(d.value)) return hit;
    }

    // React: component refs and state, from the video's component upwards
    const rk = Object.keys(v).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
    let f = rk && v[rk];
    for (let depth = 0; f && depth < 40; depth++, f = f.return) {
      try {
        if (f.stateNode && !f.stateNode.nodeType && fields(f.stateNode)) return hit; // class component
        let m = f.memoizedState;                              // function component: list of hooks
        for (let n = 0; m && typeof m === 'object' && 'next' in m && n < 300; n++, m = m.next) {
          if (near(m.memoizedState)) return hit;
        }
      } catch (e) {}
    }

    // Vue: version 2 marks each component's element, version 3 only the app root
    for (let el = v; el; el = el.parentElement) {
      for (let c = el.__vue__, n = 0; c && n < 40; c = c.$parent, n++) if (fields(c)) return hit;
      if (el.__vue_app__ && el._vnode) {
        const todo = [el._vnode];
        for (let n = 0; todo.length && n < 3000; n++) {
          const node = todo.pop();
          if (!node || typeof node !== 'object') continue;
          const c = node.component;
          if (c) {
            if (fields(c.data) || fields(c.setupState) || fields(c.exposed) || fields(c.ctx)) return hit;
            todo.push(c.subTree);
          }
          if (Array.isArray(node.children)) todo.push(...node.children);
        }
        break;
      }
    }
    return null;
  }

  function jwAdapter(v) {
    const jw = window.jwplayer;
    if (typeof jw !== 'function') return null;
    let p = null;
    for (let i = 0; i < 8 && !p; i++) {
      let c;
      try { c = jw(i); } catch (e) { break; }
      if (!c || !c.getContainer) break;
      const box = c.getContainer();
      if (box && box.contains(v)) p = c;
    }
    if (!p || !p.getQualityLevels) return null;
    return {
      name: 'jw', key: p,
      levels: () => (p.getQualityLevels() || []).map((l) => ({
        height: l.height || parseHeight(l.label), bitrate: l.bitrate || 0, label: l.label,
      })),
      set: (i) => { if (p.getCurrentQuality() !== i) p.setCurrentQuality(i); },
      label: () => {
        const cur = p.getCurrentQuality(), lv = p.getQualityLevels() || [];
        return cur >= 0 && lv[cur] ? String(lv[cur].label || lv[cur].name || '') : '';
      },
      play: () => p.play(),
      live: () => { const d = p.getDuration(); return d === Infinity || d < 0; },
      on: (cb) => p.on('levels', cb),
    };
  }

  function videojsAdapter(v) {
    const el = v.closest && v.closest('.video-js');
    const p = (el && el.player) || v.player;
    if (!p || typeof p.tech !== 'function') return null;
    const vhsOf = () => {
      const tech = p.tech({ IWillNotUseThisInPlugins: true });
      return tech && (tech.vhs || tech.hls);
    };
    const list = () => {
      try {
        const ql = typeof p.qualityLevels === 'function' && p.qualityLevels();
        if (ql && ql.length) {
          const arr = [];
          for (let i = 0; i < ql.length; i++) arr.push(ql[i]);
          return { ql: arr };
        }
      } catch (e) {}
      try {
        const vhs = vhsOf();
        const reps = vhs && vhs.representations && vhs.representations();
        if (reps && reps.length) return { reps: reps };
      } catch (e) {}
      return {};
    };
    return {
      name: 'videojs', key: p,
      levels: () => {
        const l = list();
        if (l.ql) return l.ql.map((q) => ({ height: q.height || 0, bitrate: q.bitrate || 0 }));
        if (l.reps) return l.reps.map((r) => ({ height: r.height || 0, bitrate: r.bandwidth || 0 }));
        return [];
      },
      set: (i) => {
        const l = list();
        if (l.ql) l.ql.forEach((q, j) => { q.enabled = j === i; });
        else if (l.reps) l.reps.forEach((r, j) => { r.enabled(j === i); });
      },
      label: () => '',
      bw: () => { const vhs = vhsOf(); return (vhs && vhs.bandwidth) || 0; },
      deepen: (sec) => {
        const V = window.videojs && window.videojs.Vhs; // page-wide setting, read on every fetch
        if (V && V.GOAL_BUFFER_LENGTH < sec) V.GOAL_BUFFER_LENGTH = sec;
      },
      live: () => !!(p.liveTracker && p.liveTracker.isLive && p.liveTracker.isLive()),
      on: (cb) => {
        const ql = typeof p.qualityLevels === 'function' && p.qualityLevels();
        if (ql && ql.on) ql.on('addqualitylevel', cb);
      },
    };
  }

  // Shaka players pass every event through their own dispatchEvent.
  const shakaByMedia = new WeakMap();
  let shakaPatched = null;
  function shakaFor(v) {
    const P = window.shaka && window.shaka.Player;
    if (P && P.prototype && shakaPatched !== P && typeof P.prototype.dispatchEvent === 'function') {
      shakaPatched = P;
      const orig = P.prototype.dispatchEvent;
      P.prototype.dispatchEvent = function () {
        try { const m = this.getMediaElement(); if (m) shakaByMedia.set(m, this); } catch (e) {}
        return orig.apply(this, arguments);
      };
    }
    const ok = (x) => typeof x.getVariantTracks === 'function' && typeof x.getMediaElement === 'function' && x.getMediaElement() === v;
    const known = shakaByMedia.get(v);
    return known && ok(known) ? known : findPlayer(v, ok);
  }

  function shakaAdapter(v) {
    let p = null;
    try { p = v.ui && v.ui.getControls && v.ui.getControls().getPlayer(); } catch (e) {}
    if (!p) {
      const g = window.player;
      try { if (g && g.getVariantTracks && g.getMediaElement && g.getMediaElement() === v) p = g; } catch (e) {}
    }
    if (!p) p = shakaFor(v);
    if (!p || !p.getVariantTracks) return null;
    const tracks = () => {
      const all = p.getVariantTracks() || [];
      const act = all.find((t) => t.active);
      return act ? all.filter((t) => t.language === act.language) : all; // keep the audio language
    };
    return {
      name: 'shaka', key: p,
      levels: () => tracks().map((t) => ({ height: fullHeight(t), bitrate: t.bandwidth || 0 })),
      set: (i, gentle) => {
        const t = tracks()[i];
        if (!t || t.active) return;
        p.configure({ abr: { enabled: false } });
        p.selectVariantTrack(t, !gentle, 5); // not gentle: refetch all but the next 5s
      },
      label: () => {
        const t = (p.getVariantTracks() || []).find((x) => x.active);
        return t && t.height ? t.height + 'p' : '';
      },
      bw: () => (p.getStats && p.getStats().estimatedBandwidth) || 0,
      deepen: (sec) => {
        const c = p.getConfiguration && p.getConfiguration();
        if (c && c.streaming.bufferingGoal < sec) p.configure({ streaming: { bufferingGoal: sec } });
      },
      live: () => !!(p.isLive && p.isLive()),
      stale: () => p.getMediaElement() !== v,
      on: (cb) => { p.addEventListener('trackschanged', cb); },
    };
  }

  const YT_H = { highres: 4320, hd2880: 2880, hd2160: 2160, hd1440: 1440, hd1080: 1080, hd720: 720, large: 480, medium: 360, small: 240, tiny: 144 };
  function youtubeAdapter(v) {
    const mp = v.closest && v.closest('.html5-video-player');
    if (!mp || typeof mp.getAvailableQualityLevels !== 'function' || typeof mp.setPlaybackQualityRange !== 'function') return null;
    const names = () => mp.getAvailableQualityLevels() || [];
    return {
      name: 'youtube', key: mp,
      levels: () => names().map((n) => ({ height: YT_H[n] || 0, bitrate: 0 })),
      set: (i) => { const n = names()[i]; if (n) mp.setPlaybackQualityRange(n, n); },
      label: () => {
        const q = mp.getPlaybackQuality && mp.getPlaybackQuality();
        return YT_H[q] ? YT_H[q] + 'p' : '';
      },
    };
  }

  // hls.js keeps no registry of instances, and players wrap it privately. If
  // the page exposes the Hls class, learn instances from their own event
  // traffic (emit/trigger run on every fragment); otherwise try the places
  // players commonly leave one.
  const hlsByMedia = new WeakMap();
  let hlsPatched = null;
  function patchHls() {
    const H = window.Hls;
    if (!H || !H.prototype || hlsPatched === H) return;
    hlsPatched = H;
    ['emit', 'trigger'].forEach((fn) => {
      const orig = H.prototype[fn];
      if (typeof orig !== 'function') return;
      H.prototype[fn] = function () {
        try { const m = this.media; if (m && hlsByMedia.get(m) !== this) hlsByMedia.set(m, this); } catch (e) {}
        return orig.apply(this, arguments);
      };
    });
  }

  function hlsFor(v) {
    patchHls();
    const ok = (h) => h && h.media === v && Array.isArray(h.levels);
    const known = hlsByMedia.get(v);
    if (ok(known)) return known;
    const cands = [];
    const add = (f) => { try { const h = f(); if (h) cands.push(h); } catch (e) {} };
    add(() => v.hls);
    add(() => window.hls);
    add(() => window.player && window.player.hls);
    add(() => v.plyr && v.plyr.hls);
    add(() => window.dp && window.dp.plugins && window.dp.plugins.hls);
    add(() => window.art && window.art.hls);
    add(() => (window.Artplayer.instances.find((a) => a.video === v) || {}).hls);
    return cands.find(ok) || findPlayer(v, ok);
  }

  // Widescreen films are encoded without their black bars: 1920x800 is "1080p"
  // and 3840x1600 is 4K. Compare levels by the 16:9 frame they belong to.
  function fullHeight(l) {
    return Math.max(l.height || 0, Math.round((l.width || 0) * 9 / 16));
  }

  // Seconds of video at this bitrate that fit the byte budget, at most sec.
  function fitBuffer(sec, bitrate) {
    return bitrate > 0 ? Math.min(sec, CFG.playerBufferMB * 8e6 / bitrate) : sec;
  }

  // --- hls.js, shared by plain hls.js sites and Vidstack ---
  // Its automatic quality reacts to the network faster than we can, so it is
  // left running (or switched on) and the booster only sets the ceiling, for the
  // screen and for a PC that drops frames.
  //
  // Many sites pin a level when the video loads, which turns automatic quality
  // off. That pin is undone once the speed is known. A level the user picks in
  // the player's menu is different: it stays, also on that site's next video.
  // The two are told apart by whether a click or key press came just before.
  const ourCaps = new WeakMap();   // hls instance -> { ours, site }: ceilings set by us and by the site
  const pinStates = new WeakMap(); // hls instance -> { pick, loading, ceded, fed, raw }
  const PICK_KEY = '__usb_quality_pick';
  let lastGesture = -1e9, gesturesWatched = false;

  function savedPick() {
    try { return +localStorage.getItem(PICK_KEY) || 0; } catch (e) { return 0; }
  }
  function savePick(height) {
    try {
      if (height) localStorage.setItem(PICK_KEY, height);
      else localStorage.removeItem(PICK_KEY);
    } catch (e) {}
  }

  function watchPins(h) {
    if (pinStates.has(h)) return pinStates.get(h);
    const st = { pick: false, loading: false, ceded: 0, fed: 0, raw: {} };
    pinStates.set(h, st);
    if (!gesturesWatched) {
      gesturesWatched = true;
      ['pointerdown', 'pointerup', 'click', 'keydown'].forEach((t) => {
        document.addEventListener(t, (e) => { if (e.isTrusted) lastGesture = performance.now(); }, { capture: true, passive: true });
      });
    }
    const heightOf = (i) => (h.levels[i] && h.levels[i].height) || 0;
    if (h.autoLevelEnabled === false && savedPick() && heightOf(h.loadLevel) === savedPick()) st.pick = true;

    ['currentLevel', 'nextLevel', 'loadLevel'].forEach((name) => {
      let d = null;
      for (let o = h; o && !d; o = Object.getPrototypeOf(o)) d = Object.getOwnPropertyDescriptor(o, name);
      if (!d || !d.set || !d.get) { st.raw[name] = (i) => { h[name] = i; }; return; }
      const raw = st.raw[name] = (i) => d.set.call(h, i);
      Object.defineProperty(h, name, {
        configurable: true, enumerable: false,
        get: () => d.get.call(h),
        set: (i) => {                                          // only the site comes through here
          const byUser = !st.loading && performance.now() - lastGesture < 1500;
          if (!(i >= 0)) {                                     // "Auto"
            st.pick = false;
            if (byUser) savePick(0);
            if (S.ad && S.ad.key === h) S.ad.forced = -1;      // set our ceiling again
          } else if (byUser) {
            st.pick = true; savePick(heightOf(i));
          } else if (savedPick() && heightOf(i) === savedPick()) {
            st.pick = true;                                    // the site restored the user's choice
          } else if (!st.pick && h.autoLevelEnabled !== false && st.ceded < 3) {
            st.ceded++;                                        // pinned by the site: stay automatic
            return;                                            // (but do not fight it for ever)
          }
          raw(i);
        },
      });
    });
    h.on('hlsManifestLoading', () => { st.loading = true; });
    h.on('hlsManifestParsed', () => { setTimeout(() => { st.loading = false; }, 500); });
    return st;
  }

  // Download speed from the segments themselves, bits/s; 0 = nothing to go by.
  function segmentSpeed(h) {
    const done = [];
    h.levels.forEach((l) => ((l.details && l.details.fragments) || []).forEach((f) => {
      const s = f && f.stats, t = s && s.loading;
      if (t && s.loaded > 50000 && t.end > t.start) done.push({ bytes: s.loaded, ms: t.end - t.start, wait: Math.max(0, t.first - t.start) || 0, end: t.end });
    }));
    done.sort((a, b) => b.end - a.end);
    const last = done.slice(0, 5);
    // One late answer from the server is not a slow line: count no more than the
    // usual wait. With a full buffer nothing would come along to correct it.
    const usual = last.map((x) => x.wait).sort((a, b) => a - b)[last.length >> 1] || 0;
    const ms = last.reduce((n, x) => n + x.ms - Math.max(0, x.wait - usual), 0);
    return ms ? Math.min(1e9, last.reduce((n, x) => n + x.bytes, 0) * 8000 / ms) : 0;
  }

  // st: the pin state on plain hls.js sites; null on Vidstack, whose own menu
  // keeps track of what the user picked.
  function hlsControl(name, h, v, st) {
    const isAuto = () => h.autoLevelEnabled !== false;
    const locked = () => (st ? st.pick : !isAuto());
    const put = (prop, i) => { if (st) st.raw[prop](i); else h[prop] = i; };
    const reapply = () => { if (S.ad && S.ad.key === h) { S.ad.forced = -1; S.applyTries = 0; } };
    // On sites with their own loader hls.js may never get a usable measurement.
    // Its estimate then stays at the default, and it will not switch to a level
    // above that however fast the line is. Work the speed out and pass it on.
    const hlsMeasures = () => h.bandwidthEstimate > 0 && h.bandwidthEstimate !== h.config.abrEwmaDefaultEstimate;
    const feedSpeed = (now) => {
      if (!st || hlsMeasures() || now - st.fed < 5000) return;
      const speed = segmentSpeed(h) * 0.8;
      if (!speed || (st.fed && Math.abs(speed / h.bandwidthEstimate - 1) < 0.3)) return;
      try { h.bandwidthEstimate = speed; st.fed = now; } catch (e) {} // no setter before hls.js 1.5
    };
    const measured = () => hlsMeasures() || !!(st && st.fed);
    let upTicks = 0, lastSwap = -1e9;
    let goal = 0, base = 0, ours = 0;                          // forward buffer, seconds
    // The byte budget buys more seconds at a lower bitrate: follow the level in use.
    const fitGoal = () => {
      if (!goal || !h.config) return;
      const cur = h.config.maxBufferLength;
      if (cur !== ours) base = cur;                            // set by the site
      const used = isAuto() ? [h.currentLevel, h.nextAutoLevel] : [h.loadLevel];
      const rate = Math.max(0, ...used.map((i) => (h.levels[i] && h.levels[i].bitrate) || 0));
      ours = Math.max(base, Math.round(fitBuffer(goal, rate)));
      if (cur !== ours) h.config.maxBufferLength = ours;
    };
    return {
      name: name, key: h, locked: locked,
      get abr() { return isAuto(); },
      levels: () => h.levels.map((l) => ({ height: fullHeight(l), bitrate: l.bitrate || 0 })),
      set: (i, gentle) => {
        if (st && st.pick) return;
        if (st && !isAuto()) {                                 // pinned by the site, speed not known yet
          if (!(S.netDrop + S.decodeDrop) || h.loadLevel <= i) return; // only step in to go lower
          put(gentle ? 'loadLevel' : 'nextLevel', i);          // gentle keeps what is buffered
          return;
        }
        const cur = h.autoLevelCapping;
        const caps = ourCaps.get(h) || { ours: null, site: -1 };
        if (cur !== caps.ours) caps.site = cur;                // the site's own limit (data saver, player size)
        let cap = i >= h.levels.length - 1 ? -1 : i;
        if (caps.site >= 0) cap = cap >= 0 ? Math.min(cap, caps.site) : caps.site; // only ever go below it
        caps.ours = cap; ourCaps.set(h, caps);
        if (cur === cap) return;
        h.autoLevelCapping = cap;
        // too heavy a level is already buffered: replace it now, not a minute from now
        if (cap >= 0 && h.currentLevel > cap && !locked()) put('nextLevel', -1);
      },
      bw: () => h.bandwidthEstimate || 0,
      // maxMaxBufferLength is left alone: hls.js lowers it when memory runs out
      deepen: (sec) => {
        if (navigator.deviceMemory <= 2) return;               // low-memory device: keep the site's setting
        goal = sec;
        fitGoal();
      },
      live: () => {
        const l = h.levels[h.currentLevel >= 0 ? h.currentLevel : h.loadLevel];
        return !!(l && l.details && l.details.live);
      },
      stale: () => h.media !== v,
      refresh: () => {
        fitGoal();
        if (locked()) return;
        const now = performance.now();
        feedSpeed(now);
        if (st && measured() && !isAuto()) {                   // speed known: hand over to automatic
          put('loadLevel', -1);
          S.netDrop = 0;
          reapply();
          return;
        }
        // Automatic quality only improves what is downloaded next, so after a slow
        // spell a deep buffer keeps showing the old low-res picture. Once a better
        // level is affordable twice over, replace the buffer.
        const cur = h.levels[h.currentLevel], next = h.levels[h.nextAutoLevel];
        const better = isAuto() && cur && next && next.height > cur.height &&
          bufferAhead(v) >= 10 && h.bandwidthEstimate > next.bitrate * 2;
        if (!better) { upTicks = 0; return; }
        if (++upTicks < 5 || now - lastSwap < 30000) return;   // 5s: it may be about to show anyway
        upTicks = 0; lastSwap = now;
        put('nextLevel', -1);                                  // stays automatic, refetches ahead
      },
      label: () => '', // the decoded size: films are often cropped, but it is what is on screen
      on: (cb) => { h.on('hlsManifestParsed', cb); h.on('hlsLevelsUpdated', cb); },
    };
  }

  // Vidstack keeps its hls.js private, but its player element answers a
  // 'find-media-player' event with the player object.
  function vidstackAdapter(v) {
    const el = v.closest && v.closest('[data-media-player], media-player');
    if (!el) return null;
    let p = null;
    el.dispatchEvent(new CustomEvent('find-media-player', { detail: (x) => { p = x; } }));
    const h = p && p.provider && p.provider.instance;
    if (!h || h.media !== v || !Array.isArray(h.levels) || typeof h.on !== 'function') return null;
    return hlsControl('vidstack', h, v, null);
  }

  function hlsAdapter(v) {
    const h = hlsFor(v);
    if (!h || !h.levels.length) return null;                   // manifest not in yet: look again next tick
    return hlsControl('hls.js', h, v, watchPins(h));
  }

  // dash.js: its automatic quality stays on under a bitrate ceiling. Versions 4
  // and 5 name the level functions differently.
  const ourDashCaps = new WeakMap(); // player -> the ceiling we set, kbit/s
  const dashLevels = new WeakMap();  // player -> its full level list
  function dashAdapter(v) {
    const ok = (x) => typeof x.getVideoElement === 'function' && typeof x.updateSettings === 'function' && x.getVideoElement() === v;
    let p = null;
    (window.__usbDash || []).forEach((x) => {                 // noted by early.js
      try { if (ok(x)) p = x; } catch (e) {}
    });
    if (!p) try {
      const el = v.closest('[data-media-player], media-player'); // Vidstack
      if (el) el.dispatchEvent(new CustomEvent('find-media-player', { detail: (x) => {
        const d = x && x.provider && x.provider.instance;
        if (d && ok(d)) p = d;
      } }));
    } catch (e) {}
    if (!p) try { const d = window.dp.plugins.dash; if (ok(d)) p = d; } catch (e) {}
    if (!p) p = findPlayer(v, ok);
    if (!p) return null;
    const v5 = typeof p.getRepresentationsByType === 'function';
    // version 5 leaves levels above the ceiling out of its list: remember them
    const list = () => {
      const l = (v5 ? p.getRepresentationsByType('video') : p.getBitrateInfoListFor('video')) || [];
      const all = dashLevels.get(p);
      if (all && ourDashCaps.get(p) >= 0 && l.length < all.length) return all;
      dashLevels.set(p, l);
      return l;
    };
    const rate = (l) => (v5 ? l.bandwidth : l.bitrate) || 0;
    const conf = () => p.getSettings().streaming;
    const locked = () => conf().abr.autoSwitchBitrate.video === false;
    return {
      name: 'dash.js', key: p, abr: true, locked: locked,
      levels: () => list().map((l) => ({ height: fullHeight(l), bitrate: rate(l) })),
      set: (i) => {
        const ls = list(), top = Math.max(...ls.map(rate));
        const cap = rate(ls[i]) >= top ? -1 : Math.ceil(rate(ls[i]) / 1000);
        const cur = conf().abr.maxBitrate.video;
        if (cur >= 0 && cur !== ourDashCaps.get(p)) return;   // the site's own limit
        ourDashCaps.set(p, cap);
        if (cur === cap) return;
        p.updateSettings({ streaming: { abr: { maxBitrate: { video: cap } } } });
        if (cap < 0 || locked()) return;
        // too heavy a level is already playing: replace the buffer now
        const now = v5 ? p.getCurrentRepresentationForType('video') : ls[p.getQualityFor('video')];
        if (!now || rate(now) <= rate(ls[i])) return;
        if (v5) p.setRepresentationForTypeById('video', ls[i].id, true);
        else p.setQualityFor('video', i, true);
      },
      deepen: (sec) => {
        const ls = list(), cap = conf().abr.maxBitrate.video, b = conf().buffer;
        const rates = ls.map(rate).filter((r) => !(cap >= 0) || r <= cap * 1000);
        const s = Math.round(fitBuffer(sec, Math.max(0, ...rates)));
        const want = {};
        const raise = (k, to) => { if (typeof b[k] === 'number' && b[k] < to) want[k] = to; };
        raise('bufferTimeAtTopQuality', s);
        raise('bufferTimeAtTopQualityLongForm', s);
        raise(v5 ? 'bufferTimeDefault' : 'stableBufferTime', Math.min(s, 30)); // below the top level
        p.updateSettings({ streaming: { buffer: want } });
      },
      live: () => !!p.isDynamic(),
      stale: () => { try { return p.getVideoElement() !== v; } catch (e) { return true; } },
      label: () => '',
      on: (cb) => { p.on('streamInitialized', () => { dashLevels.delete(p); cb(); }); },
    };
  }

  function plyrAdapter(v) {
    const p = v.plyr;
    const opts = p && p.options && p.options.quality;
    if (!p || !Array.isArray(opts) || opts.length < 2) return null;
    return {
      name: 'plyr', key: p,
      levels: () => opts.map((q) => ({ height: +q || 0, bitrate: 0 })),
      set: (i) => { if (p.quality !== opts[i]) p.quality = opts[i]; },
      label: () => (p.quality ? p.quality + 'p' : ''),
    };
  }

  const ADAPTERS = [jwAdapter, videojsAdapter, shakaAdapter, youtubeAdapter, vidstackAdapter, hlsAdapter, dashAdapter, plyrAdapter];

  function bindAdapter() {
    const v = S.video;
    if (!v) return false;
    for (let i = 0; i < ADAPTERS.length; i++) {
      let ad = null;
      try { ad = ADAPTERS[i](v); } catch (e) {}
      if (!ad) continue;
      ad.forced = -1; ad.count = 0; ad.lastIdx = -1; ad.repeat = 0; ad.setAt = -1e9;
      S.ad = ad; S.applyTries = 0; S.deepened = false;
      if (ad.on && !hookedPlayers.has(ad.key)) {
        hookedPlayers.add(ad.key);
        const key = ad.key;
        try { ad.on(() => { if (S.ad && S.ad.key === key) { S.ad.forced = -1; applyQuality(); } }); } catch (e) {}
      }
      applyQuality(); // levels may already have resolved before we bound
      return true;
    }
    return false;
  }

  // Physical pixel height a 16:9 picture can occupy on this screen. Browsers
  // with fingerprint protection (Brave) may under-report the screen, so the
  // largest size the video has actually been shown at also counts.
  function screenCap() {
    let h = 0;
    try {
      const dpr = window.devicePixelRatio || 1;
      h = Math.min(screen.height, screen.width * 9 / 16) * dpr;
    } catch (e) {}
    return Math.max(h > 0 ? h : 0, S.maxShown);
  }

  function noteShownSize() {
    const v = S.video;
    if (!v) return;
    try {
      const px = v.getBoundingClientRect().height * (window.devicePixelRatio || 1);
      if (px > S.maxShown * 1.05) {            // grew (fullscreen, theatre mode): may unlock a level
        S.maxShown = px;
        if (S.ad) { S.ad.forced = -1; applyQuality(); }
      }
    } catch (e) {}
  }

  // Level to force: the highest height the screen can use, lowered by the
  // steps taken for network / decode trouble. -1 when nothing is known.
  function pickLevel(levels) {
    let hs = [];
    for (let i = 0; i < levels.length; i++) {
      const h = levels[i].height || 0;
      if (!h) continue;                                  // "Auto" and unlabelled entries
      if (CFG.maxHeight && h > CFG.maxHeight) continue;
      if (hs.indexOf(h) < 0) hs.push(h);
    }
    if (!hs.length) return -1;
    hs.sort((x, y) => x - y);
    if (CFG.capToScreen) {
      const cap = screenCap() * 0.95;                    // 1072-line encodes still count as 1080
      const k = hs.findIndex((h) => h >= cap);           // lowest level that fills the screen
      if (cap > 0 && k >= 0) hs = hs.slice(0, k + 1);
    }
    const drop = CFG.adaptQuality ? S.netDrop + S.decodeDrop : 0;
    const pos = Math.max(0, hs.length - 1 - drop);
    const rungs = hs.map((h) => ({ h: h, idx: -1, bitrate: -1 }));
    for (let i = 0; i < levels.length; i++) {            // best encode of each height
      const g = rungs[hs.indexOf(levels[i].height)], b = levels[i].bitrate || 0;
      if (g && b > g.bitrate) { g.idx = i; g.bitrate = b; }
    }
    S.rungs = rungs; S.pos = pos;
    S.upBitrate = rungs[pos + 1] ? rungs[pos + 1].bitrate : 0;
    return rungs[pos].idx;
  }

  function applyQuality(gentle) {
    const ad = S.ad;
    if (!ad || !CFG.forceTopQuality) return;
    try {
      const lv = ad.levels();
      if (!lv || lv.length < 2) return;
      const idx = pickLevel(lv);
      if (idx < 0) return;
      if (ad.forced === idx && ad.count === lv.length) return; // already applied to this list
      // Never fight the player: give up after 5 re-applies of the same level.
      // The count is forgotten after a quiet minute (and on a new source), so a
      // long session of many videos in one player keeps being served.
      const now = performance.now();
      if (idx === ad.lastIdx && now - ad.setAt < 60000) { if (++ad.repeat >= 5) return; }
      else { ad.lastIdx = idx; ad.repeat = 0; }
      ad.setAt = now;
      ad.forced = idx; ad.count = lv.length;                   // mark first: set() may reload the source
      ad.set(idx, !!gentle);
    } catch (e) {}
  }

  // ---- Adaptive quality -----------------------------------------------------------------
  function playerBw() {
    try { return (S.ad && S.ad.bw && S.ad.bw()) || 0; } catch (e) { return 0; }
  }

  // urgent: playback is frozen, so drop further and abandon the segment in flight
  function stepDown(kind, urgent) {
    if (!S.ad || !CFG.adaptQuality || S.pos <= 0) return false;
    if (kind === 'net' && S.ad.abr) return false;            // the player handles the network itself
    if (S.ad.locked && S.ad.locked()) return false;          // the user's own choice
    const now = performance.now();
    if (kind === 'net') {
      // Where throughput is known, go straight to a level it can carry instead
      // of stalling again on every rung in between.
      const bw = playerBw();
      let n = 1;
      while (bw && n < S.pos && S.rungs[S.pos - n].bitrate > bw * 0.8) n++;
      // the estimate is stale while the first slow segment is still in flight
      if (urgent) n = Math.max(n, Math.ceil(S.pos / 2));
      S.netDrop += n;
      // a step-up that did not survive: wait longer before the next attempt
      if (now - S.lastStepUp < 30000) S.upWait = Math.min(S.upWait * 2, CFG.stepUpMaxWaitMs);
    } else {
      S.decodeDrop++;
      if (now - S.lastCpuUp < 60000) S.cpuWait = Math.min(S.cpuWait * 2, CFG.cpuRetryMaxMs);
    }
    S.badWins = 0;
    S.lastStep = now; S.stalls = []; S.drainTicks = 0; S.fq = null; S.bwDeferAt = 0;
    // a level the PC cannot decode must not play on from a deep buffer
    applyQuality(!urgent && kind === 'net');
    return true;
  }

  // A real mid-playback stall (not a seek, not our own level switch).
  function noteStall() {
    const now = performance.now();
    S.lastTrouble = now;
    S.stalls = S.stalls.filter((t) => now - t < CFG.stallWindowMs);
    S.stalls.push(now);
    // one stall is proof enough when the player itself measures too little throughput
    const bw = playerBw(), cur = S.rungs[S.pos];
    const tooSlow = bw && cur && bw < cur.bitrate;
    if (tooSlow || S.stalls.length >= CFG.stallsToStepDown || now - S.lastStepUp < 30000) stepDown('net');
  }

  function adaptTick(v) {
    if (!S.ad || !CFG.adaptQuality || v.paused || S.held) return;
    if (S.ad.refresh && !v.seeking) try { S.ad.refresh(); } catch (e) {}
    const now = performance.now();
    const buf = bufferAhead(v);

    // Frozen: a seek or a dead-slow segment left nothing to play. Stall counting
    // cannot see this (one 'waiting' event, then silence), so watch the clock.
    const nearEnd = isFinite(v.duration) && v.currentTime >= v.duration - 1;
    if (v.readyState < 3 && buf < 0.5 && v.currentSrc && !nearEnd && !isLive(v)) {
      if (!S.starveAt) S.starveAt = now;
      else if (now - S.starveAt > CFG.starveMs) { S.starveAt = now; S.lastTrouble = now; stepDown('net', true); }
    } else {
      S.starveAt = 0;
    }

    const settled = !v.seeking && v.currentTime > 5 &&
      now - S.lastStep > 10000 && now - S.lastSeek > 10000;

    // Draining: buffer nearly empty and filling slower than real time. Measured
    // from the buffered end itself, so it also sees a download that went silent.
    // Timed against the real clock: a throttled or janky tick is not 1s long.
    S.endHist.push({ t: now, e: buf + v.currentTime });
    if (S.endHist.length > 4) S.endHist.shift();
    const span = S.endHist.length === 4 ? (now - S.endHist[0].t) / 1000 : 0;
    const fill = span > 0 ? (S.endHist[3].e - S.endHist[0].e) / span : 1;
    // (the tail of a fully buffered video also looks like this: nothing left to load)
    const atEnd = isFinite(v.duration) && buf + v.currentTime >= v.duration - 1;
    // (and live streams always sit on a short buffer that fills in bursts)
    if (settled && !atEnd && !isLive(v) && buf < CFG.drainBufferSec && fill < 0.9) {
      if (++S.drainTicks >= 3) { S.lastTrouble = now; stepDown('net'); }
    } else {
      S.drainTicks = 0;
    }

    // Recovery: back up after a trouble-free wait.
    if (S.netDrop > 0 && settled && buf >= 5 &&
        now - S.lastStep > S.upWait && now - S.lastTrouble > S.upWait) {
      // where the player reports throughput, do not probe a level it cannot carry
      const bw = playerBw();
      const tooSlow = bw && S.upBitrate && bw < S.upBitrate * 1.2;
      if (tooSlow && !S.bwDeferAt) S.bwDeferAt = now;
      // A player idling on a full buffer stops measuring, so its estimate goes
      // stale. With a deep cushion a gentle probe is safe: try anyway after 60s.
      const stale = tooSlow && buf >= 30 && now - S.bwDeferAt > 60000;
      if (tooSlow && !stale) {
        S.lastTrouble = now - S.upWait + 10000; // look again in 10s
      } else {
        S.netDrop--; S.bwDeferAt = 0;
        // plenty of measured headroom: skip the rungs in between
        for (let k = S.pos + 2; bw && !tooSlow && S.netDrop > 0 && S.rungs[k] &&
             S.rungs[k].bitrate > 0 && S.rungs[k].bitrate * 2 < bw; k++) S.netDrop--;
        S.lastStep = now; S.lastStepUp = now; S.fq = null;
        // Measured headroom: replace the low-res buffer so the better picture
        // shows now, not minutes later. Blind or stale probe: keep the cushion.
        applyQuality(!(bw && S.upBitrate && !tooSlow));
        return;
      }
    }

    // Decode: the PC cannot keep up with this resolution. Dropped frames are a
    // noisy signal -- every resolution switch, seek, off-screen scroll or >1x
    // speed produces a burst -- so only sustained dropping on a visible,
    // normal-speed, settled picture counts.
    const vh = v.videoHeight;
    if (vh !== S.lastVh) { S.lastVh = vh; S.vhChangedAt = now; }
    let watchable = !document.hidden && settled && v.getVideoPlaybackQuality &&
      v.playbackRate <= 1.01 && now - S.vhChangedAt > 10000;
    if (watchable) {
      const r = v.getBoundingClientRect();
      watchable = r.height > 0 && r.bottom > r.height * 0.5 && r.top < window.innerHeight - r.height * 0.5;
    }
    if (!watchable) { S.fq = null; S.badWins = 0; return; }
    const q = v.getVideoPlaybackQuality();
    if (!S.fq) {
      S.fq = { d: q.droppedVideoFrames, t: q.totalVideoFrames, at: now };
    } else if (now - S.fq.at >= 5000) {
      const dd = q.droppedVideoFrames - S.fq.d, dt = q.totalVideoFrames - S.fq.t;
      S.fq = { d: q.droppedVideoFrames, t: q.totalVideoFrames, at: now };
      S.badWins = (dt >= 60 && dd / dt > CFG.droppedFrameRatio) ? S.badWins + 1 : 0;
      if (S.badWins >= CFG.droppedFrameWindows) { stepDown('decode'); return; }
    }
    // Not permanent: after a clean stretch, try the higher level again.
    if (S.decodeDrop > 0 && S.badWins === 0 && now - S.lastStep > S.cpuWait) {
      S.decodeDrop--;
      S.lastStep = now; S.lastCpuUp = now; S.fq = null;
      applyQuality(true);
    }
  }

  // ---- Ticker (runs only while playing or holding) ---------------------------------
  function needTicker() {
    const v = S.video;
    return !!v && !v.ended && (!v.paused || S.held || S.resumeAt > 0);
  }

  function startTicker() {
    if (S.ticker === null && needTicker()) S.ticker = setInterval(tick, CFG.tickMs);
  }

  function stopTicker() {
    if (S.ticker !== null) { clearInterval(S.ticker); S.ticker = null; }
  }

  function tick() {
    const v = S.video;
    if (!v || !v.isConnected) { unbindVideo(); return; }
    if (S.ad && S.ad.stale && S.ad.stale()) { // the player was rebuilt for a new source
      S.ad = null; S.bindTries = 0; S.deepened = false;
    }
    if (!S.ad) {
      if (S.bindTries < CFG.maxPlayerBindTries) { S.bindTries++; bindAdapter(); }
    } else if (S.ad.forced < 0 && S.applyTries < 30) {
      S.applyTries++; applyQuality(); // adapters without a levels event
    }
    if (S.ad && !S.deepened && v.readyState >= 1) deepenBuffer(v);
    if (S.resumeAt) checkResume(v);
    if (S.held) gateCheck();
    else adaptTick(v);
    if (!document.hidden) updateHud(v);
    if (!needTicker()) stopTicker();
  }

  // Player defaults are short (Shaka 10s, hls.js and Video.js 30s). A longer
  // forward buffer rides out network dips that would otherwise be stalls.
  function deepenBuffer(v) {
    S.deepened = true; // once per source
    if (!CFG.playerBufferSec || !S.ad.deepen || isLive(v)) return;
    try { S.ad.deepen(CFG.playerBufferSec); } catch (e) {}
  }

  // ---- Video binding ------------------------------------------------------------------
  function bindVideo(v) {
    stopTicker();
    S.video = v;
    S.ad = null; S.bindTries = 0; S.applyTries = 0;
    S.fill = null; S.deepened = false;
    S.held = false; S.hasGated = false;
    S.netDrop = 0; S.decodeDrop = 0; S.rungs = []; S.pos = 0;
    S.stalls = []; S.drainTicks = 0; S.endHist = []; S.fq = null;
    S.upWait = CFG.stepUpWaitMs; S.maxShown = 0; S.bwDeferAt = 0;
    S.starveAt = 0; S.badWins = 0; S.lastVh = 0; S.cpuWait = CFG.cpuRetryMs;
    S.resumeAt = 0;
    S.noGate = onHost(CFG.noHoldHosts);
    S.userWantsPlay = !v.paused && !v.ended;
    // found mid-playback (extension loaded late, or took over from another
    // video): don't yank it. A video adopted on its own first 'play' still gates.
    if (S.userWantsPlay && v.currentTime > 1) S.lastRelease = performance.now();
    noteShownSize();
    bindAdapter();
    watchPointer(true);
    pokeHud(); // show the badge once when a video is picked up
    startTicker();
  }

  function unbindVideo() {
    stopTicker();
    S.video = null; S.ad = null;
    S.held = false; S.hasGated = false; S.userWantsPlay = false; S.resumeAt = 0;
    watchPointer(false);
    if (S.hudTimer !== null) { clearTimeout(S.hudTimer); S.hudTimer = null; }
    S.hudVisible = false;
    if (hud) { hud.remove(); hud = null; S.lastHud = ''; S.hudXf = ''; }
  }

  // ---- Event wiring (capture on document; media events do not bubble) ------------------
  // userWantsPlay tracks intent: true when the user (or the site) asks to
  // play, false only when the user explicitly pauses. The gate pauses on
  // shallow buffer without clearing that intent.
  // (volumechange: feeds autoplay muted loops, which only count once unmuted)
  const ADOPT_ON = { loadstart: 1, loadedmetadata: 1, play: 1, playing: 1, volumechange: 1 };

  function onMedia(e) {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (v !== S.video) {
      // layout is only read on the few event types that can change the answer
      if (!ADOPT_ON[e.type] || !shouldAdopt(v)) return;
      bindVideo(v);
    }
    switch (e.type) {
      case 'play':
        S.userWantsPlay = true;
        if (S.held) release(false); // user/site pressed play during a hold: let it through
        else if (CFG.startupHold) maybeGate();
        startTicker();
        pokeHud(); // show the badge briefly whenever playback starts
        break;
      case 'pause':
        if (!S.held) {
          S.userWantsPlay = false; S.hasGated = false; S.resumeAt = 0;
          stopTicker();
          if (!document.hidden) updateHud(v);
        }
        break;
      case 'ended':
        S.userWantsPlay = false; S.held = false; S.hasGated = false; S.resumeAt = 0;
        stopTicker();
        break;
      case 'playing':
        if (CFG.startupHold) maybeGate();
        break;
      case 'waiting': {
        const now = performance.now();
        // a real stall: mid-playback, not a seek, not our own level switch, and
        // actually out of data (with seconds buffered it is a decoder hiccup)
        const real = !v.seeking && v.currentTime > 1 && S.userWantsPlay &&
          now - S.lastSeek > 3000 && now - S.lastStep > 5000 &&
          bufferAhead(v) < CFG.minBufferFloorSec;
        if (real) { noteStall(); maybeGate(); }
        else if (CFG.startupHold) maybeGate();
        break;
      }
      case 'seeked':
        S.endHist = []; S.lastSeek = performance.now();
        break;
      case 'progress':
        if (S.held) gateCheck();
        break;
      case 'loadstart':
        // Feeds recycle one <video> for the next clip. A hold belongs to the old
        // source: drop it and let the site start the new one itself.
        if (S.held && !(S.ad && performance.now() - S.ad.setAt <= 5000)) { release(false); updateHud(v); }
        S.deepened = false;
        // new source, new level list -- unless the reload is our own quality switch
        if (S.ad && performance.now() - S.ad.setAt > 5000) { S.ad.forced = -1; S.ad.repeat = 0; S.applyTries = 0; }
        break;
    }
    // A paused video still loads: show what arrived (the ticker is off then).
    if (v.paused && S.hudVisible && !document.hidden &&
        (e.type === 'loadedmetadata' || e.type === 'progress' || e.type === 'seeked')) updateHud(v);
  }

  const MEDIA_EVENTS = ['loadstart', 'loadedmetadata', 'play', 'playing', 'pause', 'ended', 'waiting', 'seeked', 'progress', 'volumechange'];
  MEDIA_EVENTS.forEach((t) => {
    document.addEventListener(t, onMedia, { capture: true, passive: true });
  });

  // Media events fired inside a shadow tree never reach the document, so
  // web-component players would be invisible. Videos in shadow DOM get the
  // same handler attached directly, once.
  const direct = new WeakSet();
  function watchIfShadowed(v) {
    if (!v || v.tagName !== 'VIDEO' || direct.has(v)) return;
    let root = null;
    try { root = v.getRootNode(); } catch (e) {}
    if (!root || root === document || !root.host) return;
    direct.add(v);
    MEDIA_EVENTS.forEach((t) => {
      v.addEventListener(t, (e) => {
        if (v.getRootNode() !== document) onMedia(e); // else the document listener has it
      }, { passive: true });
    });
    if (v !== S.video && shouldAdopt(v)) bindVideo(v);
  }

  // The one reliable signal for a shadowed video: someone calls play() on it.
  try {
    const origPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      try { watchIfShadowed(this); } catch (e) {}
      return origPlay.apply(this, arguments);
    };
  } catch (e) {}

  // During a hold the video is already paused, so when the site pauses it for
  // real (a feed pauses whatever scrolls out of view) no 'pause' event fires
  // and the hold would later resume a video nobody is watching. The call
  // itself is the signal: treat it as an explicit pause and give up the hold.
  let selfPause = false;
  try {
    const origPause = HTMLMediaElement.prototype.pause;
    HTMLMediaElement.prototype.pause = function () {
      try {
        if (this === S.video && S.held && !selfPause) {
          S.userWantsPlay = false;
          release(false);
          updateHud(this);
        }
      } catch (e) {}
      return origPause.apply(this, arguments);
    };
  } catch (e) {}

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && S.video) { updateHud(S.video); startTicker(); }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!S.video) return;
    updateHud(S.video); // re-parent the HUD into/out of the fullscreen element
    setTimeout(noteShownSize, 400); // after the fullscreen layout settles
  });

  // ---- Pre-buffer gate -------------------------------------------------------------
  function maybeGate() {
    const v = S.video;
    if (!v || v.ended || S.held || S.noGate || !S.userWantsPlay) return;
    // Never pause before the first frames exist: a player paused at readyState 0
    // may not start loading at all. 'playing' re-runs this check once data is in.
    if (v.readyState < 2) return;
    // live streams (Infinity) have nothing ahead to buffer; short clips, reels
    // and pre-roll ads are not worth interrupting
    if (!isFinite(v.duration) || v.duration < CFG.minDurationSec || isLive(v)) return;
    const now = performance.now();
    if (now - S.lastRelease < CFG.regateCooldownMs) return; // no pause/play churn
    const buf = bufferAhead(v);
    if (buf >= currentTarget()) return;
    S.held = true;            // set BEFORE pause() so the pause handler keeps intent
    S.gateSince = now;
    S.lastBuf = buf; S.lastGrow = now;
    S.fill = { t: now, buf: buf, steps: 0 };
    selfPause = true;
    try { v.pause(); } finally { selfPause = false; }
    startTicker();
    updateHud(v);
  }

  // Called on 'progress' and from the ticker while holding.
  function gateCheck() {
    const v = S.video;
    if (!v || !S.held) return;
    if (isLive(v)) { release(true); return; } // turned out to be live
    const now = performance.now();
    const buf = bufferAhead(v);
    // (a drop = the user seeked during the hold: start watching growth afresh)
    if (buf > S.lastBuf + 0.25) { S.lastBuf = buf; S.lastGrow = now; S.fill.steps++; }
    else if (buf < S.lastBuf - 1) { S.lastBuf = buf; S.lastGrow = now; S.fill = { t: now, buf: buf, steps: 0 }; }
    const waited = (now - S.gateSince) > CFG.maxStartupWaitMs;
    // the player's own buffer cap is often below our target; once it stops
    // growing there is nothing more to wait for
    const stalled = (now - S.lastGrow) > CFG.stallReleaseMs && buf >= CFG.minBufferFloorSec;
    if (waited || stalled || buf >= currentTarget()) release(true);
  }

  function release(doResume) {
    S.held = false;
    S.hasGated = true;        // only later holds use the shallow target
    S.lastRelease = performance.now();
    if (doResume && CFG.resumeAfterBuffer) {
      S.resumeAt = S.lastRelease; // the ticker confirms playback really restarted
      resume();
    }
  }

  // A hold must never leave the video stuck paused. If it is still paused
  // shortly after the resume (the player API did nothing, or the browser's
  // autoplay policy refused play()), try the raw element once and stop
  // holding this video: a pause we cannot undo is worse than a stutter.
  function checkResume(v) {
    if (!v.paused || !S.userWantsPlay || S.held) { S.resumeAt = 0; return; }
    if (performance.now() - S.resumeAt < 1500) return;
    S.resumeAt = 0;
    S.noGate = true;
    try {
      const r = v.play();
      if (r && r.catch) r.catch(() => {});
    } catch (e) {}
  }

  function resume() {
    // prefer the player API: raw v.play() can be rejected by autoplay policy
    const ad = S.ad, v = S.video;
    try {
      if (ad && ad.play) { ad.play(); return; }
    } catch (e) {}
    try {
      const r = v && v.play();
      // refused by autoplay policy: we cannot resume here, so never hold again
      if (r && r.catch) r.catch((err) => { if (err && err.name === 'NotAllowedError') S.noGate = true; });
    } catch (e) {}
  }

  // ---- HUD ---------------------------------------------------------------------------
  // In fullscreen only the fullscreen element's subtree is painted, so the HUD
  // has to live inside it (impossible when the <video> itself is fullscreen).
  function hudParent() {
    const fs = document.fullscreenElement;
    if (fs && fs !== S.video && fs.tagName !== 'IFRAME' && fs.tagName !== 'VIDEO') return fs;
    return document.documentElement;
  }

  function ensureHud() {
    const parent = hudParent();
    if (hud && hud.parentNode === parent) return hud;
    if (!hud) {
      hud = document.createElement('div');
      hud.id = 'universal-stream-booster-hud';
      hud.style.cssText = [
        'position:fixed', 'top:0', 'left:0', 'z-index:2147483647', // moved by placeHud()
        'background:rgba(10,10,14,.85)', 'color:#e8e8ee',
        'font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace',
        'padding:6px 10px', 'border-radius:8px', 'pointer-events:none',
        'border:1px solid rgba(255,255,255,.15)', quietHud ? '' : 'min-width:150px',
        'white-space:pre', 'contain:layout paint style',
        // own compositor layer: a text change repaints this tiny badge only,
        // never the video underneath (matters on weak / integrated GPUs)
        'will-change:transform,opacity', 'transform:translate3d(0,0,0)',
        'opacity:0', 'transition:opacity .35s ease',
      ].join(';');
      hud.appendChild(document.createTextNode(''));
    }
    parent.appendChild(hud);
    S.hudW = 0;
    return hud;
  }

  // Auto-hide, like player controls: the badge fades in while the mouse is
  // moving and out once it rests. It stays up for the whole of a rebuffer.
  // The pointer listeners exist only while a video is adopted, and a move
  // costs one timestamp: the single timer re-arms itself instead of being
  // reset on every event.
  // Never shown for a video that has scrolled out of view (feeds), except
  // while rebuffering.
  function hudShown() {
    return S.held || (!quietHud && !S.hudOff && (!CFG.hudAutoHide || S.hudVisible));
  }

  // The badge sits in a corner of the video itself, so on a feed full of
  // videos it is clear which one it describes. Moved with a transform only
  // (compositor work, no layout), kept inside the viewport.
  function placeHud(r) {
    const pos = String(CFG.hudPosition).split('-'); // e.g. ['top', 'left']
    if (!S.hudW) { S.hudW = hud.offsetWidth; S.hudH = hud.offsetHeight; } // measured once per text change
    const w = S.hudW, h = S.hudH, m = 12;
    let x = pos[1] === 'right' ? r.right - w - m : r.left + m;
    let y = pos[0] === 'bottom' ? r.bottom - h - m : r.top + (quietHud ? m : CFG.hudTopOffset);
    x = Math.max(4, Math.min(x, window.innerWidth - w - 4));
    y = Math.max(4, Math.min(y, window.innerHeight - h - 4));
    const t = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
    if (t !== S.hudXf) { S.hudXf = t; hud.style.transform = t; }
  }

  // Follow the video while the page scrolls: one update per frame, and only
  // while the badge is actually up.
  let scrollRaf = 0;
  function onScroll() {
    if (scrollRaf || !hud || !S.video) return;
    if (CFG.hudAutoHide && !S.hudVisible && !S.held) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (S.video) updateHud(S.video);
    });
  }

  function applyHudVis() {
    if (!hud) return;
    const o = hudShown() ? '1' : '0';
    if (hud.style.opacity !== o) hud.style.opacity = o;
  }

  function pokeHud() {
    const v = S.video;
    if (!v || !CFG.showHud) return;
    if (!v.isConnected) { unbindVideo(); return; } // the page removed it (single-page navigation)
    if (quietHud) return;
    if (!CFG.hudAutoHide) { updateHud(v); return; }
    S.hudUntil = performance.now() + CFG.hudHideMs;
    if (!S.hudVisible) {
      S.hudVisible = true;
      const fresh = !hud;
      updateHud(v);
      // a just-created badge must be painted transparent once, or it pops in without the fade
      if (fresh && hud) { hud.style.opacity = '0'; void hud.offsetWidth; applyHudVis(); }
    } else if (performance.now() - S.hudAt > 500) {
      updateHud(v); // no ticker while paused: keep the text current as the mouse moves
    }
    if (S.hudTimer === null) S.hudTimer = setTimeout(hudIdle, CFG.hudHideMs);
  }

  function hudIdle() {
    S.hudTimer = null;
    const left = S.hudUntil - performance.now();
    if (left > 50) { S.hudTimer = setTimeout(hudIdle, left); return; }
    S.hudVisible = false;
    applyHudVis();
  }

  const POINTER_EVENTS = ['mousemove', 'mousedown', 'touchstart'];
  let pointerWatched = false;
  function watchPointer(on) {
    if (on === pointerWatched || !CFG.showHud) return;
    pointerWatched = on;
    if (on) document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    else document.removeEventListener('scroll', onScroll, { capture: true });
    if (CFG.hudAutoHide) POINTER_EVENTS.forEach((t) => {
      if (on) document.addEventListener(t, pokeHud, { capture: true, passive: true });
      else document.removeEventListener(t, pokeHud, { capture: true });
    });
  }

  function qualityLabel(v) {
    let q = '';
    try { if (S.ad) q = S.ad.label() || ''; } catch (e) {}
    if (!q && v.videoHeight) q = v.videoHeight + 'p'; // real decoded size, any site
    q = q || 'auto';
    if (S.ad && S.ad.locked && S.ad.locked()) return q; // fixed by the user: our limits do not apply
    if (S.decodeDrop > 0) q += ' (cpu-limited)';
    else if (S.netDrop > 0) q += ' (net-limited)';
    return q;
  }

  // What kind of video this is. A plain file (or HLS played by the browser
  // itself) is buffered by the browser, often only a few seconds ahead, and a page cannot change that. Say
  // so, or a low number looks like a fault. Players that feed the video
  // themselves use a blob: address.
  function sourceNote(v) {
    const src = v.currentSrc || '';
    if (!src) return '';
    if (!/^https?:/i.test(src)) {
      const name = S.ad && S.ad.name;
      let kind = { 'hls.js': 'HLS', vidstack: 'HLS', 'dash.js': 'DASH', youtube: 'YouTube' }[name] || 'stream';
      if (name === 'shaka') try { kind = S.ad.key.getManifestType() || kind; } catch (e) {}
      return '  |  ' + kind;
    }
    const m = /\.(mp4|m4v|webm|mov|mkv|ogv|m3u8)$/i.exec(src.split(/[?#]/)[0]);
    const type = !m ? 'file' : /m3u8/i.test(m[1]) ? 'HLS' : m[1].toUpperCase();
    return '  |  ' + type + ' (browser buffer)';
  }

  function updateHud(v) {
    if (!CFG.showHud || !v) return;
    // the <video> or its iframe is fullscreen: the HUD is not painted, skip the DOM work
    const fs = document.fullscreenElement;
    if (fs && (fs === v || fs.tagName === 'VIDEO' || fs.tagName === 'IFRAME')) return;
    if (CFG.hudAutoHide && !S.hudVisible && !S.held) { applyHudVis(); return; } // faded out: no work at all
    const r = v.getBoundingClientRect();
    S.hudOff = !(r.width > 0 && r.bottom > 0 && r.top < window.innerHeight &&
      r.right > 0 && r.left < window.innerWidth);
    if (!hudShown()) { applyHudVis(); return; }
    const buf = Math.round(bufferAhead(v)); // 1s granularity: fewer repaints
    const tgt = currentTarget();
    const bar = tgt > 0 ? Math.max(0, Math.min(10, Math.round((buf / tgt) * 10))) : 10;
    const out = quietHud ? 'rebuffering…' :
      'v' + VERSION + '  |  quality: ' + qualityLabel(v) +
      '  |  buffer: ' + buf + 's ' + '|'.repeat(bar) + sourceNote(v) +
      (S.held ? '\nrebuffering…' : '');
    S.hudAt = performance.now();
    const el = ensureHud();
    if (out !== S.lastHud) { // touch the DOM only when something changed
      S.lastHud = out; S.hudW = 0;
      // mutate the existing text node (characterData) instead of replacing
      // children, so page/ad-blocker childList observers are not woken up
      el.firstChild.data = out;
    }
    placeHud(r);
    applyHudVis();
  }

  // ---- Boot ---------------------------------------------------------------------------
  // Videos that already exist; anything created later announces itself via
  // media events or the play() hook.
  function adoptBest(list) {
    let best = null, bs = 0;
    for (let i = 0; i < list.length; i++) {
      const v = list[i];
      if (!eligible(v)) continue;
      const s = score(v);
      if (s > bs) { best = v; bs = s; }
    }
    if (best && best !== S.video && shouldAdopt(best)) bindVideo(best);
  }

  const existing = document.getElementsByTagName('video');
  if (existing.length) adoptBest(existing);

  // One bounded, idle-time look for players that were already running inside
  // open shadow roots before this script loaded.
  const idle = window.requestIdleCallback || ((f) => setTimeout(f, 1500));
  idle(() => {
    if (S.video) return;
    try {
      let budget = 5000;
      const walk = (root) => {
        // a TreeWalker stops at the budget; querySelectorAll('*') would first
        // collect every element of a huge page
        const tw = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        while (budget-- > 0 && tw.nextNode()) {
          const sr = tw.currentNode.shadowRoot;
          if (!sr) continue;
          const vids = sr.querySelectorAll('video');
          for (let j = 0; j < vids.length; j++) watchIfShadowed(vids[j]);
          walk(sr);
        }
      };
      walk(document);
    } catch (e) {}
  });
})();
