# GEML Viewer

A Chrome (MV3) extension that renders `.geml` and `.gemlhistory` documents in the
browser — locally (`file://`) and on the web (`http(s)://`) — using the GEML
reference parser, so what you see matches the spec exactly.

## What it renders

- **Native blocks**: headings, paragraphs, lists, `note` callouts, code,
  and inline markup (`*em*`, `**strong**`, `` `code` ``, `~~strike~~`, links,
  `[[#id]]` auto-references with the target's label, footnotes, media embeds).
- **Tables (§6)**: header, alignment, **computed columns** and the **summary
  row** (values already evaluated by the parser), and
  **external data** — a `src="data.csv"` table is fetched at render time, inlined,
  and then computed/charted like any inline table. A `data` block's `src=`
  (`.json`, `.jsonl`, `.yaml`/`.yml`, `.csv`, `.tsv`, with an optional
  `#L<start>-<end>` line range) is inlined the same way. On a document opened
  from disk the extension's background worker reads these files, only from the
  document's own directory or below it (see [PRIVACY.md](PRIVACY.md)).
- **Charts**: `diagram {format=geml-chart …}` is drawn as an inline SVG
  (bar / line / area / pie / scatter) straight from the table it references.
- **Math**: inline `$…$` and `=== math` via **KaTeX**.
- **Diagrams**: `format=mermaid` via **Mermaid**. `graphviz` / `d2` / `plantuml`
  are shown as labelled source blocks (no extra engines bundled).
- **Diagnostics**: GEML's build-time reference checking is surfaced as a banner —
  a dangling `#id`, a non-table chart `data=`, etc. show up instead of silently
  breaking. This is the part a generic text viewer can't give you.

## Build

The extension bundles the parser's compiled output, so build it first:

```sh
cd geml-parser && npm install && npm run build && cd ..
cd integrations/chrome-geml-viewer && npm install && npm run build
```

`npm run build` writes `dist/viewer.bundle.js` and copies KaTeX fonts to
`dist/fonts/`. `npm run package` additionally produces
`geml-viewer-<version>.zip` — manifest at the zip root, ready to upload to the
Chrome Web Store.

## Install

**[GEML Viewer on the Chrome Web Store](https://chromewebstore.google.com/detail/opmhfphgoidpnipphfgkhhjhmnmaenie)** — one click, and it auto-updates.

To read local files, open the extension's **Details** and turn on **Allow access
to file URLs**. The extension cannot turn it on itself: when it is installed or
updated with the switch off, it opens a page that leads to it and shows when it
is on. The switch belongs to one install — a store copy and an unpacked copy each
have their own.

### Load unpacked (development)

1. Go to `chrome://extensions`, enable **Developer mode**.
2. **Load unpacked** → select this `integrations/chrome-geml-viewer/` directory.
3. To view local files, turn on **Allow access to file URLs** as above.
4. Open any `.geml` file over `file://` (e.g. `file:///…/GEML-spec.geml`), or a
   **raw** `.geml` URL — the raw file, not the GitHub blob page (that one is HTML).
   Try the [showcase](https://raw.githubusercontent.com/geml-spec/geml-spec.github.io/main/public/examples/showcase.geml)
   (a computed table, four charts, a Mermaid flow, and math) or the
   [GEML spec itself](https://raw.githubusercontent.com/geml-spec/geml/main/spec/in_geml_format/GEML-spec.geml).
   For the interactive `geml-code-graph`, open the [playground's visual chapter](https://geml-spec.github.io/playground/#ch=visual)
   or the parser's own [code graph](https://geml-spec.github.io/playground/codemap/).

## How it works

```
.geml URL ─▶ content.js (guard: path ends .geml / plain-text page)
          ─▶ read original text (fetch, fallback to the page's <pre>)
          ─▶ parse()  [geml-parser core, bundled for the browser]
          ─▶ renderDocument(model, document)  [pure DOM, src/render.js]
          ─▶ replace the page + inject CSS
          ─▶ upgrade: KaTeX (math), Mermaid (diagrams), inline SVG (geml-chart)
```

- `src/render.js` is a pure model→DOM function (no KaTeX/Mermaid), so it is unit
  tested under linkedom (`npm test`). Math/mermaid become placeholder elements
  that `content.js` upgrades after injection.
- The parser's Node-only CLI/history paths never run in a page; the build
  neutralizes them (`alias node:* → src/node-stub.js`, `define process.argv → []`).
  The core `parse()` chain itself uses no Node APIs.

## Privacy

The extension collects no data — no telemetry, no page content, nothing
transmitted anywhere. Details: [PRIVACY.md](PRIVACY.md).

## Known limitations

- **Remote forced downloads**: if a server sends `.geml` with
  `Content-Disposition: attachment`, the browser downloads it and no content
  script runs. Most raw text URLs are fine.
- **Content type**: over `http(s)` the viewer activates when the response is
  `text/plain` (what raw hosts send) or `text/vnd.geml` (the registered type,
  which a server with an up-to-date MIME table sends); Chrome shows both as
  plain text. A `text/html` page — GitHub's blob view of a `.geml` — is never
  touched.
- **Mermaid + strict page CSP**: on pages with a very strict CSP, Mermaid may be
  blocked; the diagram then falls back to its visible source text.
- **`graphviz` / `d2` / `plantuml`**: shown as source (rendering them would mean
  bundling large extra engines — out of scope, matching §7's "preserve the body"
  stance).
- **Cross-document references aren't verified**: the browser has no synchronous
  file resolver, so links to other `.geml`/`.md` files can't have their anchors
  checked. The parser's resulting "not checked (no document resolver)" warnings
  are a viewer limitation, not a document problem, so they are hidden. A real
  broken *internal* `#id` is still reported as an error.
- **KaTeX fonts**: served from `dist/fonts/` via `web_accessible_resources`; if
  math glyphs look off, re-run `npm run build` so the fonts are copied.

## Develop

```sh
npm test   # builds, then runs the linkedom renderer tests
```
