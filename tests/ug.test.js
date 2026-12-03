import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalUrl, isAllowedUrl, parseSheet, parseUgHtml, songFromText } from "../worker/src/ug.js";

const UG_SAMPLE = `Capo II

[Intro]
[ch]G[/ch]  [ch]Am[/ch]  [ch]C[/ch]  [ch]G[/ch] ,

[Verse 1]
[tab][ch]G[/ch]
  First line of the verse[/tab]
[tab]   [ch]C[/ch]               [ch]G[/ch]
Of hope for a destination[/tab]
e|---0---|
B|---1---|

[Chorus]
Just a lyric line without chords
`;

test("parses UG markup into timed blocks", () => {
  const { items, units } = parseSheet(UG_SAMPLE);
  assert.equal(items[0].t, "text");
  assert.equal(items[0].u, undefined); // "Capo II" is a note, not timed
  assert.ok(items.some((i) => i.t === "section" && i.text === "Intro"));
  const pairs = items.filter((i) => i.t === "pair");
  assert.deepEqual(pairs[0].chunks[0], { c: "G", l: "  First line of the verse" });
  assert.deepEqual(pairs[1].chunks, [
    { c: "", l: "Of " },
    { c: "C", l: "hope for a desti" },
    { c: "G", l: "nation" },
  ]);
  const tab = items.find((i) => i.t === "tab");
  assert.equal(tab.lines.length, 2);
  assert.equal(tab.u, undefined); // tabs are shown, not timed
  assert.equal(units, 4); // intro chords, 2 pairs, chorus text
  assert.deepEqual(items.filter((i) => "u" in i).map((i) => i.u), [0, 1, 2, 3]);
  assert.deepEqual(items.at(-1), { t: "text", text: "Just a lyric line without chords", u: 3 });
});

test("parses pasted plain text", async () => {
  const song = await songFromText("[Verse]\nG        Am7/E\nHello there world\nF#m  Bb\n", { title: "T", bpm: 90 });
  assert.equal(song.items[1].t, "pair");
  assert.deepEqual(song.items[1].chunks.map((c) => c.c), ["G", "Am7/E"]);
  assert.equal(song.items[2].t, "chords");
  assert.equal(song.units, 2);
  assert.equal(song.bpm, 90);
  assert.match(song.id, /^txt-[0-9a-f]{10}$/);
});

test("reads the embedded UG store", async () => {
  const store = { store: { page: { data: {
    tab: { id: 349210, song_name: "Whats Up", artist_name: "4 Non Blondes", tonality_name: "A" },
    tab_view: { wiki_tab: { content: UG_SAMPLE }, meta: { capo: 2 }, strummings: [{ bpm: 67 }] },
  } } } };
  const page = `<div class="js-store" data-content="${JSON.stringify(store).replaceAll('"', "&quot;")}"></div>`;
  const song = await parseUgHtml(page, "https://tabs.ultimate-guitar.com/tab/x");
  assert.equal(song.id, "ug-349210");
  assert.deepEqual([song.title, song.artist, song.bpm, song.capo, song.key], ["Whats Up", "4 Non Blondes", 67, 2, "A"]);
});

test("only allows ultimate-guitar.com", () => {
  assert.equal(isAllowedUrl("https://tabs.ultimate-guitar.com/tab/4-non-blondes/whats-up-chords-349210"), true);
  assert.equal(isAllowedUrl("https://ultimate-guitar.com/x"), true);
  assert.equal(isAllowedUrl("https://evil.com/?ultimate-guitar.com"), false);
  assert.equal(isAllowedUrl("https://ultimate-guitar.com.evil.com/"), false);
  assert.equal(isAllowedUrl("file:///etc/passwd"), false);
});

test("strips tracking parameters from UG links", () => {
  assert.equal(
    canonicalUrl("https://tabs.ultimate-guitar.com/tab/creedence-clearwater-revival/have-you-ever-seen-the-rain-chords-56479?_gl=1*ed5w2z*_up*MQ..#x"),
    "https://tabs.ultimate-guitar.com/tab/creedence-clearwater-revival/have-you-ever-seen-the-rain-chords-56479",
  );
});
