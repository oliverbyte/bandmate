# 🎸 Bandmate

Sing-along / jam session tool for bands: the band admin picks a song from Ultimate Guitar and hits
play. Every musician opens a link on their phone and sees lyrics and chords scroll along in the
right tempo, with a count-in and a metronome click, in sync on every device.

* **Website:** https://oliverbyte.github.io/bandmate/ (landing page, screenshots, getting started)
* **Web app:** https://oliverbyte.github.io/bandmate/app/admin.html (GitHub Pages, static)
* **Relay backend:** Cloudflare Worker + one Durable Object per band (free tier)
* **No accounts, no database:** all persistent data stays in the admin's browser

## How to use

### As band admin
1. Open https://oliverbyte.github.io/bandmate/admin.html and create a band. A secret admin key is
   generated in your browser and stored there.
2. Open ☰, paste an Ultimate Guitar link, e.g.
   `https://tabs.ultimate-guitar.com/tab/4-non-blondes/whats-up-chords-349210`, then press **Add song**.
   Title, key, capo and tempo are imported. Add as many songs as you like: they form your band's library.
3. Share the **musician link** or the QR code with your band.
4. Tap a song in the library to make it live for everyone, then press ▶. Everyone gets a one-bar
   count-in.
5. Use ⏮ / −1 / +1 / tempo −+ / Tap tempo. If the band drifts, **tap the line you are at**: every
   device jumps there in sync.
6. *Beats per line* sets how long each lyric line stays (default 8 = two 4/4 bars).
7. *Transpose* (☰ → Timing) shifts all chords for everyone in semitones. Slash chords are included,
   and sharps or flats are chosen to suit the new key. Tap the value to reset.
   Tempo and transpose settings are stored per song.

Use **Copy admin link** to control the band from another device. The library is copied over from
the running session.

* ✎ next to a song opens it in an editor as plain "chords above lyrics" text (title and artist
  too). Fix lyrics, move chords, add sections with `[Verse]`, then **Save**: the song is updated
  for everyone, and its tempo and transpose settings are kept.
* ☰ → *Band* → **Rename** changes the band name for everyone. Every admin browser stores the new
  name, so it also shows up under **All my bands** (`admin.html`).
* The playback bar at the bottom can be hidden with **▾** and brought back with **▴ Playback**.
* The metronome click is on by default for the admin and off for musicians (🔊/🔇 toggles it).

### As musician
* Open the link from your admin and tap **Join the session**. This also unlocks the click sound.
* ☰ shows the band's songs. **Tap one to make it the live song for everyone** (you are asked to
  confirm while the band is playing). 👁 shows a song only on your phone while the live song keeps
  running; **Back to live** returns. Adding, deleting and playback stay with the admin.
* Your phone keeps a copy of the band's songs. If the admin is offline and the session server has
  forgotten the band (e.g. after everyone left), the first musician to join restores the library,
  so the band can still pick songs and scroll together.
* 🔊/🔇 toggles the click. It is off by default for musicians. *Aa* sets the font size and a click offset, e.g. for Bluetooth latency.
* **Scrolling by hand scrolls for the whole band.** Tempo auto-scroll stops for everyone and every
  device follows the person scrolling, by line, so it works across screen sizes. Anyone can tap
  the small **▶ Auto-scroll** pill at the bottom to resume tempo scrolling from that line. An admin tap on a line,
  play or a new song also switches back to auto-scroll.

## Architecture

```
GitHub Pages (web/)                       Cloudflare Worker (worker/)
 admin.html ──WebSocket──┐                 ┌─ Durable Object "BandRoom" per band
 index.html ──WebSocket──┴──► /ws?band=… ──┤   session in memory, server clock,
                                           │   fetches Ultimate Guitar pages
                                           └─ /api/bands/<band>/songs/<id> (preview)
```

* **Data:** songs, tempo settings, band name and admin key live only in the admin's
  `localStorage`; musicians' browsers keep a copy of the songs. A Durable Object keeps only the
  running session in memory. If it is evicted, it asks the next browser to re-upload library and
  state: a musician's copy fills in while the admin is away, and the admin's library replaces it
  as soon as the admin connects again.
* **Bands and keys:** band id = `base32(sha256(adminKey))[:10]`. The worker checks admin rights by
  re-hashing the key, so it needs no storage. Musicians know the band id but cannot derive the key.
* **Ultimate Guitar:** browsers can't fetch UG pages (CORS), so the worker fetches them and parses
  the embedded page data. You can also paste plain "chords above lyrics" text.

### Clock sync (after [beatsync](https://github.com/freeman-jiang/beatsync))
* NTP over WebSocket: `offset = ((t1−t0)+(t2−t3))/2`, `rtt = (t3−t0)−(t2−t1)`.
* Coded probe pairs (Huygens): two probes sent 25 ms apart. A pair is dropped if the server saw a
  different gap (±5 ms), which filters out queueing, TCP head-of-line blocking and GC pauses.
* The client probes every 50 ms until it has 16 measurements, then every 2.5 s. It reconnects if
  a probe gets no answer.
* The offset comes from the minimum-RTT measurement of the last 16.
* Every control action is scheduled for `now + max(400 ms, 1.5 × maxRTT + 200 ms)` (cap 3 s). All
  devices apply it at exactly that server time.
* Playback state is just an anchor (server time, beat, BPM). Each device computes scroll position
  and clicks locally. Clicks are scheduled with the Web Audio API via `getOutputTimestamp()`, which
  compensates output latency, plus a per-device offset.

## Development

```bash
npm test                       # parser, song text, session and band-id tests (Node 22+)
npx wrangler dev               # local worker on http://localhost:8787
npx serve web                  # web app; open it with ?server=localhost:8787
npx wrangler deploy            # deploy the worker (needs `wrangler login`)
```

The website deploys to GitHub Pages automatically (see `.github/workflows/pages.yml`) on every
push that touches the app or the site, and on every published release. Each run starts the worker
locally, takes fresh screenshots of the real app (`scripts/screenshots.mjs`) and builds the site
(`scripts/build-site.mjs`): landing page from `site/`, the web app from `web/` under `/app/`, plus the
latest version and release notes from GitHub Releases. To publish a new version, just create a
release (`gh release create v1.2.0 --generate-notes`). The backend URL is configured in `web/config.js`.
Old links such as `/bandmate/?band=…` and `/bandmate/admin.html` redirect to `/app/`.

## Limitations

* Every timed line gets the same number of beats. The admin corrects drift by tapping a line.
* Clearing the admin's browser data deletes the band's library and admin key. Keep the admin link
  somewhere safe.
* Screen wake lock depends on the browser. If the screen turns off, set auto-lock to "never" for
  the rehearsal.
* Ultimate Guitar content is for personal use. Pro/Official tabs are not supported.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0).
