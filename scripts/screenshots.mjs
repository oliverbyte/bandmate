// Takes the website screenshots from the real app running against a local worker.
// Usage: node scripts/screenshots.mjs <outDir> [serverHost=localhost:8787] [webUrl=http://localhost:3000]
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const [out = "site/shots", server = "localhost:8787", web = "http://localhost:3000"] = process.argv.slice(2);
mkdirSync(out, { recursive: true });

const SONGS = [
  { title: "House of the Rising Sun", artist: "Traditional", bpm: "100", text:
`[Verse 1]
Am       C        D     F
There is a house in New
Am     C      E       E
Orleans they call the Rising Sun
Am       C         D       F
It's been the ruin of many
Am      E       Am
A poor boy, and I know I'm one

[Verse 2]
Am         C       D         F
My mother was a tailor
Am       C        E        E
She sewed my new blue jeans
Am         C         D      F
My father was a gambling
Am      E        Am
Man down in New Orleans` },
  { title: "Amazing Grace", artist: "Traditional", bpm: "80", text:
`[Verse]
G          G7         C        G
Amazing grace, how sweet the sound
G                     Em     D
That saved a wretch like me
G          G7         C       G
I once was lost, but now am found
G         D      G
Was blind, but now I see` },
  { title: "Scarborough Fair", artist: "Traditional", bpm: "90", text:
`[Verse]
Dm              C        Dm
Are you going to Scarborough Fair
Dm           F    Dm  C
Parsley, sage, rosemary and thyme
Dm            C     Dm
Remember me to one who lives there
Dm         C       Dm
She once was a true love of mine` },
];

const browser = await chromium.launch();
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const shot = (page, name) => page.screenshot({ path: `${out}/${name}.png` });
const settle = (page, ms = 1200) => page.waitForTimeout(ms);

const admin = await (await browser.newContext(phone)).newPage();
await admin.goto(`${web}/admin.html?server=${server}`);
await admin.fill("#bandName", "The Rusty Strings");
await shot(admin, "create-band");
await admin.click("#createBand");
await admin.waitForSelector("#drawer.open");
await admin.waitForFunction(() => document.querySelector("#conn")?.classList.contains("ok") || true);
await settle(admin);

await admin.click("details:has(#txtBody) summary");
for (const [i, s] of SONGS.entries()) {
  await admin.fill("#txtTitle", s.title);
  await admin.fill("#txtArtist", s.artist);
  await admin.fill("#txtBpm", s.bpm);
  await admin.fill("#txtBody", s.text);
  await admin.setChecked("#activateNow", i === 0);
  await admin.click("#addText");
  await settle(admin, 700);
}
await admin.click("details:has(#txtBody) summary");
await admin.locator("#library").scrollIntoViewIfNeeded();
await settle(admin, 400);
await shot(admin, "admin-library");

const bandLink = await admin.textContent("#musicianLink");
await admin.click("#menuBtn");
await settle(admin, 500);
await admin.click("#playBtn");
await settle(admin, 6500);
await shot(admin, "admin-playing");

const musician = await (await browser.newContext(phone)).newPage();
await musician.goto(bandLink.replace(/^https?:\/\/[^/]+/, web).replace(/\/(\?|$)/, "/index.html$1"));
await settle(musician, 800);
await musician.click("#startBtn");
await settle(musician, 3000);
await shot(musician, "musician-live");
await musician.click("#menuBtn");
await settle(musician, 600);
await shot(musician, "musician-songs");

await browser.close();
console.log("screenshots written to", out);
