import assert from "node:assert/strict";
import { test } from "node:test";
import "../web/transpose.js";

const T = globalThis.BandmateTranspose;

test("transposes roots, bass notes and keeps chord qualities", () => {
  assert.equal(T.chord("G", 2), "A");
  assert.equal(T.chord("Am7", 2), "Bm7");
  assert.equal(T.chord("D/F#", 2), "E/G#");
  assert.equal(T.chord("Cmaj7b5", 1), "C#maj7b5");
  assert.equal(T.chord("Bb", 2), "C");
  assert.equal(T.chord("(G)", -2), "(F)");
  assert.equal(T.chord("E", -5), "B");
  assert.equal(T.chord("Am", 0), "Am");
});

test("picks flats for flat keys", () => {
  assert.equal(T.useFlats("A", 1), true); // A -> Bb
  assert.equal(T.chord("A", 1, true), "Bb");
  assert.equal(T.useFlats("G", 2), false); // G -> A
  assert.equal(T.key("A", 1), "Bb");
  assert.equal(T.key("Em", -2), "Dm");
  assert.equal(T.key("C", 6), "F#");
  assert.equal(T.label(0, "A"), "0");
  assert.equal(T.label(2, "C"), "+2 (D)");
  assert.equal(T.label(-1, null), "-1");
});
