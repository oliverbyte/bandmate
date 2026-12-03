// Fetch Ultimate Guitar pages and parse chord sheets into a render-friendly structure.
//
// Result (song):
//   {id, title, artist, key, capo, bpm, beats_per_line, beats_per_bar, source, units, items: [...]}
//
// `items` are line blocks. Blocks with `u` (unit index) are "timed": auto-scroll spends
// `beats_per_line` beats on each unit. Tabs and notes are shown but not timed.

export class SongError extends Error {}

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const ALLOWED_HOSTS = ["ultimate-guitar.com"];

const CH_RE = /\[ch\](.*?)\[\/ch\]/g;
const TABTAG_RE = /\[\/?tab\]/g;
const SECTION_RE = /^\s*\[([^[\]]{1,40})\]\s*$/;
const TABLINE_RE = /^\s*[A-Ga-g][#b]?\s*\|.*-/; // e|---3---|
const CHORD_RE =
  /^\(?[A-G][#b]?(?:maj|min|dim|aug|sus|add|m|M|\+|°|ø)*\d*(?:(?:add|sus|maj|b|#|\+|-)?\d+)*(?:\/[A-G][#b]?)?\)?$/;
const FILLER_RE = /^(?:[|/\\,.:\-–*~()%]+|\(?[xX]\d+\)?|\d+[xX]|N\.?C\.?)$/;
const HAS_LETTER_RE = /\p{L}/u;

// --------------------------------------------------------------------------- parsing

/** Detect chord lines without [ch] markup (e.g. pasted plain text). */
function plainChordLine(line) {
  const tokens = [...line.matchAll(/\S+/g)];
  if (!tokens.length || !tokens.some((t) => CHORD_RE.test(t[0]))) return null;
  if (!tokens.every((t) => CHORD_RE.test(t[0]) || FILLER_RE.test(t[0]))) return null;
  const segs = [];
  const pos = [];
  let last = 0;
  for (const t of tokens) {
    if (!CHORD_RE.test(t[0])) continue;
    if (t.index > last) segs.push({ s: line.slice(last, t.index) });
    segs.push({ c: t[0] });
    pos.push([t.index, t[0]]);
    last = t.index + t[0].length;
  }
  if (last < line.length) segs.push({ s: line.slice(last) });
  return { k: "chords", segs, pos };
}

function classify(raw) {
  const line = raw.replace(TABTAG_RE, "").trimEnd();
  if (!line.trim()) return { k: "blank" };

  if (!line.includes("[ch]")) {
    const m = line.match(SECTION_RE);
    if (m) return { k: "section", text: m[1].trim() };
    if (TABLINE_RE.test(line)) return { k: "tab", text: line };
    return plainChordLine(line) || { k: "text", text: line };
  }

  // Line with [ch] markup: a pure chord line, or chords inline within lyrics?
  const segs = [];
  const pos = [];
  const rest = [];
  let col = 0;
  let last = 0;
  for (const m of line.matchAll(CH_RE)) {
    if (m.index > last) {
      const s = line.slice(last, m.index);
      segs.push({ s });
      rest.push(s);
      col += s.length;
    }
    const name = m[1].trim();
    segs.push({ c: name });
    pos.push([col, name]);
    col += m[1].length;
    last = m.index + m[0].length;
  }
  if (last < line.length) {
    segs.push({ s: line.slice(last) });
    rest.push(line.slice(last));
  }
  const leftover = rest.join(" ").split(/\s+/).filter(Boolean);
  if (leftover.every((t) => FILLER_RE.test(t))) return { k: "chords", segs, pos };

  let lyric = "";
  const inlinePos = [];
  last = 0;
  for (const m of line.matchAll(CH_RE)) {
    lyric += line.slice(last, m.index);
    inlinePos.push([lyric.length, m[1].trim()]);
    last = m.index + m[0].length;
  }
  lyric += line.slice(last);
  return { k: "inline", lyric, pos: inlinePos };
}

/** Split a lyric line at chord columns into (chord, text) chunks. */
function chunks(pos, lyric) {
  pos = [...pos].sort((a, b) => a[0] - b[0]);
  const out = [];
  if (pos[0][0] > 0 && lyric.slice(0, pos[0][0])) out.push({ c: "", l: lyric.slice(0, pos[0][0]) });
  pos.forEach(([p, name], i) => {
    const end = i + 1 < pos.length ? pos[i + 1][0] : Math.max(lyric.length, p);
    out.push({ c: name, l: lyric.slice(p, end) });
  });
  return out;
}

/** Lines -> blocks. Chord/lyric lines are timed (`u`); tabs and notes are display-only. */
export function parseSheet(content) {
  const lines = content.replace(/\r\n?/g, "\n").split("\n").map(classify);
  const items = [];
  const sections = [[]]; // blocks per section (for the text heuristic)
  // timed: true = always, null = only inside lyric sections, false = never
  const add = (item, timed) => {
    item._timed = timed;
    items.push(item);
    sections[sections.length - 1].push(item);
  };

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    switch (ln.k) {
      case "blank":
        if (items.length && items[items.length - 1].t !== "blank") items.push({ t: "blank" });
        break;
      case "section":
        sections.push([]);
        add({ t: "section", text: ln.text }, false);
        break;
      case "tab": {
        const block = [ln.text];
        while (i + 1 < lines.length && lines[i + 1].k === "tab") block.push(lines[++i].text);
        add({ t: "tab", lines: block }, false);
        break;
      }
      case "chords": {
        const nxt = lines[i + 1];
        if (nxt && nxt.k === "text" && HAS_LETTER_RE.test(nxt.text)) {
          add({ t: "pair", chunks: chunks(ln.pos, nxt.text), _lyric: true }, true);
          i++;
        } else {
          add({ t: "chords", segs: ln.segs }, true);
        }
        break;
      }
      case "inline":
        add({ t: "pair", chunks: chunks(ln.pos, ln.lyric), _lyric: true }, true);
        break;
      default:
        add({ t: "text", text: ln.text }, null);
    }
  }

  // Plain text counts as a lyric line only in sections with lyrics or pure-text sections
  // (otherwise it's a note like "Capo II" in the preamble or a legend under intro tabs).
  sections.forEach((sec, idx) => {
    const hasMusic = sec.some((it) => it.t === "chords" || it.t === "tab");
    const lyrical = sec.some((it) => it._lyric) || (idx > 0 && !hasMusic);
    for (const it of sec) if (it._timed === null) it._timed = lyrical && HAS_LETTER_RE.test(it.text);
  });

  let units = 0;
  for (const it of items) {
    if (it._timed) it.u = units++;
    delete it._timed;
    delete it._lyric;
  }
  while (items.length && items[items.length - 1].t === "blank") items.pop();
  return { items, units };
}

export function buildSong(content, { id, title, artist, key = null, capo = null, bpm = null, source = null }) {
  const { items, units } = parseSheet(content);
  if (!units) throw new SongError("No chord or lyric lines found.");
  return {
    id,
    title: (title || "Untitled").trim().slice(0, 120),
    artist: (artist || "").trim().slice(0, 120),
    key: key || null,
    capo: capo || null,
    bpm: bpm ? Math.round(Number(bpm)) : 100,
    beats_per_line: 8,
    beats_per_bar: 4,
    source,
    units,
    items,
  };
}

async function shortHash(text) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-1", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 10);
}

export async function songFromText(text, { title, artist = "", bpm = null }) {
  if (!text.trim()) throw new SongError("Please paste lyrics with chords.");
  return buildSong(text, { id: "txt-" + (await shortHash(`${title}\n${text}`)), title, artist, bpm });
}

// --------------------------------------------------------------------------- fetching

export function isAllowedUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  return (u.protocol === "https:" || u.protocol === "http:") && ALLOWED_HOSTS.some((h) => host === h || host.endsWith("." + h));
}

// Named HTML entities. UG stores lyrics with entities such as "Attit&uuml;de" or "geht&rsquo;s".
const ENTITIES = { quot: '"', amp: "&", lt: "<", gt: ">", apos: "'" };
// Latin-1 block U+00A0..U+00FF in code point order (umlauts, accents, ß, …)
"nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
  .split(" ")
  .forEach((name, i) => (ENTITIES[name] = String.fromCharCode(0xa0 + i)));
Object.assign(ENTITIES, {
  OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", Yuml: "Ÿ", circ: "ˆ", tilde: "˜",
  ensp: " ", emsp: " ", thinsp: " ", ndash: "–", mdash: "—", lsquo: "‘", rsquo: "’", sbquo: "‚",
  ldquo: "“", rdquo: "”", bdquo: "„", dagger: "†", bull: "•", hellip: "…", prime: "′", Prime: "″",
  lsaquo: "‹", rsaquo: "›", euro: "€", trade: "™", sharp: "♯", flat: "♭", natural: "♮",
});

/** Decode HTML entities (named and numeric). Unknown names are left as they are. */
export function decodeEntities(s) {
  if (typeof s !== "string" || !s.includes("&")) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (all, e) => {
    if (e[0] === "#") {
      const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : all;
    }
    return ENTITIES[e] ?? all;
  });
}

/** Decode entities in every string of a stored song (repairs songs imported before the fix). */
export function decodeSongText(song) {
  const walk = (v, k) => {
    if (typeof v === "string") return k === "id" || k === "source" ? v : decodeEntities(v);
    if (Array.isArray(v)) return v.map((x) => walk(x));
    if (v && typeof v === "object") {
      for (const key of Object.keys(v)) v[key] = walk(v[key], key);
    }
    return v;
  };
  return walk(song);
}

export async function parseUgHtml(page, url) {
  const m = page.match(/class="js-store"\s+data-content="([^"]*)"/);
  if (!m) throw new SongError("Page contains no song data (bot protection?). Paste the text instead.");
  let pdata;
  try {
    pdata = JSON.parse(decodeEntities(m[1])).store.page.data;
  } catch {
    throw new SongError("Song data on the page is unreadable.");
  }
  const tab = pdata.tab || {};
  const view = pdata.tab_view || {};
  const content = view.wiki_tab && view.wiki_tab.content;
  if (!content) throw new SongError("No chord content found (Pro/Official tabs are not supported).");
  const meta = view.meta && !Array.isArray(view.meta) ? view.meta : {};
  const strum = (view.strummings || []).find((s) => s && s.bpm);
  // The JSON strings still contain entities ("Attit&uuml;de"). Decode before parsing so chord
  // columns line up with the visible characters.
  return buildSong(decodeEntities(content), {
    id: tab.id ? `ug-${tab.id}` : "ug-" + (await shortHash(url)),
    title: decodeEntities(tab.song_name),
    artist: decodeEntities(tab.artist_name),
    key: tab.tonality_name || meta.tonality,
    capo: meta.capo,
    bpm: strum ? strum.bpm : null,
    source: url,
  });
}

/** Drop tracking parameters (?_gl=…, #…) – the song page is identified by its path. */
export function canonicalUrl(url) {
  const u = new URL(url);
  return `https://${u.hostname.toLowerCase()}${u.pathname}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Fetch and parse a UG chord page. UG sometimes rate-limits requests from Cloudflare's network
 * (HTTP 429), so 429/503 are retried with backoff. `onRetry(attempt, waitMs)` reports progress.
 */
export async function fetchUg(url, { onRetry = () => {}, attempts = 4 } = {}) {
  url = String(url || "").trim();
  if (!isAllowedUrl(url)) throw new SongError("Please provide a link from tabs.ultimate-guitar.com.");
  url = canonicalUrl(url);
  const headers = {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/xhtml+xml",
    "Accept-Language": "en-US,en;q=0.9",
  };
  let resp;
  for (let attempt = 1; ; attempt++) {
    let target = url;
    try {
      for (let hop = 0; hop < 5; hop++) {
        resp = await fetch(target, { headers, redirect: "manual" });
        if (resp.status < 300 || resp.status >= 400) break;
        target = new URL(resp.headers.get("location") || "", target).toString();
        if (!isAllowedUrl(target)) throw new SongError("Redirect to a foreign site rejected.");
      }
    } catch (e) {
      if (e instanceof SongError) throw e;
      throw new SongError(`Download failed: ${e.message}`);
    }
    console.log(JSON.stringify({ ug: resp.status, attempt, url, retryAfter: resp.headers.get("retry-after"),
      mitigated: resp.headers.get("cf-mitigated"), ray: resp.headers.get("cf-ray") }));
    if ((resp.status !== 429 && resp.status !== 503) || attempt >= attempts) break;
    const retryAfter = Number(resp.headers.get("retry-after"));
    const waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1500 * attempt, 8000);
    onRetry(attempt, waitMs);
    await sleep(waitMs);
  }
  if (resp.status === 429) {
    throw new SongError("Ultimate Guitar is rate-limiting right now (HTTP 429). Try again in a minute, or paste the text.");
  }
  if (resp.status !== 200) throw new SongError(`Ultimate Guitar responded with HTTP ${resp.status}.`);
  return parseUgHtml(await resp.text(), url);
}
