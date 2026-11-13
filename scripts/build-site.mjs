#!/usr/bin/env node
// Builds the project website, www.mcp-open-discovery.org, from site/src into site/dist (or the
// directory given as the first argument). No dependencies: it runs on a bare Node, so a static host
// can run it without installing this repository's packages.
//
//   node scripts/build-site.mjs [outDir]
//
// Environment:
//   MARKETPLACE_ORIGIN  the hosted marketplace's public origin, written into every marketplace
//                       link. Default https://www.mcp-open-discovery.com
//
// It does three things a copy would not:
//   1. Points every marketplace link at MARKETPLACE_ORIGIN.
//   2. Publishes the plugin manifest schema at /schemas/ when, and only when, the schema's $id
//      names this site. Its $id names its canonical home; a copy served anywhere else would be a
//      second, unofficial one.
//   3. Checks every link it can check offline, and fails the build on a broken one: root-relative
//      paths against the built output, in-page fragments against the page's ids, and links to this
//      repository's files on main against the working tree, headings included.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'site', 'src');
const OUT = resolve(process.argv[2] ?? join(ROOT, 'site', 'dist'));

const SITE_ORIGIN = 'https://www.mcp-open-discovery.org';
// The source writes every marketplace link against this origin, and only marketplace links use it.
const DEFAULT_MARKETPLACE = 'https://www.mcp-open-discovery.com';
const SCHEMA_SRC = join(ROOT, 'docs', 'mcp-od-marketplace', 'specs', 'schemas', 'mcp-plugin.schema.v2.json');
const SCHEMA_PATH = '/schemas/mcp-plugin.schema.v2.json';
const REPO_BLOB = 'https://github.com/VibeForge-Systems/mcp-open-discovery/blob/main/';

const problems = [];

function fail(message) {
  console.error(`build-site: ${message}`);
  process.exit(1);
}

function marketplaceOrigin() {
  const raw = (process.env.MARKETPLACE_ORIGIN ?? DEFAULT_MARKETPLACE).trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail(`MARKETPLACE_ORIGIN is not a URL: ${JSON.stringify(raw)}`);
  }
  if (url.protocol !== 'https:') fail(`MARKETPLACE_ORIGIN must be https, got ${url.protocol}`);
  if (url.pathname !== '/' || url.search || url.hash) {
    fail(`MARKETPLACE_ORIGIN must be an origin with no path, query or fragment, got ${raw}`);
  }
  if (url.origin === SITE_ORIGIN) {
    fail(`MARKETPLACE_ORIGIN cannot be ${SITE_ORIGIN}: this site is served there`);
  }
  return url.origin;
}

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

// GitHub's heading anchors: lowercase, drop everything but letters, digits, spaces, hyphens and
// underscores, then turn each space into a hyphen.
function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-');
}

function markdownAnchors(file) {
  const anchors = new Set();
  const seen = new Map();
  let fenced = false;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = githubSlug(match[1]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    anchors.add(count === 0 ? base : `${base}-${count}`);
  }
  return anchors;
}

function checkLinks(file, html) {
  const where = relative(OUT, file);
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, attr, value] of html.matchAll(/\s(href|src)="([^"]*)"/g)) {
    if (value.startsWith('#')) {
      if (value.length > 1 && !ids.has(value.slice(1)))
        problems.push(`${where}: ${attr}="${value}" names no id on the page`);
      continue;
    }
    if (value.startsWith('/') && !value.startsWith('//')) {
      const path = value.split('#')[0].split('?')[0];
      const target = path.endsWith('/') ? join(OUT, path, 'index.html') : join(OUT, path);
      if (!existsSync(target)) problems.push(`${where}: ${attr}="${value}" is not in the built site`);
      continue;
    }
    if (value.startsWith(REPO_BLOB)) {
      const [path, anchor] = value.slice(REPO_BLOB.length).split('#');
      const target = join(ROOT, decodeURIComponent(path));
      if (!existsSync(target)) {
        problems.push(`${where}: ${value} names ${path}, which is not in this repository`);
      } else if (anchor && target.endsWith('.md') && !markdownAnchors(target).has(anchor)) {
        problems.push(`${where}: ${value} names a heading that ${path} does not have`);
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------

const marketplace = marketplaceOrigin();

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
cpSync(SRC, OUT, { recursive: true });

const schemaText = readFileSync(SCHEMA_SRC, 'utf8');
let schema;
try {
  schema = JSON.parse(schemaText);
} catch (err) {
  fail(`${relative(ROOT, SCHEMA_SRC)} is not valid JSON: ${err.message}`);
}
const schemaPublished = schema.$id === SITE_ORIGIN + SCHEMA_PATH;
if (schemaPublished) {
  mkdirSync(join(OUT, 'schemas'), { recursive: true });
  writeFileSync(join(OUT, SCHEMA_PATH), schemaText);
}

const pages = walk(OUT).filter((f) => f.endsWith('.html'));
for (const page of pages) {
  const html = readFileSync(page, 'utf8').replaceAll(DEFAULT_MARKETPLACE, marketplace);
  writeFileSync(page, html);
  checkLinks(page, html);
}

if (problems.length) {
  console.error(`build-site: ${problems.length} broken link(s)`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

const files = walk(OUT);
const bytes = files.reduce((sum, f) => sum + statSync(f).size, 0);
console.log(
  `build-site: ${files.length} files, ${(bytes / 1024).toFixed(0)} KiB, in ${relative(process.cwd(), OUT) || '.'}; ` +
    `marketplace links point at ${marketplace}`,
);
console.log(
  schemaPublished
    ? `build-site: published the manifest schema at ${SITE_ORIGIN + SCHEMA_PATH}`
    : `build-site: the manifest schema's $id is ${schema.$id}, not on this site; not published here`,
);
