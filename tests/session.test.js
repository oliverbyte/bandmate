import assert from "node:assert/strict";
import { test } from "node:test";
import { Session } from "../worker/src/session.js";

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test("count-in, tempo change, seek and pause keep the position consistent", () => {
  const t = 1_000_000;
  const s = new Session(t);
  s.load({ id: "x", units: 2, bpm: 120, beats_per_line: 4 }, t);
  s.play(t);
  near(s.anchor_time, t + 2000); // one bar count-in at 120 BPM
  near(s.beatAt(t + 1000), 0); // counting in
  near(s.beatAt(t + 3000), 2);
  s.setBpm(60, t + 3000); // tempo change keeps the position
  near(s.beatAt(t + 3000), 2);
  near(s.beatAt(t + 4000), 3);
  s.seekUnit(1, t + 5000);
  near(s.beatAt(t + 5000), 4);
  s.pause(t + 6000);
  near(s.beatAt(t + 99999), 5);
});

test("transpose is part of the state, clamped and loaded per song", () => {
  const s = new Session(0);
  s.load({ id: "x", units: 2, transpose: 3 }, 0);
  assert.equal(s.snapshot().transpose, 3);
  s.setTranspose(14);
  assert.equal(s.transpose, 11);
  s.setTranspose(-2.4);
  assert.equal(s.transpose, -2);
  s.load({ id: "y", units: 2 }, 0);
  assert.equal(s.transpose, 0);
});

test("shared manual scrolling and resuming auto-scroll from the scrolled line", () => {
  const t = 1_000_000;
  const s = new Session(t);
  s.load({ id: "x", units: 10, bpm: 60, beats_per_line: 4 }, t);
  s.play(t);
  assert.equal(s.scrollTo(3.5), true); // first manual scroll switches everyone to manual
  assert.equal(s.scrollTo(4.25), false); // further positions just update
  assert.equal(s.snapshot().manual, true);
  s.resumeAuto(t + 10_000);
  assert.equal(s.manual, false);
  near(s.beatAt(t + 10_000), 17); // 4.25 lines * 4 beats
  near(s.beatAt(t + 11_000), 18);
  s.scrollTo(99);
  near(s.scroll_unit, 9); // clamped to the last line
  s.seekUnit(2, t + 12_000); // admin tap on a line -> auto mode again
  assert.equal(s.manual, false);
});
