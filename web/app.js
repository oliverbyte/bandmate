"use strict";
/*
 * Bandmate web client (musician + admin), served statically (GitHub Pages).
 *
 * Clock sync after beatsync (github.com/freeman-jiang/beatsync):
 *  - NTP with 4 timestamps over the WebSocket
 *  - coded probe pairs (Huygens): 2 probes 25 ms apart; if the server-side gap differs by
 *    > 5 ms the pair is dropped (queueing, TCP head-of-line blocking, GC pauses)
 *  - burst every 50 ms until 16 measurements, then every 2.5 s; timeout -> reconnect
 *  - offset = measurement with minimal RTT (queueing can only ever add delay)
 *  - the server schedules actions for a future server time (effective_at)
 *  - audio: server time -> AudioContext time via getOutputTimestamp (includes output latency)
 */
(() => {
  const ROLE = document.body.dataset.role; // "admin" | "musician"
  const FOCUS = 0.33; // the current line sits at 33 % of the screen height
  const NTP = { INITIAL_MS: 50, STEADY_MS: 2500, MAX: 16, GAP_MS: 25, GAP_TOL_MS: 5 };
  NTP.TIMEOUT_MS = NTP.STEADY_MS * 1.5;

  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const mod = (a, n) => ((a % n) + n) % n;
  const T = globalThis.BandmateTranspose;
  const store = {
    get: (k, d) => {
      try { const v = localStorage.getItem("bm." + k); return v === null ? d : JSON.parse(v); } catch { return d; }
    },
    set: (k, v) => {
      try { localStorage.setItem("bm." + k, JSON.stringify(v)); } catch (e) { console.warn("storage full?", e); }
    },
  };

  // ------------------------------------------------------------------ config / routing
  const params = new URLSearchParams(location.search);
  const hashParams = new URLSearchParams(location.hash.slice(1));
  const normServer = (s) => {
    s = (s || "").trim().replace(/\/+$/, "");
    if (!s) return "";
    if (/^https?:\/\//.test(s)) return s;
    return (/^(localhost|127\.0\.0\.1)(:|$)/.test(s) ? "http://" : "https://") + s;
  };
  const DEFAULT_SERVER = normServer(window.BANDMATE_SERVER);
  let SERVER = normServer(params.get("server")) || DEFAULT_SERVER || normServer(store.get("server", "")) || location.origin;
  const APP_BASE = location.origin + location.pathname.replace(/[^/]*$/, "");
  const BAND = (params.get("band") || "").trim().toLowerCase();
  let KEY = hashParams.get("key") || (BAND && store.get("bands", {})[BAND]?.key) || "";

  /** Query string carrying band + server (server only if it differs from the built-in default). */
  const linkQuery = (band) => {
    const q = new URLSearchParams({ band });
    if (SERVER !== DEFAULT_SERVER) q.set("server", SERVER.replace(/^https:\/\//, ""));
    return "?" + q.toString();
  };
  const musicianLink = (band) => APP_BASE + linkQuery(band);
  const adminLink = (band, key) => APP_BASE + "admin.html" + linkQuery(band) + "#key=" + encodeURIComponent(key);

  /** Band id = base32(sha256(adminKey))[:10] – same as bandIdFor() in the worker. */
  async function bandIdFor(key) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    let bits = 0, value = 0, out = "";
    for (const b of bytes) {
      value = (value << 8) | b;
      bits += 8;
      while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    return out.slice(0, 10);
  }
  function randomKey() {
    const b = crypto.getRandomValues(new Uint8Array(18));
    return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_");
  }

  async function api(path, opts = {}) {
    const res = await fetch(SERVER + path, {
      ...opts,
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.detail || `HTTP ${res.status}`);
    return body;
  }

  // ------------------------------------------------------------------ clock sync
  const epochNow = () => performance.timeOrigin + performance.now();
  let measurements = [];
  let clockOffset = 0;
  let avgRtt = 0;
  let probeGroup = 0;
  let pendingProbe = null;
  let lastProbeSent = null;
  let ntpTimer = null;

  const serverNow = () => epochNow() + clockOffset;
  const isSynced = () => measurements.length >= 4;

  function sendProbePair() {
    const g = probeGroup++;
    const probe = (i) => send({ type: "ntp", t0: epochNow(), g, i, rtt: avgRtt || undefined, comp: audioCompMs() });
    probe(0);
    setTimeout(() => probe(1), NTP.GAP_MS);
  }

  function onNtp(m) {
    lastProbeSent = null; // got an answer -> connection alive
    const t3 = epochNow();
    const meas = { t0: m.t0, t1: m.t1, offset: (m.t1 - m.t0 + (m.t2 - t3)) / 2, rtt: t3 - m.t0 - (m.t2 - m.t1) };
    if (m.i === 0) { pendingProbe = { g: m.g, meas }; return; }
    const first = pendingProbe;
    pendingProbe = null;
    if (!first || first.g !== m.g) return;
    const drift = Math.abs((meas.t1 - first.meas.t1) - (meas.t0 - first.meas.t0));
    if (drift > NTP.GAP_TOL_MS) return; // impure pair
    const best = first.meas.rtt <= meas.rtt ? first.meas : meas;
    measurements.push(best);
    if (measurements.length > NTP.MAX) measurements.shift();
    let min = measurements[0];
    for (const x of measurements) if (x.rtt < min.rtt) min = x;
    clockOffset = min.offset;
    avgRtt = measurements.reduce((s, x) => s + x.rtt, 0) / measurements.length;
    const b = $("#sync");
    b.textContent = isSynced() ? `±${Math.max(1, Math.round(min.rtt / 2))}ms` : "sync…";
    b.classList.toggle("warn", !isSynced());
  }

  function ntpLoop() {
    clearTimeout(ntpTimer);
    const interval = measurements.length < NTP.MAX ? NTP.INITIAL_MS : NTP.STEADY_MS;
    ntpTimer = setTimeout(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (lastProbeSent && Date.now() - lastProbeSent > NTP.TIMEOUT_MS) {
        ws.close(); // connection stale -> reconnect
        return;
      }
      if (!lastProbeSent) lastProbeSent = Date.now();
      sendProbePair();
      ntpLoop();
    }, interval);
  }

  // ------------------------------------------------------------------ websocket
  let ws = null;
  let fatal = false;
  let liveSong = null; // song the band is playing
  let preview = null; // musician: song previewed locally (no sync)
  let state = null; // currently effective state
  let queue = []; // scheduled states (effective_at in the future)
  let library = []; // [{id, title, artist}]
  let band = { id: BAND, name: "" };
  let firstSongsMsg = true;
  let resyncPending = false; // server asked us to re-upload; ignore its (stale) next song list

  function connect() {
    if (fatal) return;
    const url = new URL(SERVER.replace(/^http/, "ws") + "/ws");
    url.searchParams.set("band", BAND);
    if (ROLE === "admin") url.searchParams.set("key", KEY);
    ws = new WebSocket(url);
    const slowTimer = setTimeout(() => setConn("slow"), 3000);
    ws.onopen = () => {
      clearTimeout(slowTimer);
      setConn("ok");
      measurements = [];
      pendingProbe = null;
      lastProbeSent = null;
      firstSongsMsg = true;
      for (const m of outbox.splice(0)) ws.send(JSON.stringify(m));
      ntpLoop();
    };
    ws.onmessage = (e) => handle(JSON.parse(e.data));
    ws.onclose = () => {
      clearTimeout(slowTimer);
      clearTimeout(ntpTimer);
      if (fatal) return;
      setConn("bad");
      setTimeout(connect, 2000);
    };
  }

  let outbox = []; // admin actions issued while (re)connecting
  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
    else if (obj.type !== "ntp" && obj.type !== "scroll") outbox.push(obj);
  }

  function handle(m) {
    switch (m.type) {
      case "ntp": onNtp(m); break;
      case "hello":
      case "band":
        band = { ...band, name: m.band.name || band.name };
        if (ROLE === "admin") adminRememberName(band.name);
        updateTitle();
        break;
      case "scroll":
        if (!localScrolling()) sharedUnit = m.unit;
        break;
      case "presence":
        if ($("#people")) $("#people").textContent = `👥 ${m.musicians}`;
        break;
      case "resync":
        resyncPending = true; // the next "songs" list is the room's old copy - don't mirror it
        if (ROLE === "admin") adminResync();
        else musicianResync();
        break;
      case "state":
        if ("song" in m) {
          const changed = (liveSong && liveSong.id) !== (m.song && m.song.id);
          liveSong = m.song;
          state = m.state;
          queue = [];
          if (preview && changed) toast(`Live song is now: ${liveSong ? liveSong.title : "–"}`, "info");
          if (!preview) renderSong(liveSong);
        } else {
          if (m.state.manual && !localScrolling()) sharedUnit = m.state.scroll_unit;
          queue.push(m.state);
          queue.sort((a, b) => a.effective_at - b.effective_at);
        }
        if (ROLE === "admin") adminMirrorState(m.state);
        else if (m.song) cacheSong(m.song, true);
        renderLibrary();
        busy(false);
        break;
      case "songs":
        library = m.songs;
        if (!resyncPending) {
          if (ROLE === "admin") adminMirrorLibrary(firstSongsMsg);
          else musicianMirrorLibrary();
        }
        resyncPending = false;
        firstSongsMsg = false;
        renderLibrary();
        break;
      case "song_data": if (ROLE === "admin") adminStoreSong(m.song); break;
      case "busy": busy(true, m.message); break;
      case "error": busy(false); toast(m.message); break;
      case "fatal": fatal = true; showFatal(m.message); ws.close(); break;
    }
  }

  /** Promote scheduled states whose time has come. */
  function promoteQueue(t) {
    while (queue.length && queue[0].effective_at <= t) state = queue.shift();
  }
  const latestState = () => (queue.length ? queue[queue.length - 1] : state);

  function beatAt(s, t) {
    if (!s.playing || t <= s.anchor_time) return s.anchor_beat;
    return s.anchor_beat + ((t - s.anchor_time) * s.bpm) / 60000;
  }

  // ------------------------------------------------------------------ rendering
  const sheet = $("#sheet");
  let shown = null; // song currently rendered
  let unitEls = [];
  let unitTops = [];
  let activeIdx = -1;
  let fontSize = store.get("fs", 20);

  function updateTitle() {
    const t = shown ? `${shown.title}${shown.artist ? " – " + shown.artist : ""}` : band.name || "Bandmate";
    $("#title").textContent = t;
    document.title = (shown ? shown.title + " · " : "") + (band.name || "Bandmate");
  }

  function renderSong(song) {
    shown = song;
    sheet.innerHTML = "";
    unitEls = [];
    activeIdx = -1;
    document.body.classList.toggle("previewing", !!preview);
    updateTitle();
    if (!song) {
      sheet.append(el("div", "waiting", ROLE === "admin"
        ? "No live song yet. Open ☰ and add a song from Ultimate Guitar."
        : `Waiting for ${band.name || "the band admin"} to pick a song …`));
      return;
    }
    const head = el("div", "songhead");
    head.append(el("h1", null, song.title), el("div", "artist", song.artist));
    head.append(el("div", "meta"));
    sheet.append(head);

    for (const it of song.items) {
      let node;
      switch (it.t) {
        case "section": node = el("div", "section", it.text); break;
        case "pair":
          node = el("div", "line pair");
          // The chord sticks to the first word only; the rest flows as normal text, so lines
          // wrap cleanly on narrow screens while chords stay above "their" syllable.
          for (const c of it.chunks) {
            if (!c.c) { node.append(document.createTextNode(c.l)); continue; }
            const [, head, tail] = c.l.match(/^(\s*\S*)([\s\S]*)$/);
            const chunk = el("span", "chunk");
            chunk.append(chordEl(c.c), el("span", "ly", head || " "));
            node.append(chunk, document.createTextNode(tail));
          }
          break;
        case "chords":
          node = el("div", "line chords");
          for (const s of it.segs) node.append(s.c ? chordEl(s.c) : document.createTextNode(s.s));
          break;
        case "tab": node = el("pre", "line tab", it.lines.join("\n")); break;
        case "text": node = el("div", "line text", it.text); break;
        default: node = el("div", "blank");
      }
      if (it.u != null) {
        node.dataset.u = it.u;
        unitEls[it.u] = node;
      }
      sheet.append(node);
    }
    applyFontSize();
    applyTranspose();
    if (preview) window.scrollTo(0, 0);
  }

  // ---- transposition (set by the admin, part of the synced state)
  let shownTranspose = 0;
  function chordEl(name) {
    const e = el("span", "ch", name);
    e.dataset.c = name;
    return e;
  }
  /** Transposition for the song on screen: live state for the live song, stored value for previews. */
  function transposeFor(song) {
    if (!song) return 0;
    if (!preview && state && state.song_id === song.id) return state.transpose || 0;
    return song.transpose || 0;
  }
  function songKeyGuess(song) {
    if (song.key) return song.key;
    const first = sheet.querySelector(".ch[data-c]");
    return first ? first.dataset.c : "";
  }
  function applyTranspose() {
    if (!shown) return;
    const st = transposeFor(shown);
    shownTranspose = st;
    const flats = T.useFlats(songKeyGuess(shown), st);
    for (const e of sheet.querySelectorAll(".ch[data-c]")) e.textContent = T.chord(e.dataset.c, st, flats);
    const meta = [];
    if (shown.key) meta.push(st ? `Key ${shown.key} → ${T.key(shown.key, st)} (${st > 0 ? "+" : ""}${st})` : `Key ${shown.key}`);
    else if (st) meta.push(`Transposed ${st > 0 ? "+" : ""}${st}`);
    if (shown.capo) meta.push(`Capo ${shown.capo}`);
    const m = sheet.querySelector(".songhead .meta");
    if (m) m.textContent = meta.join(" · ");
    measure();
  }

  function measure() {
    unitTops = unitEls.map((e) => e.getBoundingClientRect().top + window.scrollY);
  }
  function applyFontSize() {
    sheet.style.setProperty("--fs", fontSize + "px");
    measure();
  }
  new ResizeObserver(measure).observe(sheet);
  window.addEventListener("resize", measure);

  function renderLibrary() {
    const list = $("#library");
    if (!list) return;
    list.innerHTML = "";
    if (!library.length) list.append(el("li", "muted", "No songs yet."));
    const liveId = latestState()?.song_id;
    library.forEach((s, idx) => {
      const li = el("li", s.id === liveId ? "live" : "");
      const name = el("button", "songname");
      name.append(el("span", null, s.title), el("small", "muted", s.artist ? " – " + s.artist : ""));
      if (s.id === liveId) name.append(el("span", "tag", "LIVE"));
      li.append(name);
      if (ROLE === "admin") {
        name.onclick = () => send({ type: "select_song", id: s.id });
        name.title = "Make this the live song for everyone";
        const up = el("button", "btn mini", "↑");
        up.onclick = () => send({ type: "move_song", id: s.id, dir: -1 });
        up.disabled = idx === 0;
        up.title = "Move up";
        const down = el("button", "btn mini", "↓");
        down.onclick = () => send({ type: "move_song", id: s.id, dir: 1 });
        down.disabled = idx === library.length - 1;
        down.title = "Move down";
        const edit = el("button", "btn mini", "✎");
        edit.title = "Edit song";
        edit.onclick = () => openEditor(s.id);
        const del = el("button", "btn mini", "✕");
        del.title = "Delete song";
        del.onclick = () => { if (confirm(`Delete "${s.title}" from the band's library?`)) send({ type: "remove_song", id: s.id }); };
        li.append(edit, up, down, del);
      } else {
        // Musicians pick the live song for everyone too (confirm while the band is playing).
        name.onclick = () => {
          if (s.id === liveId) return closePreview();
          if (latestState()?.playing && !confirm(`Switch everyone to "${s.title}"?`)) return;
          $("#drawer").classList.remove("open");
          preview = null;
          send({ type: "select_song", id: s.id });
        };
        name.title = "Make this the live song for everyone";
        const look = el("button", "btn mini", "👁");
        look.title = "Just look at it (only on this phone)";
        look.onclick = () => openPreview(s.id);
        li.append(look);
      }
      list.append(li);
    });
  }

  // ------------------------------------------------------------------ musician preview
  async function openPreview(id) {
    $("#drawer").classList.remove("open");
    if (id === state?.song_id) return closePreview();
    try {
      preview = await api(`/api/bands/${encodeURIComponent(BAND)}/songs/${encodeURIComponent(id)}`);
      renderSong(preview);
    } catch (e) {
      toast("Could not load song: " + e.message);
    }
  }
  function closePreview() {
    preview = null;
    renderSong(liveSong);
  }

  // ------------------------------------------------------------------ follow + visuals
  let scrollPos = 0;
  // Shared manual scrolling: when anyone scrolls by hand, tempo auto-scroll stops for everyone
  // and all devices show that person's position (as line index + fraction, so it works across
  // screen sizes). "Auto-scroll for everyone" resumes tempo scrolling from there.
  const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);
  let lastLocalInput = -1e9; // performance.now() of this user's last scroll gesture
  let sharedUnit = null; // shared manual position (from others, or our own last one)
  let lastSent = 0;
  let sendTimer = null;
  const localScrolling = () => performance.now() - lastLocalInput < 1500; // incl. momentum scrolling

  function onManualInput(e) {
    if (e.type === "keydown" && !SCROLL_KEYS.has(e.key)) return;
    if (e.target.closest && e.target.closest("#drawer, .pop, .overlay")) return; // scrolling a menu
    if (preview || !liveSong || !shown || shown.id !== liveSong.id) return;
    lastLocalInput = performance.now();
  }
  ["touchmove", "wheel", "keydown"].forEach((ev) => window.addEventListener(ev, onManualInput, { passive: true }));

  /** Line position (index + fraction) currently at the focus line of this screen. */
  function unitAtFocus() {
    const y = window.scrollY + window.innerHeight * FOCUS;
    const n = unitTops.length;
    if (!n || y <= unitTops[0]) return 0;
    for (let i = 0; i < n; i++) {
      const next = i + 1 < n ? unitTops[i + 1] : unitTops[i] + unitEls[i].offsetHeight;
      if (y < next) return i + Math.min(1, (y - unitTops[i]) / Math.max(1, next - unitTops[i]));
    }
    return n - 1;
  }
  window.addEventListener("scroll", () => {
    if (!localScrolling() || preview || !state || !unitEls.length) return;
    const push = () => {
      sendTimer = null;
      lastSent = performance.now();
      sharedUnit = unitAtFocus();
      send({ type: "scroll", unit: sharedUnit });
    };
    if (performance.now() - lastSent > 80) push();
    else if (!sendTimer) sendTimer = setTimeout(push, 80);
  }, { passive: true });

  function frame() {
    requestAnimationFrame(frame);
    const t = serverNow();
    promoteQueue(t);
    if (!state) return;
    const s = state;
    $("#status").textContent = s.playing ? "▶" : "⏸";
    $("#bpm").textContent = s.song_id ? `♩${Math.round(s.bpm)}` : "";

    const beatEl = $("#beat");
    const countEl = $("#countin");
    if (s.playing) {
      const lin = s.anchor_beat + ((t - s.anchor_time) * s.bpm) / 60000; // linear, also during count-in
      const k = Math.floor(lin + 1e-6);
      beatEl.className = lin - k < 0.18 ? (mod(k, s.beats_per_bar) === 0 ? "accent" : "on") : "";
      if (t < s.anchor_time) {
        countEl.textContent = Math.ceil(((s.anchor_time - t) * s.bpm) / 60000 - 1e-6);
        countEl.style.display = "flex";
      } else countEl.style.display = "none";
    } else {
      beatEl.className = "";
      countEl.style.display = "none";
    }
    if (ROLE === "admin") adminFrame(s);
    if (shown && transposeFor(shown) !== shownTranspose) applyTranspose();
    $("#followBtn").style.display = s.manual && !preview && s.song_id ? "block" : "none";

    if (preview || !shown || !unitEls.length || shown.id !== s.song_id) return;
    const n = unitEls.length;
    const p = s.manual
      ? Math.max(0, sharedUnit ?? s.scroll_unit ?? 0)
      : Math.max(0, beatAt(s, t) / s.beats_per_line);
    const i = Math.min(Math.floor(p), n - 1);
    const frac = Math.min(1, p - i);
    if (!unitTops.length) measure();
    const y0 = unitTops[i];
    const y1 = i + 1 < n ? unitTops[i + 1] : y0 + unitEls[i].offsetHeight;
    const target = Math.max(0, y0 + (y1 - y0) * frac - window.innerHeight * FOCUS);
    if (!localScrolling()) {
      scrollPos += (target - scrollPos) * 0.2;
      if (Math.abs(target - scrollPos) < 0.5) scrollPos = target;
      window.scrollTo(0, scrollPos);
    } else {
      scrollPos = window.scrollY;
    }
    if (activeIdx !== i) {
      unitEls[activeIdx]?.classList.remove("active");
      unitEls[i].classList.add("active");
      activeIdx = i;
    }
    $("#prog").style.width = `${Math.min(100, (p / n) * 100)}%`;
    if (ROLE === "admin") $("#pos").textContent = `${Math.min(n, i + 1)}/${n}`;
  }

  // ------------------------------------------------------------------ metronome
  let actx = null;
  let clickOn = store.get("click", ROLE === "admin"); // default: on for the admin, off for musicians
  let nudgeMs = store.get("nudge", 0); // + = later, - = earlier (e.g. Bluetooth headphones)
  let lastClickAt = -Infinity; // server time of the last scheduled click

  let silentLoop = null;

  /** Tiny silent WAV (0.5 s, 8 kHz, 8 bit) used to switch iOS into "playback" audio mode. */
  function silentWavUrl() {
    const n = 4000;
    const buf = new Uint8Array(44 + n);
    const dv = new DataView(buf.buffer);
    const str = (o, s) => [...s].forEach((c, i) => (buf[o + i] = c.charCodeAt(0)));
    str(0, "RIFF"); dv.setUint32(4, 36 + n, true); str(8, "WAVEfmt ");
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, 8000, true); dv.setUint32(28, 8000, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
    str(36, "data"); dv.setUint32(40, n, true); buf.fill(128, 44);
    return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
  }

  /**
   * Must run inside a user gesture. Besides creating/resuming the AudioContext this makes the
   * click audible on iPhones in silent mode: Web Audio is muted there unless the page uses the
   * "playback" audio session (navigator.audioSession, Safari 17+) or plays an <audio> element.
   */
  function initAudio() {
    try { if (navigator.audioSession) navigator.audioSession.type = "playback"; } catch { /* unsupported */ }
    if (!silentLoop) {
      silentLoop = new Audio(silentWavUrl());
      silentLoop.loop = true;
      silentLoop.setAttribute("playsinline", "");
    }
    silentLoop.play().catch(() => {});
    if (!actx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      actx = new AC({ latencyHint: "interactive" });
    }
    if (actx.state !== "running") actx.resume().catch(() => {});
  }
  function audioCompMs() {
    return actx ? Math.round((actx.outputLatency || actx.baseLatency || 0) * 1000 + Math.max(0, -nudgeMs)) : 0;
  }

  /** Server time (ms) -> AudioContext time (s), so that the click is HEARD at that moment. */
  function serverToAudio(ts) {
    const perf = ts - clockOffset - performance.timeOrigin + nudgeMs; // performance.now() domain
    const o = actx.getOutputTimestamp ? actx.getOutputTimestamp() : null;
    if (o && o.contextTime > 0 && o.performanceTime > 0) return o.contextTime + (perf - o.performanceTime) / 1000;
    const lat = actx.outputLatency || actx.baseLatency || 0;
    return actx.currentTime + (perf - performance.now()) / 1000 - lat;
  }

  /** Short, bright "tick" (square wave) that cuts through on phone speakers. */
  function playClick(when, accent) {
    const osc = actx.createOscillator();
    const gain = actx.createGain();
    osc.type = "square";
    osc.frequency.value = accent ? 2000 : 1300;
    gain.gain.setValueAtTime(0.0001, when);
    gain.gain.exponentialRampToValueAtTime(accent ? 0.6 : 0.4, when + 0.001);
    gain.gain.exponentialRampToValueAtTime(0.0001, when + 0.045);
    osc.connect(gain).connect(actx.destination);
    osc.start(when);
    osc.stop(when + 0.05);
  }

  function scheduleClicks() {
    if (!actx || !clickOn || !state) return;
    if (actx.state !== "running") {
      // e.g. "interrupted" after a phone call or screen lock on iOS - try to wake it up
      if (!resumeTried || performance.now() - resumeTried > 2000) {
        resumeTried = performance.now();
        actx.resume().catch(() => {});
      }
      return;
    }
    const now = serverNow();
    promoteQueue(now);
    const horizon = now + 200;
    // segments: current state + scheduled states up to the horizon
    const segs = [state, ...queue.filter((q) => q.effective_at <= horizon)];
    for (let si = 0; si < segs.length; si++) {
      const s = segs[si];
      if (!s.playing) continue;
      const segStart = si === 0 ? -Infinity : s.effective_at;
      const segEnd = si + 1 < segs.length ? segs[si + 1].effective_at : horizon;
      const spb = 60000 / s.bpm;
      const countInStart = s.anchor_time - s.beats_per_bar * spb;
      const from = Math.max(segStart, now, countInStart - 1, lastClickAt + spb * 0.4);
      let k = Math.ceil(s.anchor_beat + (from - s.anchor_time) / spb - 1e-9);
      for (;; k++) {
        const tk = s.anchor_time + (k - s.anchor_beat) * spb;
        if (tk >= segEnd || tk > horizon) break;
        if (tk < from) continue;
        if (k > s.units * s.beats_per_line) break; // end of song
        playClick(Math.max(serverToAudio(tk), actx.currentTime), mod(k, s.beats_per_bar) === 0);
        lastClickAt = tk;
      }
    }
  }
  setInterval(scheduleClicks, 25);

  // ------------------------------------------------------------------ misc UI
  // Keep the screen on for the whole session. NoSleep uses the Screen Wake Lock API where
  // available and falls back to a tiny looping, muted, invisible video (older iOS/Android).
  // The first enable() must happen inside a user gesture, so every tap re-arms it if needed.
  const noSleep = window.NoSleep ? new window.NoSleep() : null;
  let awakeWanted = false;
  function keepAwake() {
    awakeWanted = true;
    if (noSleep && !noSleep.isEnabled) Promise.resolve(noSleep.enable()).catch(() => {});
  }
  const isAwake = () => !!(noSleep && noSleep.isEnabled);
  document.addEventListener("pointerdown", keepAwake);
  let resumeTried = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (awakeWanted) keepAwake(); // the wake lock is dropped whenever the page is hidden
    if (actx && actx.state !== "running") actx.resume().catch(() => {});
  });
  setInterval(() => {
    const e = $("#awake");
    if (e) {
      e.textContent = isAwake() ? "on ✓" : "off – tap anywhere";
      e.classList.toggle("warn", !isAwake());
    }
  }, 1000);

  function setConn(st) {
    $("#conn").className = "dot " + st;
    const note = $("#connNote");
    note.style.display = st === "ok" ? "none" : "block";
    note.textContent = st === "bad"
      ? "Connection lost – reconnecting …"
      : "Connecting to the band server …";
  }
  function showFatal(msg) {
    const o = $("#fatal");
    o.querySelector("p").textContent = msg;
    o.style.display = "flex";
  }
  let toastTimer = null;
  function toast(msg, kind = "error") {
    const t = $("#toast");
    t.textContent = msg;
    t.className = "show " + kind;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.className = ""), 4000);
  }
  function busy(on, msg) {
    const b = $("#busy");
    if (!b) return;
    b.textContent = msg || "";
    b.style.display = on ? "block" : "none";
  }

  function initCommonUI() {
    const clickBtn = $("#clickBtn");
    const renderClickBtn = () => {
      clickBtn.textContent = clickOn ? "🔊" : "🔇";
      clickBtn.title = clickOn ? "Metronome click off" : "Metronome click on";
    };
    // Show when the click is on but the browser blocks audio (needs a tap).
    setInterval(() => {
      const blocked = clickOn && (!actx || actx.state !== "running");
      clickBtn.classList.toggle("blocked", blocked);
      if (blocked) clickBtn.title = "Sound is blocked – tap anywhere to enable the click";
      else renderClickBtn();
    }, 500);
    clickBtn.onclick = () => { clickOn = !clickOn; store.set("click", clickOn); initAudio(); renderClickBtn(); };
    renderClickBtn();

    $("#settingsBtn").onclick = () => $("#settings").classList.toggle("open");
    $("#menuBtn").onclick = () => $("#drawer").classList.toggle("open");
    $("#fsDown").onclick = () => { fontSize = Math.max(12, fontSize - 2); store.set("fs", fontSize); applyFontSize(); };
    $("#fsUp").onclick = () => { fontSize = Math.min(40, fontSize + 2); store.set("fs", fontSize); applyFontSize(); };
    const nudgeVal = $("#nudgeVal");
    const renderNudge = () => { nudgeVal.textContent = `${nudgeMs > 0 ? "+" : ""}${nudgeMs} ms`; };
    $("#nudgeDown").onclick = () => { nudgeMs -= 10; store.set("nudge", nudgeMs); renderNudge(); };
    $("#nudgeUp").onclick = () => { nudgeMs += 10; store.set("nudge", nudgeMs); renderNudge(); };
    renderNudge();
    $("#backLive") && ($("#backLive").onclick = closePreview);
    $("#followBtn").onclick = () => send({ type: "follow", unit: sharedUnit });

    // audio may only start after a user gesture
    document.addEventListener("pointerdown", initAudio);
  }

  // ------------------------------------------------------------------ musician copy of the library
  // Musicians keep the band's songs in their browser, so they can restore a room whose memory was
  // lost (e.g. everyone left) while the admin is offline. The admin's library still wins later.
  const cacheKey = () => "cache." + BAND;
  const localCache = () => store.get(cacheKey(), { name: "", songs: {}, order: [], current: null });
  const saveCache = (c) => store.set(cacheKey(), c);

  function cacheSong(song, live = false) {
    const c = localCache();
    c.songs[song.id] = song;
    if (live) c.current = song.id;
    saveCache(c);
  }

  /** Is the stored copy of a song the version the server has (songs change when the admin edits them)? */
  const sameVersion = (song, id) => (song.edited || 0) === (library.find((s) => s.id === id)?.v || 0);

  async function musicianMirrorLibrary() {
    const ids = library.map((s) => s.id);
    if (!ids.length) return; // an empty room is not a reason to forget the songs
    const c = localCache();
    c.order = ids;
    for (const id of Object.keys(c.songs)) if (!ids.includes(id)) delete c.songs[id];
    if (band.name) c.name = band.name;
    saveCache(c);
    for (const id of ids) {
      if (localCache().songs[id] && sameVersion(localCache().songs[id], id)) continue;
      try { cacheSong(await api(`/api/bands/${encodeURIComponent(BAND)}/songs/${encodeURIComponent(id)}`)); } catch { /* next time */ }
    }
  }

  function musicianResync() {
    const c = localCache();
    const songs = c.order.map((id) => c.songs[id]).filter(Boolean);
    if (!songs.length) return;
    send({ type: "sync", name: c.name, songs, current: c.current });
  }

  // ------------------------------------------------------------------ admin
  const libKey = () => "lib." + BAND;
  const localLib = () => store.get(libKey(), { name: "", songs: {}, current: null });
  const saveLib = (lib) => store.set(libKey(), lib);

  /** One-time repair: older imports kept HTML entities from UG ("Attit&uuml;de"). */
  function repairLibraryEntities() {
    const lib = localLib();
    const ENT = /&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/i;
    if (!ENT.test(JSON.stringify(lib.songs))) return;
    const ta = document.createElement("textarea"); // decodes entities without executing anything
    const dec = (s) => (ENT.test(s) ? ((ta.innerHTML = s), ta.value) : s);
    const walk = (v, k) => {
      if (typeof v === "string") return k === "id" || k === "source" ? v : dec(v);
      if (Array.isArray(v)) return v.map((x) => walk(x));
      if (v && typeof v === "object") for (const key of Object.keys(v)) v[key] = walk(v[key], key);
      return v;
    };
    walk(lib.songs);
    saveLib(lib);
  }

  function adminStoreSong(song) {
    const lib = localLib();
    lib.songs[song.id] = song;
    saveLib(lib);
  }

  /** Mirror tempo settings + live song into the browser copy of the library. */
  function adminMirrorState(st) {
    const lib = localLib();
    lib.current = st.song_id;
    lib.state = st;
    const song = lib.songs[st.song_id];
    if (song) {
      Object.assign(song, {
        bpm: st.bpm, beats_per_line: st.beats_per_line, beats_per_bar: st.beats_per_bar, transpose: st.transpose || 0,
      });
    }
    if (band.name) lib.name = band.name;
    saveLib(lib);
  }

  /** Song editor: the song as "chords above lyrics" text; saving re-parses it for everyone. */
  async function openEditor(id) {
    let song = localLib().songs[id];
    if (!song || !sameVersion(song, id)) {
      try {
        song = await api(`/api/bands/${encodeURIComponent(BAND)}/songs/${encodeURIComponent(id)}`);
        adminStoreSong(song);
      } catch (e) {
        if (!song) return toast("Could not load song: " + e.message);
      }
    }
    $("#edTitle").value = song.title || "";
    $("#edArtist").value = song.artist || "";
    $("#edText").value = BandmateSongText.toText(song);
    $("#editor").style.display = "flex";
    $("#edText").focus();
    $("#edText").setSelectionRange(0, 0);
    $("#edText").scrollTop = 0;
    $("#edSave").onclick = () => {
      if (!$("#edText").value.trim()) return toast("The song is empty.");
      send({ type: "edit_song", id, title: $("#edTitle").value, artist: $("#edArtist").value, text: $("#edText").value });
      $("#editor").style.display = "none";
    };
  }

  /** Keep the band name in this browser (library + "All my bands"), e.g. after a rename. */
  function adminRememberName(name) {
    if (!name) return;
    const lib = localLib();
    if (lib.name !== name) { lib.name = name; saveLib(lib); }
    const all = store.get("bands", {});
    if (all[BAND] && all[BAND].name !== name) { all[BAND].name = name; store.set("bands", all); }
    const input = $("#renameInput");
    if (input && document.activeElement !== input) input.value = name;
  }

  /** The server lost its memory (new or evicted room): restore library + live state from this browser. */
  function adminResync() {
    const lib = localLib();
    const order = lib.order || Object.keys(lib.songs);
    const songs = order.map((id) => lib.songs[id]).filter(Boolean);
    for (const s of Object.values(lib.songs)) if (!songs.includes(s)) songs.push(s);
    send({ type: "sync", name: lib.name || band.name, songs, current: lib.current, state: lib.state });
  }

  /**
   * Mirror the server's library into this browser: keep the order, drop removed songs (except on
   * the first list after connecting) and download songs this browser does not know yet.
   */
  async function adminMirrorLibrary(initial) {
    const lib = localLib();
    const serverIds = library.map((s) => s.id);
    if (!initial || serverIds.length) {
      if (!initial) for (const id of Object.keys(lib.songs)) if (!serverIds.includes(id)) delete lib.songs[id];
      lib.order = serverIds;
      saveLib(lib);
    }
    for (const id of serverIds) {
      if (localLib().songs[id] && sameVersion(localLib().songs[id], id)) continue;
      try { adminStoreSong(await api(`/api/bands/${BAND}/songs/${encodeURIComponent(id)}`)); } catch { /* later */ }
    }
  }

  function setIfIdle(input, v) {
    if (document.activeElement !== input) input.value = v;
  }
  function adminFrame(s) {
    const pb = $("#playBtn");
    pb.textContent = latestState().playing ? "⏸" : "▶";
    pb.classList.toggle("pending", queue.length > 0);
    $("#bpmVal").textContent = Math.round(s.bpm);
    setIfIdle($("#bpmInput"), Math.round(s.bpm));
    setIfIdle($("#bplInput"), s.beats_per_line);
    setIfIdle($("#bpbInput"), s.beats_per_bar);
    $("#trVal").textContent = T.label(latestState().transpose || 0, liveSong && liveSong.key);
    const secs = (s.units * s.beats_per_line * 60) / s.bpm;
    $("#duration").textContent = s.units ? `≈ ${Math.floor(secs / 60)}:${String(Math.round(secs % 60)).padStart(2, "0")} min` : "";
  }

  function initAdminControls() {
    $("#addUrl").onclick = async () => {
      const url = $("#url").value.trim();
      if (!url) return;
      const btn = $("#addUrl");
      btn.disabled = true;
      busy(true, "Fetching song from Ultimate Guitar …");
      try {
        // UG sometimes rate-limits Cloudflare (HTTP 429). Every retry is a fresh worker
        // invocation, which may run on another machine with another egress IP.
        let song;
        for (let attempt = 1; ; attempt++) {
          try {
            song = await api("/api/ug", { method: "POST", body: JSON.stringify({ band: BAND, key: KEY, url }) });
            break;
          } catch (e) {
            if (!/429|rate-limit/i.test(e.message) || attempt >= 4) throw e;
            busy(true, `Ultimate Guitar is busy – retrying (${attempt}/3) …`);
            await new Promise((r) => setTimeout(r, 1500 * attempt));
          }
        }
        send({ type: "add_song", song, activate: $("#activateNow").checked });
        $("#url").value = "";
        toast(`Added “${song.title}”`, "info");
      } catch (e) {
        toast(e.message === "Failed to fetch" ? "Server not reachable – check your connection." : e.message);
      } finally {
        busy(false);
        btn.disabled = false;
      }
    };
    $("#url").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#addUrl").click(); });
    $("#addText").onclick = () => send({
      type: "add_text",
      title: $("#txtTitle").value, artist: $("#txtArtist").value,
      bpm: $("#txtBpm").value, text: $("#txtBody").value, activate: $("#activateNow").checked,
    });
    $("#playBtn").onclick = () => send({ type: latestState()?.playing ? "pause" : "play" });
    $("#stopBtn").onclick = () => send({ type: "stop" });
    $("#prevBtn").onclick = () => send({ type: "nudge", delta: -1 });
    $("#nextBtn").onclick = () => send({ type: "nudge", delta: 1 });
    $("#bpmDown").onclick = () => send({ type: "set_bpm", value: Math.round(latestState().bpm) - 1 });
    $("#bpmUp").onclick = () => send({ type: "set_bpm", value: Math.round(latestState().bpm) + 1 });
    $("#bpmInput").onchange = (e) => send({ type: "set_bpm", value: e.target.value });
    $("#bplInput").onchange = (e) => send({ type: "set_bpl", value: e.target.value });
    $("#bpbInput").onchange = (e) => send({ type: "set_bpb", value: e.target.value });
    const transposeBy = (d) => send({ type: "set_transpose", value: Math.max(-11, Math.min(11, (latestState().transpose || 0) + d)) });
    $("#trDown").onclick = () => transposeBy(-1);
    $("#trUp").onclick = () => transposeBy(1);
    $("#trVal").onclick = () => send({ type: "set_transpose", value: 0 });

    let taps = [];
    $("#tapBtn").onclick = () => {
      const t = performance.now();
      taps = taps.filter((x) => t - x < 3000);
      taps.push(t);
      if (taps.length >= 4) {
        const iv = (taps[taps.length - 1] - taps[0]) / (taps.length - 1);
        send({ type: "set_bpm", value: Math.round(60000 / iv) });
      }
      $("#tapBtn").textContent = `Tap (${taps.length})`;
    };

    // tap a line = every musician jumps there in sync
    sheet.addEventListener("click", (e) => {
      const node = e.target.closest("[data-u]");
      if (node) send({ type: "seek", unit: Number(node.dataset.u) });
    });

    // share links
    const mLink = musicianLink(BAND);
    const a = $("#musicianLink");
    a.textContent = a.href = mLink;
    if (window.qrcode) {
      const qr = window.qrcode(0, "M");
      qr.addData(mLink);
      qr.make();
      $("#qr").innerHTML = qr.createSvgTag({ cellSize: 5, margin: 2, scalable: true });
    }
    $("#copyLink").onclick = () => navigator.clipboard?.writeText(mLink).then(() => toast("Musician link copied", "info"));
    $("#deleteBand").onclick = () => {
      fatal = true; // we are leaving: don't treat the server's "band deleted" as an error
      deleteBand(BAND, KEY, band.name).finally(() => (fatal = false));
    };
    // rename the band for everyone (all admin browsers store the new name)
    const rename = () => {
      const name = $("#renameInput").value.trim();
      if (!name) return toast("Please enter a band name.");
      if (name !== band.name) send({ type: "rename", name });
    };
    $("#renameInput").value = band.name || "";
    $("#renameBtn").onclick = rename;
    $("#renameInput").onkeydown = (e) => { if (e.key === "Enter") rename(); };

    // the playback bar at the bottom can be hidden (remembered per browser)
    const setTransport = (show) => {
      document.body.classList.toggle("transport-hidden", !show);
      $("#transportToggle").textContent = show ? "▾" : "▴ Playback";
      $("#transportToggle").title = show ? "Hide playback bar" : "Show playback bar";
      store.set("transport", show);
    };
    setTransport(store.get("transport", true));
    $("#transportToggle").onclick = () => setTransport(document.body.classList.contains("transport-hidden"));

    $("#edCancel").onclick = () => ($("#editor").style.display = "none");

    $("#copyAdmin").onclick = () =>
      navigator.clipboard?.writeText(adminLink(BAND, KEY)).then(() => toast("Admin link copied – keep it secret!", "info"));
  }

  /** Admin page without band: list my bands + create a new one (entirely in this browser). */
  function initBandSetup() {
    $("#setup").style.display = "block";
    $("#app").style.display = "none";
    $("#serverInput").value = SERVER;
    const bands = store.get("bands", {});
    const list = $("#myBands");
    list.innerHTML = "";
    const entries = Object.values(bands);
    if (!entries.length) list.append(el("li", "muted", "No bands on this device yet."));
    for (const b of entries) {
      const li = el("li");
      const link = el("a", null, `${b.name} (${b.id})`);
      link.href = APP_BASE + "admin.html" + linkQuery(b.id);
      link.style.flex = "1";
      const del = el("button", "btn mini", "✕");
      del.title = "Delete band";
      del.onclick = () => deleteBand(b.id, b.key, b.name);
      li.append(link, del);
      list.append(li);
    }
    $("#createBand").onclick = async () => {
      SERVER = normServer($("#serverInput").value) || SERVER;
      store.set("server", SERVER);
      const name = $("#bandName").value.trim() || "My band";
      const key = randomKey();
      const id = await bandIdFor(key);
      const all = store.get("bands", {});
      all[id] = { id, name, key };
      store.set("bands", all);
      store.set("lib." + id, { name, songs: {}, order: [], current: null });
      location.href = adminLink(id, key);
    };
  }

  /**
   * Delete a band: the server drops the live session and disconnects all musicians, then the
   * band (songs, settings, admin key) is removed from this browser.
   */
  async function deleteBand(id, key, name) {
    const ok = confirm(
      `Delete the band "${name || id}"?\n\nAll its songs and the admin key are removed from this browser and ` +
      "every connected musician is disconnected. This cannot be undone.",
    );
    if (!ok) return;
    try {
      await api("/api/bands/delete", { method: "POST", body: JSON.stringify({ band: id, key }) });
    } catch (e) {
      if (!confirm(`The server could not be reached (${e.message}). Delete the band from this browser anyway?`)) return;
    }
    const all = store.get("bands", {});
    delete all[id];
    store.set("bands", all);
    localStorage.removeItem("bm.lib." + id);
    location.href = APP_BASE + "admin.html";
  }

  /** Musician page without band: join form. */
  function initJoin() {
    $("#join").style.display = "flex";
    $("#joinBtn").onclick = () => {
      const code = $("#joinCode").value.trim().toLowerCase();
      if (code) location.href = musicianLink(code);
    };
  }

  // ------------------------------------------------------------------ boot
  initCommonUI();
  if (ROLE === "admin") {
    if (!BAND || !KEY) {
      initBandSetup();
    } else {
      if (params.get("server")) store.set("server", SERVER);
      const all = store.get("bands", {});
      if (!all[BAND]) { all[BAND] = { id: BAND, name: localLib().name || BAND, key: KEY }; store.set("bands", all); }
      if (location.hash) history.replaceState(null, "", location.pathname + location.search); // hide key
      repairLibraryEntities();
      band.name = localLib().name;
      initAdminControls();
      renderSong(null);
      connect();
    }
  } else if (!BAND) {
    initJoin();
  } else {
    $("#startBtn").onclick = () => {
      initAudio();
      keepAwake();
      $("#start").style.display = "none";
      if (actx && clickOn) playClick(actx.currentTime + 0.05, true); // test click: "sound works"
    };
    renderSong(null);
    connect();
  }
  requestAnimationFrame(frame);
})();
