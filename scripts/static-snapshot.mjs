#!/usr/bin/env node
/**
 * Static HTML snapshot of the production build, for shared Apache/cPanel hosting.
 *
 *   npm run build && npm run site:static
 *
 * This is NOT `output: "export"`. The app itself is not changed: we start the
 * normal production server (`next start`) on a spare port, download every URL
 * listed in /sitemap.xml, post-process the HTML, and write plain files to
 * `.static-export/site/` (+ `.static-export/site.tar.gz`). The snapshot is
 * read-only output; nothing is uploaded and no server is touched.
 *
 * Post-processing (from the owner's static-deploy brief in TO-DO_2026-11-03.md):
 *  - `/_next/image?url=<local path>&w=..&q=..`  ->  `<local path>` (the direct file)
 *  - remove `srcSet`, `sizes`, `imageSrcSet`, `imageSizes` (they point at the
 *    `_next/image` optimizer, which does not exist on a static host)
 *  - `_next/static/` is copied from `.next/static/`, `public/` is copied as-is
 *  - dynamic text files (robots.txt, sitemap.xml, llms*.txt) are saved from the server
 *  - macOS `._*` files are never written; dirs 755 / files 644
 *
 * Known limits of a static snapshot (see TO-DO_2026-11-03.md §9):
 *  - /api/contact does not exist there, so the contact form cannot send leads
 *  - security headers from next.config.ts are not applied (Apache must set them)
 *  - without the optimizer, images are the original files (no AVIF/WebP resizing)
 *
 * Options:  --port 3005   --out .static-export   --base http://localhost:3005 (use a
 *           server that is already running instead of starting one)
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);

const PORT = Number(opt("--port", "3005"));
const OUT = path.resolve(root, opt("--out", ".static-export"));
const EXTERNAL_BASE = opt("--base", "");
const BASE = (EXTERNAL_BASE || `http://localhost:${PORT}`).replace(/\/$/, "");
const SITE_DIR = path.join(OUT, "site");
const TAR = path.join(OUT, "site.tar.gz");
const TEXT_FILES = ["robots.txt", "sitemap.xml", "llms.txt", "llms-full.txt"];

const problems = [];
const problem = (msg) => {
  problems.push(msg);
  console.error(`  ✗ ${msg}`);
};

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`${BASE}/robots.txt`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`server at ${BASE} did not start in 60 s`);
}

/** Direct file instead of the image optimizer; drop responsive attributes. */
function fixHtml(html) {
  return html
    .replace(/\/_next\/image\?url=([^&"'\s>]+)(?:&amp;|&)[^"'\s>]*/g, (match, enc) => {
      const decoded = decodeURIComponent(enc);
      return decoded.startsWith("/") ? decoded : match; // leave remote images untouched
    })
    .replace(/\s+(?:srcSet|imageSrcSet)="[^"]*"/gi, "")
    .replace(/\s+(?:sizes|imageSizes)="[^"]*"/gi, "");
}

function filePathFor(urlPath) {
  const clean = urlPath.replace(/^\/+|\/+$/g, "");
  return path.join(SITE_DIR, clean, "index.html");
}

function write(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else yield full;
  }
}

async function main() {
  if (!EXTERNAL_BASE && !fs.existsSync(path.join(root, ".next/BUILD_ID"))) {
    throw new Error("no production build found — run `npm run build` first");
  }
  // Safety: only ever delete a directory this script owns.
  if (path.basename(OUT) !== ".static-export" && fs.existsSync(OUT) && fs.readdirSync(OUT).length) {
    throw new Error(`--out ${OUT} is not empty and not a .static-export folder; refusing to overwrite`);
  }
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(SITE_DIR, { recursive: true });

  let server;
  if (!EXTERNAL_BASE) {
    console.log(`Starting next start on port ${PORT} …`);
    server = spawn(process.execPath, [path.join(root, "node_modules/next/dist/bin/next"), "start", "-p", String(PORT)], {
      cwd: root,
      stdio: "ignore",
    });
  }
  const stop = () => server && !server.killed && server.kill();
  process.on("SIGINT", () => (stop(), process.exit(130)));

  try {
    await waitForServer();

    const sitemap = await (await fetch(`${BASE}/sitemap.xml`)).text();
    const paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1].trim()).pathname);
    const unique = [...new Set(paths)];
    if (!unique.length) throw new Error("sitemap.xml lists no URLs");
    console.log(`Sitemap: ${unique.length} pages`);

    let done = 0;
    const queue = [...unique];
    const worker = async () => {
      for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
        try {
          const res = await fetch(`${BASE}${p}`, { redirect: "follow" });
          if (res.status !== 200) {
            problem(`${p} → HTTP ${res.status}`);
            continue;
          }
          write(filePathFor(p), fixHtml(await res.text()));
          if (++done % 50 === 0) console.log(`  ${done}/${unique.length}`);
        } catch (e) {
          problem(`${p} → ${e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));

    // Localized 404 page (served with status 404 by the app, saved as a normal file).
    const notFound = await fetch(`${BASE}/__static-snapshot-404__`);
    write(path.join(SITE_DIR, "404.html"), fixHtml(await notFound.text()));

    for (const name of TEXT_FILES) {
      const res = await fetch(`${BASE}/${name}`);
      if (res.status === 200) write(path.join(SITE_DIR, name), Buffer.from(await res.arrayBuffer()));
      else if (name !== "llms-full.txt") problem(`/${name} → HTTP ${res.status}`);
    }
  } finally {
    stop();
  }

  // Assets: fingerprinted build output + public/.
  fs.cpSync(path.join(root, ".next/static"), path.join(SITE_DIR, "_next/static"), { recursive: true });
  if (fs.existsSync(path.join(root, "public"))) {
    fs.cpSync(path.join(root, "public"), SITE_DIR, { recursive: true, force: false });
  }

  // Never ship macOS metadata; Apache-friendly permissions.
  for (const f of walk(SITE_DIR)) {
    if (path.basename(f).startsWith("._") || path.basename(f) === ".DS_Store") fs.rmSync(f);
  }
  const chmodAll = (dir) => {
    fs.chmodSync(dir, 0o755);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) chmodAll(full);
      else fs.chmodSync(full, 0o644);
    }
  };
  chmodAll(SITE_DIR);

  // ---- verification (image checklist from the brief, local part) ------------
  const html = [...walk(SITE_DIR)].filter((f) => f.endsWith(".html"));
  const missing = new Set();
  for (const f of html) {
    const rel = path.relative(SITE_DIR, f);
    const text = fs.readFileSync(f, "utf8");
    if (/\ssrcset=/i.test(text)) problem(`${rel}: srcSet still present`);
    if (/\ssizes=/i.test(text)) problem(`${rel}: sizes still present`);
    if (text.includes("_next/image")) problem(`${rel}: _next/image reference left`);
    for (const m of text.matchAll(/["'(](\/_next\/static\/[^"'()\s?#\\]+\.(?:jpe?g|png|avif|webp|svg|gif))/gi)) {
      if (!fs.existsSync(path.join(SITE_DIR, m[1]))) missing.add(m[1]);
    }
  }
  for (const m of missing) problem(`referenced image missing from snapshot: ${m}`);
  for (const name of ["index.html", "ru/index.html", "th/index.html", "he/index.html", "robots.txt", "sitemap.xml"]) {
    if (!fs.existsSync(path.join(SITE_DIR, name))) problem(`expected file missing: ${name}`);
  }

  // Snippet for the server's .htaccess — kept OUT of the site folder on purpose:
  // extracting an .htaccess would overwrite the server's existing rules.
  write(
    path.join(OUT, "htaccess-avif.snippet.txt"),
    "# Append to the docroot .htaccess (do not replace the file). Then purge the Cloudflare cache.\nAddType image/avif .avif\n"
  );

  // Tarball: index.html at the archive root, no macOS metadata.
  execFileSync("tar", ["czf", TAR, "-C", SITE_DIR, "."], { env: { ...process.env, COPYFILE_DISABLE: "1" } });

  console.log(`\nPages written: ${html.length}   Snapshot: ${path.relative(root, SITE_DIR)}/   Archive: ${path.relative(root, TAR)}`);
  if (problems.length) {
    console.error(`\n${problems.length} problem(s) — see ✗ lines above.`);
    process.exit(1);
  }
  console.log("Verification passed. Nothing was uploaded.");
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
