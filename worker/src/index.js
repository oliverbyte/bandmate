// Bandmate backend on Cloudflare Workers: one Durable Object ("room") per band.
//
// The server is a stateless relay. All persistent data (songs, tempo settings, band name, admin
// key) lives only in the admin's browser. The room keeps the running session in memory; if it
// is evicted, it asks a browser to re-send library + state ("resync"): the admin's browser is
// authoritative; musicians keep a copy of the library so the band can go on without the admin.
//
// Bands are created in the admin's browser: band id = base32(sha256(admin_key))[:10]. The server
// verifies an admin by re-hashing the key - no accounts, no storage. Musicians know the band id
// but cannot derive the admin key from it.
//
// Clock sync follows beatsync (github.com/freeman-jiang/beatsync):
//  * NTP over WebSocket: the client sends t0, the server stamps t1 (receive) and t2 (reply),
//    the client measures t3 -> offset = ((t1-t0)+(t2-t3))/2, rtt = (t3-t0)-(t2-t1).
//    Coded probe pairs and min-RTT selection happen in the client (web/app.js).
//  * Clients report their RTT and audio compensation; every control action is scheduled for a
//    server time in the future (max(400ms, 1.5*maxRTT+200ms), capped at 3s) -> "effective_at".
//  * Playback state is just an anchor (server time, beat, BPM); each client derives scroll
//    position and metronome clicks locally from its synced clock.

import { DurableObject } from "cloudflare:workers";
import { Session } from "./session.js";
import { SongError, buildSong, decodeSongText, fetchUg, songFromText } from "./ug.js";
import { bandIdFor } from "./bandid.js";

const BAND_RE = /^[a-z2-7]{10}$/;
const SONG_ID_RE = /^[A-Za-z0-9-]{1,64}$/;
const MAX_SONGS_PER_BAND = 300;
const MAX_SONG_BYTES = 400_000;
const MIN_SCHEDULE_MS = 400;
const CAP_SCHEDULE_MS = 3000;
const RTT_EMA_ALPHA = 0.2;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", ...CORS } });

async function isAdminKey(band, key) {
  return typeof key === "string" && key.length >= 16 && key.length <= 128 && (await bandIdFor(key)) === band;
}

// --------------------------------------------------------------------------- worker entry

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (url.pathname === "/" || url.pathname === "/api/health") {
      return json({ ok: true, service: "bandmate", time: Date.now() });
    }

    if (url.pathname === "/api/ug" && request.method === "POST") return fetchSongForAdmin(request);
    if (url.pathname === "/api/bands/delete" && request.method === "POST") return deleteBand(request, env);

    let band = url.searchParams.get("band") || "";
    const m = url.pathname.match(/^\/api\/bands\/([a-z2-7]{10})\/songs\/([A-Za-z0-9-]{1,64})$/);
    if (m) band = m[1];
    if (!BAND_RE.test(band)) return json({ detail: "Invalid band code." }, 400);

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return json({ detail: "Expected WebSocket." }, 426);
      const key = url.searchParams.get("key") || "";
      let role = "musician";
      if (key) {
        if (!(await isAdminKey(band, key))) return json({ detail: "Wrong admin key." }, 403);
        role = "admin";
      }
      const fwd = new URL(request.url);
      fwd.searchParams.delete("key");
      fwd.searchParams.set("role", role); // only the worker sets this, after verification
      return env.ROOMS.get(env.ROOMS.idFromName(band)).fetch(new Request(fwd, request));
    }
    if (m) return env.ROOMS.get(env.ROOMS.idFromName(band)).fetch(request);
    return json({ detail: "Not found." }, 404);
  },
};

/**
 * Fetch + parse a UG page in the stateless worker (admins only). Unlike a Durable Object, which
 * stays on one machine, each worker invocation can run on a different machine with a different
 * egress IP - so UG's per-IP rate limiting (HTTP 429) hurts much less.
 */
async function fetchSongForAdmin(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ detail: "Invalid request." }, 400);
  }
  if (!BAND_RE.test(String(body.band || "")) || !(await isAdminKey(body.band, body.key))) {
    return json({ detail: "Only band admins can add songs." }, 403);
  }
  try {
    return json(await fetchUg(body.url, { attempts: 2 })); // the browser retries with fresh invocations
  } catch (e) {
    if (!(e instanceof SongError)) console.error(e);
    return json({ detail: e instanceof SongError ? e.message : "Server error." }, 502);
  }
}

/** Admin deletes a band: the room forgets its session and disconnects everyone. */
async function deleteBand(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ detail: "Invalid request." }, 400);
  }
  if (!BAND_RE.test(String(body.band || "")) || !(await isAdminKey(body.band, body.key))) {
    return json({ detail: "Only the band admin can delete the band." }, 403);
  }
  const room = env.ROOMS.get(env.ROOMS.idFromName(body.band));
  await room.fetch("https://room/internal/delete", { method: "POST" }); // only reachable via the worker
  return json({ ok: true });
}

// --------------------------------------------------------------------------- band room

function num(value) {
  const f = Number(value);
  if (value === null || value === "" || !Number.isFinite(f)) throw new SongError("Invalid number.");
  return f;
}

function validSong(song) {
  if (!song || typeof song !== "object" || !SONG_ID_RE.test(String(song.id || ""))) return null;
  if (!Array.isArray(song.items) || !Number.isInteger(song.units) || song.units < 1) return null;
  if (JSON.stringify(song).length > MAX_SONG_BYTES) return null;
  decodeSongText(song); // songs imported before entity decoding was fixed
  song.title = String(song.title || "Untitled").slice(0, 120);
  song.artist = String(song.artist || "").slice(0, 120);
  return song;
}

export class BandRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.name = "";
    this.songs = new Map(); // insertion order = library order
    this.session = new Session();
    this.fresh = true; // library empty (new or evicted) -> ask the next browser for a resync
    this.adminSynced = false; // library not yet confirmed by the admin's browser
  }

  // -- helpers
  sockets(role) {
    return this.ctx.getWebSockets().filter((ws) => !role || ws.deserializeAttachment()?.role === role);
  }
  send(ws, msg) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* closed */
    }
  }
  broadcast(msg, role) {
    const data = JSON.stringify(msg);
    for (const ws of this.sockets(role)) {
      try {
        ws.send(data);
      } catch {
        /* closed */
      }
    }
  }
  summaries() {
    return [...this.songs.values()].map((s) => ({ id: s.id, title: s.title, artist: s.artist || "", v: s.edited || 0 }));
  }
  stateMsg(includeSong = false) {
    const msg = { type: "state", state: this.session.snapshot() };
    if (includeSong) msg.song = this.session.song;
    return msg;
  }
  scheduleAt() {
    let maxRtt = 0;
    let maxComp = 0;
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment() || {};
      maxRtt = Math.max(maxRtt, a.rtt || 0);
      maxComp = Math.max(maxComp, a.comp || 0);
    }
    const delay = Math.max(Math.min(Math.max(MIN_SCHEDULE_MS, maxRtt * 1.5 + 200), CAP_SCHEDULE_MS), Math.min(maxComp, 1000) + 200);
    return Date.now() + delay;
  }
  addSong(song) {
    if (!this.songs.has(song.id) && this.songs.size >= MAX_SONGS_PER_BAND) throw new SongError("Song library is full.");
    this.songs.set(song.id, song);
  }
  presence() {
    return { type: "presence", musicians: this.sockets("musician").length, admins: this.sockets("admin").length };
  }

  // -- HTTP + WebSocket accept
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/internal/delete") {
      this.broadcast({ type: "fatal", message: "This band was deleted by its admin." });
      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(4000, "band deleted");
        } catch {
          /* already closed */
        }
      }
      this.name = "";
      this.songs = new Map();
      this.session = new Session();
      this.fresh = true;
      this.adminSynced = false;
      return json({ ok: true });
    }
    const m = url.pathname.match(/^\/api\/bands\/[a-z2-7]{10}\/songs\/([A-Za-z0-9-]{1,64})$/);
    if (m) {
      const song = this.songs.get(m[1]);
      return song ? json(song) : json({ detail: "Song not found." }, 404);
    }

    const role = url.searchParams.get("role") === "admin" ? "admin" : "musician";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ role, rtt: 0, comp: 0 });
    this.send(server, { type: "hello", role, band: { name: this.name } });
    this.send(server, this.stateMsg(true));
    // The admin's library always wins; musicians fill in a fresh room when the admin is away.
    // (resync goes before "songs" so the admin browser doesn't mirror a musician's copy.)
    if (role === "admin" ? !this.adminSynced : this.fresh) this.send(server, { type: "resync" });
    this.send(server, { type: "songs", songs: this.summaries() });
    this.broadcast(this.presence());
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    const t1 = Date.now(); // NTP: server receive time
    let msg;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    const att = ws.deserializeAttachment() || { role: "musician" };

    if (msg.type === "ntp") {
      let changed = false;
      if (typeof msg.rtt === "number" && msg.rtt > 0 && msg.rtt < 10_000) {
        att.rtt = att.rtt ? att.rtt * (1 - RTT_EMA_ALPHA) + msg.rtt * RTT_EMA_ALPHA : msg.rtt;
        changed = true;
      }
      if (typeof msg.comp === "number" && msg.comp >= 0 && msg.comp < 10_000 && msg.comp !== att.comp) {
        att.comp = msg.comp;
        changed = true;
      }
      if (changed) ws.serializeAttachment(att);
      this.send(ws, { type: "ntp", t0: msg.t0, t1, t2: Date.now(), g: msg.g, i: msg.i });
      this.autoStop();
      return;
    }
    if (msg.type === "scroll" || msg.type === "follow") {
      this.handleScroll(ws, msg); // shared scrolling: allowed for every band member
      return;
    }
    // Musicians may pick the live song for everyone and restore a fresh room from their copy of
    // the library; everything else is admin-only.
    if (att.role !== "admin" && msg.type !== "select_song" && msg.type !== "sync") {
      this.send(ws, { type: "error", message: "Only the band admin can control playback." });
      return;
    }
    await this.handleAdmin(ws, msg, att.role);
  }

  /**
   * Shared manual scrolling. The first manual scroll switches everyone to manual mode (state
   * broadcast); further positions go out as lightweight "scroll" messages to everyone else.
   * "follow" switches everyone back to tempo auto-scroll from the shared position.
   */
  handleScroll(ws, msg) {
    const s = this.session;
    if (!s.song) return;
    const unit = Number(msg.unit);
    if (msg.type === "scroll") {
      if (!Number.isFinite(unit)) return;
      if (!s.scrollTo(unit)) {
        const data = JSON.stringify({ type: "scroll", unit: s.scroll_unit });
        for (const other of this.sockets()) {
          if (other === ws) continue;
          try {
            other.send(data);
          } catch {
            /* closed */
          }
        }
        return;
      }
      s.effective_at = Date.now();
    } else {
      if (!s.manual) return;
      if (Number.isFinite(unit)) s.scroll_unit = Math.max(0, Math.min(unit, s.song.units - 1));
      s.effective_at = this.scheduleAt();
      s.resumeAuto(s.effective_at);
    }
    s.rev++;
    this.broadcast(this.stateMsg());
  }

  async webSocketClose(ws, code) {
    try {
      ws.close(code, "bye");
    } catch {
      /* already closed */
    }
    this.broadcast(this.presence());
  }

  async webSocketError() {
    this.broadcast(this.presence());
  }

  /** Stop at the end of the song (checked on every NTP probe, i.e. every few seconds). */
  autoStop() {
    const s = this.session;
    const t = Date.now();
    if (s.playing && s.song && s.beatAt(t) >= s.endBeat() + s.beats_per_bar) {
      s.playing = false;
      s.anchor_beat = s.endBeat();
      s.anchor_time = s.effective_at = t;
      s.rev++;
      this.broadcast(this.stateMsg());
    }
  }

  // -- admin actions
  async handleAdmin(ws, msg, role = "admin") {
    const s = this.session;
    let songChanged = false;
    let libraryChanged = false;
    let at = this.scheduleAt();
    try {
      switch (msg.type) {
        case "sync": {
          // A browser restores band name + library (+ live state) into a room that lost its memory.
          const admin = role === "admin";
          if (!admin && !this.fresh) break; // late musician copy: the room already has a library
          const songs = (Array.isArray(msg.songs) ? msg.songs : []).map(validSong).filter(Boolean);
          if (admin && this.songs.size) {
            // Library was restored from a musician's copy: the admin's library replaces it.
            this.songs = new Map();
            libraryChanged = true;
          }
          for (const song of songs) {
            if (!this.songs.has(song.id) && this.songs.size < MAX_SONGS_PER_BAND) {
              this.addSong(song);
              libraryChanged = true;
            }
          }
          if (s.song) {
            const keep = this.songs.get(s.song.id);
            if (keep) {
              songChanged = keep !== s.song; // same song, admin's version (tempo, transpose)
              s.song = keep;
            } else {
              at = Date.now();
              s.load(null, at);
              songChanged = true;
            }
          }
          if (!s.song && this.songs.has(msg.current)) {
            at = Date.now();
            s.load(this.songs.get(msg.current), at);
            if (admin && msg.state && msg.state.song_id === msg.current) s.restore(s.song, msg.state);
            songChanged = true;
          }
          if (msg.name && (admin || !this.name)) this.name = String(msg.name).slice(0, 80);
          if (this.songs.size || admin) this.fresh = false;
          if (admin) this.adminSynced = true;
          this.broadcast({ type: "band", band: { name: this.name } });
          break;
        }
        case "add_song":
        case "add_url":
        case "add_text": {
          let song;
          if (msg.type === "add_song") {
            song = validSong(msg.song); // fetched via /api/ug by the admin's browser
            if (!song) throw new SongError("Invalid song data.");
          } else if (msg.type === "add_url") {
            this.send(ws, { type: "busy", message: "Fetching song from Ultimate Guitar …" });
            song = await fetchUg(msg.url, {
              onRetry: (n, ms) =>
                this.send(ws, { type: "busy", message: `Ultimate Guitar is busy – retrying in ${Math.round(ms / 1000)} s (${n}/3) …` }),
            });
          } else {
            song = await songFromText(String(msg.text || "").slice(0, 100_000), {
              title: String(msg.title || "My song").slice(0, 120),
              artist: String(msg.artist || "").slice(0, 120),
              bpm: msg.bpm === "" || msg.bpm == null ? null : num(msg.bpm),
            });
          }
          const old = this.songs.get(song.id);
          if (old) for (const k of ["bpm", "beats_per_line", "beats_per_bar", "transpose"]) if (k in old) song[k] = old[k];
          this.addSong(song);
          libraryChanged = true;
          this.broadcast({ type: "song_data", song }, "admin");
          if (msg.activate || !s.song) {
            at = Date.now();
            s.load(song, at);
            songChanged = true;
          }
          break;
        }
        case "edit_song": {
          // The admin edited a song's text in the browser: re-parse it, keep id, source and settings.
          const old = this.songs.get(String(msg.id));
          if (!old) throw new SongError("Song is not in this band's library.");
          const song = buildSong(String(msg.text || "").slice(0, 100_000), {
            id: old.id,
            title: String(msg.title || "").trim() || old.title,
            artist: String(msg.artist ?? old.artist).trim(),
            key: old.key,
            capo: old.capo,
            bpm: old.bpm,
            source: old.source,
          });
          for (const k of ["beats_per_line", "beats_per_bar", "transpose"]) if (k in old) song[k] = old[k];
          song.edited = Date.now(); // musicians re-download songs whose version changed
          this.songs.set(song.id, song); // same key: keeps the library order
          libraryChanged = true;
          this.broadcast({ type: "song_data", song }, "admin");
          if (s.song && s.song.id === song.id) {
            s.song = song;
            s.scroll_unit = Math.min(s.scroll_unit, song.units - 1);
            if (s.anchor_beat > s.endBeat()) s.anchor_beat = s.endBeat();
            songChanged = true;
          }
          break;
        }
        case "rename": {
          const name = String(msg.name || "").trim().slice(0, 80);
          if (!name) throw new SongError("Please enter a band name.");
          this.name = name;
          this.broadcast({ type: "band", band: { name } }); // every admin browser stores it
          break;
        }
        case "select_song": {
          const song = this.songs.get(String(msg.id));
          if (!song) throw new SongError("Song is not in this band's library.");
          at = Date.now();
          s.load(song, at);
          songChanged = true;
          break;
        }
        case "remove_song": {
          const id = String(msg.id);
          libraryChanged = this.songs.delete(id);
          if (s.song && s.song.id === id) {
            at = Date.now();
            s.load(null, at);
            songChanged = true;
          }
          break;
        }
        case "move_song": {
          const ids = [...this.songs.keys()];
          const i = ids.indexOf(String(msg.id));
          const j = i + (num(msg.dir) > 0 ? 1 : -1);
          if (i >= 0 && j >= 0 && j < ids.length) {
            [ids[i], ids[j]] = [ids[j], ids[i]];
            this.songs = new Map(ids.map((id) => [id, this.songs.get(id)]));
            libraryChanged = true;
          }
          break;
        }
        case "play":
          s.play(at);
          break;
        case "pause":
          s.pause(at);
          break;
        case "stop":
          s.pause(at);
          s.seekUnit(0, at);
          break;
        case "seek":
          s.seekUnit(num(msg.unit), at);
          break;
        case "nudge":
          s.needSong();
          s.nudge(num(msg.delta), at);
          break;
        case "set_bpm":
        case "set_bpl":
        case "set_bpb":
        case "set_transpose": {
          const song = s.needSong();
          const v = num(msg.value);
          if (msg.type === "set_bpm") s.setBpm(v, at);
          else if (msg.type === "set_bpl") s.setBeatsPerLine(v, at);
          else if (msg.type === "set_bpb") s.setBeatsPerBar(v);
          else s.setTranspose(v);
          // remember settings with the song (admin browsers mirror this from the state)
          Object.assign(song, {
            bpm: s.bpm,
            beats_per_line: s.beats_per_line,
            beats_per_bar: s.beats_per_bar,
            transpose: s.transpose,
          });
          break;
        }
        default:
          throw new SongError(`Unknown action: ${msg.type}`);
      }
    } catch (e) {
      if (!(e instanceof SongError)) console.error(e);
      this.send(ws, { type: "error", message: e instanceof SongError ? e.message : "Server error." });
      return;
    }

    s.effective_at = at;
    s.rev++;
    this.broadcast(this.stateMsg(songChanged));
    if (libraryChanged) this.broadcast({ type: "songs", songs: this.summaries() });
  }
}
