// Playback state of one band. beat(t) = anchor_beat + (t - anchor_time) * bpm / 60000.
// All actions take an execution time `at` (server time in ms, usually in the future).

import { SongError } from "./ug.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export class Session {
  constructor(now = Date.now()) {
    this.song = null;
    this.playing = false;
    this.anchor_time = now;
    this.anchor_beat = 0;
    this.bpm = 100;
    this.beats_per_line = 8;
    this.beats_per_bar = 4;
    this.transpose = 0; // semitones, applied to all chords on every device
    // Shared manual scrolling: once anyone scrolls by hand, tempo auto-scroll is off for everyone
    // and all devices show `scroll_unit` (line index + fraction) until someone resumes auto-scroll.
    this.manual = false;
    this.scroll_unit = 0;
    this.effective_at = now;
    this.rev = 0;
  }

  beatAt(t) {
    if (!this.playing || t <= this.anchor_time) return this.anchor_beat; // paused or counting in
    return this.anchor_beat + ((t - this.anchor_time) * this.bpm) / 60000;
  }

  endBeat() {
    return (this.song ? this.song.units : 0) * this.beats_per_line;
  }

  needSong() {
    if (!this.song) throw new SongError("No song is live yet.");
    return this.song;
  }

  snapshot() {
    return {
      song_id: this.song ? this.song.id : null,
      units: this.song ? this.song.units : 0,
      playing: this.playing,
      anchor_time: this.anchor_time,
      anchor_beat: this.anchor_beat,
      bpm: this.bpm,
      beats_per_line: this.beats_per_line,
      beats_per_bar: this.beats_per_bar,
      transpose: this.transpose,
      manual: this.manual,
      scroll_unit: this.scroll_unit,
      effective_at: this.effective_at,
      rev: this.rev,
    };
  }

  /** Restore a snapshot (e.g. sent by the admin browser after the server lost its memory). */
  restore(song, snap) {
    this.song = song;
    for (const k of ["playing", "anchor_time", "anchor_beat", "bpm", "beats_per_line", "beats_per_bar", "transpose", "manual", "scroll_unit"]) {
      if (snap[k] !== undefined) this[k] = snap[k];
    }
  }

  load(song, at) {
    this.song = song;
    this.playing = false;
    this.anchor_beat = 0;
    this.anchor_time = at;
    const s = song || {};
    this.bpm = Number(s.bpm) || 100;
    this.beats_per_line = Number(s.beats_per_line) || 8;
    this.beats_per_bar = Number(s.beats_per_bar) || 4;
    this.transpose = Number(s.transpose) || 0;
    this.manual = false;
    this.scroll_unit = 0;
  }

  play(at) {
    this.needSong();
    if (this.playing) return;
    if (this.manual) this.resumeAuto(at);
    if (this.anchor_beat >= this.endBeat()) this.anchor_beat = 0;
    this.anchor_beat = Math.round(this.anchor_beat);
    this.anchor_time = at + (this.beats_per_bar * 60000) / this.bpm; // one bar count-in
    this.playing = true;
  }

  pause(at) {
    if (!this.playing) return;
    this.anchor_beat = this.beatAt(at);
    this.anchor_time = at;
    this.playing = false;
  }

  seekUnit(unit, at) {
    const song = this.needSong();
    this.manual = false;
    this.anchor_beat = clamp(unit, 0, song.units - 1) * this.beats_per_line;
    this.anchor_time = at; // continues right from `at` (no count-in)
  }

  /** Someone scrolls by hand: returns true if this switched everyone into manual mode. */
  scrollTo(unit) {
    const song = this.needSong();
    this.scroll_unit = clamp(unit, 0, song.units - 1);
    if (this.manual) return false;
    this.manual = true;
    return true;
  }

  /** Back to tempo auto-scroll, continuing from the line everyone scrolled to. */
  resumeAuto(at) {
    if (!this.manual) return;
    this.manual = false;
    this.anchor_beat = this.scroll_unit * this.beats_per_line;
    this.anchor_time = at;
  }

  nudge(delta, at) {
    this.seekUnit(this.beatAt(at) / this.beats_per_line + delta, at);
  }

  setBpm(bpm, at) {
    bpm = clamp(bpm, 20, 300);
    if (this.playing && at < this.anchor_time) {
      this.anchor_time = at + ((this.anchor_time - at) * this.bpm) / bpm; // still counting in
    } else {
      this.anchor_beat = this.beatAt(at);
      this.anchor_time = at;
    }
    this.bpm = bpm;
  }

  setBeatsPerLine(bpl, at) {
    bpl = clamp(bpl, 1, 64);
    const unit = this.beatAt(at) / this.beats_per_line;
    if (!(this.playing && at < this.anchor_time)) this.anchor_time = at;
    this.anchor_beat = unit * bpl;
    this.beats_per_line = bpl;
  }

  setBeatsPerBar(bpb) {
    this.beats_per_bar = Math.round(clamp(bpb, 1, 16));
  }

  setTranspose(semitones) {
    this.transpose = Math.round(clamp(semitones, -11, 11));
  }
}
