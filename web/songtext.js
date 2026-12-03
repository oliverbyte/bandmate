// Song -> editable plain text ("chords above lyrics"), the inverse of the sheet parser in
// worker/src/ug.js. Plain script: sets globalThis.BandmateSongText; also loaded by the tests.
(() => {
  /** Chord line + lyric line for a pair of (chord, lyric chunk). Pads the lyric where chords would collide. */
  function pairLines(chunks) {
    let chords = "";
    let lyric = "";
    for (const { c, l } of chunks) {
      if (c) {
        // a chord starts where its lyric chunk starts, but at least one space after the previous chord
        const col = Math.max(lyric.length, chords ? chords.length + 1 : 0);
        lyric = lyric.padEnd(col);
        chords = chords.padEnd(col) + c;
      }
      lyric += l || "";
    }
    return [chords, lyric.trimEnd()];
  }

  function toText(song) {
    const out = [];
    for (const it of song.items || []) {
      switch (it.t) {
        case "blank": out.push(""); break;
        case "section": out.push(`[${it.text}]`); break;
        case "tab": out.push(...it.lines); break;
        case "chords": out.push(it.segs.map((s) => (s.c !== undefined ? s.c : s.s)).join("").trimEnd()); break;
        case "pair": out.push(...pairLines(it.chunks)); break;
        default: out.push(it.text || "");
      }
    }
    return out.join("\n");
  }

  globalThis.BandmateSongText = { toText };
})();
