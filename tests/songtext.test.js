import assert from "node:assert/strict";
import { test } from "node:test";
import "../web/songtext.js";
import { parseSheet } from "../worker/src/ug.js";

const { toText } = globalThis.BandmateSongText;

const UG = `[Intro]
[ch]G[/ch]  [ch]Am[/ch]  [ch]C[/ch]  [ch]G[/ch]

[Verse 1]
      [ch]G[/ch]                       [ch]Am[/ch]
Twenty-five years and my life is still
       [ch]C[/ch]                          [ch]G[/ch]
Trying to get up that great big hill of hope
[tab]e|---3---2---|
B|---0---1---|[/tab]
Hey [ch]D[/ch]yeah [ch]Em7[/ch]yeah

[Chorus]
Just words without chords`;

test("song -> text -> song gives the same sheet", () => {
  const { items } = parseSheet(UG);
  const text = toText({ items });
  assert.deepEqual(parseSheet(text).items, items);
  assert.ok(text.includes("      G                       Am\nTwenty-five years and my life is still"), text);
});

test("chords that would collide get a gap", () => {
  const items = [{ t: "pair", chunks: [{ c: "Cmaj7", l: "a" }, { c: "G", l: "b" }], u: 0 }];
  const text = toText({ items });
  assert.equal(text, "Cmaj7 G\na     b");
  assert.deepEqual(parseSheet(text).items[0].chunks.map((c) => c.c), ["Cmaj7", "G"]);
});
