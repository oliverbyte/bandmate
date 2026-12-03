// Chord transposition (plain script: sets globalThis.BandmateTranspose; also loaded by the tests).
(() => {
  const SHARPS = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const FLATS = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"];
  const INDEX = {
    C: 0, "B#": 0, "C#": 1, Db: 1, D: 2, "D#": 3, Eb: 3, E: 4, Fb: 4, F: 5, "E#": 5,
    "F#": 6, Gb: 6, G: 7, "G#": 8, Ab: 8, A: 9, "A#": 10, Bb: 10, B: 11, Cb: 11,
  };
  // keys conventionally written with flats
  const FLAT_KEYS = new Set(["F", "Bb", "Eb", "Ab", "Db", "Dm", "Gm", "Cm", "Fm", "Bbm", "Ebm"]);
  const mod = (a, n) => ((a % n) + n) % n;

  function note(n, semitones, flats) {
    const i = INDEX[n];
    return i === undefined ? n : (flats ? FLATS : SHARPS)[mod(i + semitones, 12)];
  }

  /** Transpose a chord name: roots at the start, after "/" (bass) or "(" are shifted. */
  function chord(name, semitones, flats = false) {
    if (!semitones || !name) return name;
    return name.replace(/(^|\/|\()([A-G](?:#|b)?)/g, (_, pre, n) => pre + note(n, semitones, flats));
  }

  /** Does the target key read better with flats? Uses the song key, else the first chord. */
  function useFlats(key, semitones) {
    const m = /^([A-G](?:#|b)?)(m?)/.exec(key || "");
    if (!m) return false;
    return FLAT_KEYS.has(note(m[1], semitones, true) + m[2]);
  }

  /** Key name after transposing, e.g. ("A", 1) -> "Bb". */
  function key(name, semitones) {
    if (!name || !semitones) return name;
    return chord(name, semitones, useFlats(name, semitones));
  }

  /** Label for the transpose control, e.g. "+2 (B)" or "0". */
  function label(semitones, songKey) {
    if (!semitones) return "0";
    const k = key(songKey, semitones);
    return `${semitones > 0 ? "+" : ""}${semitones}${k ? ` (${k})` : ""}`;
  }

  globalThis.BandmateTranspose = { chord, key, useFlats, label };
})();
