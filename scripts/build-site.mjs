// Builds the GitHub Pages site into ./_site:
//   /            landing page (site/index.html) with the latest release + changelog injected
//   /app/        the web app (web/)
//   /shots/      screenshots from scripts/screenshots.mjs (pass the dir as first argument)
//   /admin.html  redirect stub so old admin links keep working
// Env: GITHUB_REPOSITORY (owner/name), GITHUB_TOKEN (optional, raises the API rate limit).
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";

const shots = process.argv[2] || "site-shots";
const repo = process.env.GITHUB_REPOSITORY || "oliverbyte/bandmate";
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/** Tiny markdown subset for release notes: bullets, paragraphs, **bold**, `code`, links. */
function md(body) {
  const inline = (t) => esc(t)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/`(.+?)`/g, "<code>$1</code>")
    .replace(/\[(.+?)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  let html = "", inList = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    const item = line.match(/^[-*]\s+(.*)/);
    if (item) { if (!inList) { html += "<ul>"; inList = true; } html += `<li>${inline(item[1])}</li>`; continue; }
    if (inList) { html += "</ul>"; inList = false; }
    if (line && !line.startsWith("#")) html += `<p>${inline(line)}</p>`;
  }
  return html + (inList ? "</ul>" : "");
}

let releases = [];
try {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=5`, {
    headers: { Accept: "application/vnd.github+json", ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
  });
  if (res.ok) releases = (await res.json()).filter((r) => !r.draft && !r.prerelease);
  else console.warn("releases API:", res.status);
} catch (e) { console.warn("releases API failed:", e.message); }

const latest = releases[0];
const version = latest ? latest.tag_name : "main";
const releaseHtml = releases.length
  ? releases.map((r) => `<div class="rel"><h3><a href="${esc(r.html_url)}">${esc(r.name || r.tag_name)}</a></h3>` +
      `<time datetime="${esc(r.published_at)}">${esc(r.published_at.slice(0, 10))}</time>${md(r.body || "")}</div>`).join("\n")
  : '<div class="rel"><p>No tagged release yet – you are looking at the latest version from <code>main</code>.</p></div>';

rmSync("_site", { recursive: true, force: true });
mkdirSync("_site", { recursive: true });
cpSync("web", "_site/app", { recursive: true });
cpSync("site", "_site", { recursive: true });
if (existsSync(shots)) cpSync(shots, "_site/shots", { recursive: true });
else console.warn(`no screenshots at ${shots}`);

const page = readFileSync("_site/index.html", "utf8")
  .replaceAll("{{VERSION}}", esc(version))
  .replace("{{RELEASES}}", () => releaseHtml)
  .replace("{{BUILT}}", new Date().toISOString().slice(0, 10));
writeFileSync("_site/index.html", page);
writeFileSync("_site/.nojekyll", "");
console.log(`site built: version ${version}, ${releases.length} release(s)`);
