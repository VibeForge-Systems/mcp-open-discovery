# www.mcp-open-discovery.org

The open-source project's website: one static page that presents MCP Open Discovery, the AMQP
transport and the edge library, and links to the source here and to the hosted marketplace. It has
no build dependencies, no framework and no third-party requests. Fonts, styles, the one script and
every image are served from the site's own origin.

| Address                      | What is there                                                            |
| ---------------------------- | ------------------------------------------------------------------------ |
| `www.mcp-open-discovery.org` | This site: the open-source project, under the project's own license      |
| `www.mcp-open-discovery.com` | The hosted marketplace, a separate service operated by VibeForge Systems |

| Path                        | What it is                                                                                                                        |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                      | The site as authored. Everything in it is published.                                                                              |
| `src/_headers`              | Response headers in the Cloudflare Pages format: the Content-Security-Policy and caching                                          |
| `src/fonts/`                | Fraunces, Instrument Sans and IBM Plex Mono, latin subset, under the SIL OFL 1.1                                                  |
| `og-card.html`              | The source of `src/og.png`, the 1200×630 social preview. Not published                                                            |
| `../scripts/build-site.mjs` | Assembles `dist/` from `src/`, adds the manifest schema, points the marketplace links, and checks every link it can check offline |

## Build and preview

```bash
node scripts/build-site.mjs            # or: npm run site:build
python3 -m http.server -d site/dist 8080
```

Open `http://127.0.0.1:8080/`. The page uses root-relative paths, so serve `dist/` as the web root
rather than opening the file directly.

The build fails, and publishes nothing, when:

- a root-relative link or asset is missing from `dist/`;
- an in-page `#fragment` names no id on the page;
- a link to a file in this repository on `main` names a file or a Markdown heading that does not
  exist in the working tree;
- the manifest schema's `$id` is not the URL this site serves it at.

## What the build adds

**The plugin manifest schema.** This site is the schema's home.
`docs/mcp-od-marketplace/specs/schemas/mcp-plugin.schema.v2.json` names
`https://www.mcp-open-discovery.org/schemas/mcp-plugin.schema.v2.json` as its `$id`, and the build
copies it to that path. The identifier plugin authors copy into their manifests therefore resolves
on the open project's site, under the schema's own MPL-2.0 license, and does not depend on where the
marketplace runs. There is one copy in this repository and no second one to drift.

**The marketplace's address.** Every marketplace link in `src/` is written against
`https://www.mcp-open-discovery.com`, and no other link uses that origin. Set `MARKETPLACE_ORIGIN`
to build against another one, such as a staging marketplace. It must be an `https` origin with no
path, and it cannot be this site's own origin.

```bash
MARKETPLACE_ORIGIN=https://marketplace.example.com node scripts/build-site.mjs
```

## Deploy

The output is plain static files. Any static host serves it, provided it applies the headers in
`src/_headers` and serves `404.html` for a missing path.

### Cloudflare Pages

| Setting                | Value                                    |
| ---------------------- | ---------------------------------------- |
| Production branch      | `main`                                   |
| Root directory         | `site`                                   |
| Build command          | `node ../scripts/build-site.mjs`         |
| Build output directory | `dist`                                   |
| Environment variable   | `MARKETPLACE_ORIGIN`, if not the default |
| Custom domain          | `www.mcp-open-discovery.org`             |

With the root directory set to `site`, Pages finds no `package.json` and installs nothing: the
build needs only Node. Pages reads `_headers` and serves `404.html` without further setup.

Redirect the bare `mcp-open-discovery.org` to `https://www.mcp-open-discovery.org`, with the path
and query string preserved, so the site has one canonical address.

### Another host

Serve `dist/` as the web root and set these headers on every response:

```text
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; upgrade-insecure-requests
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()
Cross-Origin-Opener-Policy: same-origin
Strict-Transport-Security: max-age=31536000
```

Serve `/schemas/*` as `application/schema+json` with `Access-Control-Allow-Origin: *`, so editors
and validators on other origins can fetch the schema.

## Editing the page

- **Facts come from the repositories.** Tool counts come from `docs/reference/TOOLS.md`, which
  `npm run docs:reference` generates. The transport's and the edge library's facts come from their
  own READMEs. When a number on the page changes in its source, change it here in the same PR.
- **Colour encodes provenance**, as it does in the marketplace. Emerald marks only what was
  verified (a signature), amber only what an author declares. Primary buttons are ink, so an action
  never borrows the signature's colour.
- **No inline styles or scripts.** The Content-Security-Policy allows neither. The JSON-LD block is
  data, which the policy does not restrict.

### Regenerate the social preview

Serve `dist/` with `og-card.html` copied into it, then screenshot its `.card` element at 1200×630
with a device scale factor of 1 and save it as `src/og.png`. With Playwright:

```bash
node scripts/build-site.mjs && cp site/og-card.html site/dist/
python3 -m http.server -d site/dist 8080 &
node -e "require('playwright').chromium.launch().then(async b => { const p = await b.newPage({ viewport: { width: 1200, height: 630 } }); await p.goto('http://127.0.0.1:8080/og-card.html', { waitUntil: 'networkidle' }); await (await p.\$('.card')).screenshot({ path: 'site/src/og.png' }); await b.close(); })"
```
