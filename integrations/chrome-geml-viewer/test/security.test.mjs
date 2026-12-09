// Security regression tests for the GEML viewer. Asserts the SECURE behavior of
// the audit fixes that landed in src/render.js and src/content.js:
//   H1  URL-scheme allowlist for link/autoref/media (no javascript: etc.)
//   M1  src= table fetch is credentials-less and same-origin (no cross-origin /
//       local-file exfiltration)
//   L1  remote media does not auto-load (click-to-load link instead)
//   L2  every target=_blank link carries rel="noopener noreferrer"
//   L3  only paths ending in .geml/.gemlhistory are rendered
//   F1–F9  page layout (plan F): the stylesheet is a second untrusted input —
//       CSS-value shape gate, class-name sanitizing, prototype-safe component
//       registry and state names, frame fan-out cap, same-origin / no-credential /
//       no-HTML / no-redirect style fetches, file:// directory gate, size cap,
//       text-only banner
//
// H1/L1/L2 live in the pure renderer, so they run exactly like render.test.mjs
// (parse → renderDocument → assert DOM). M1/L3 live inside content.js main();
// content.js can't be imported bare in Node (top-level main() + CSS imports and
// no exported guards), so those two are driven END-TO-END through the real
// content.js with a .css loader hook + mocked globals — the actual guard code
// executes; nothing is faked.
import { parse } from "../../../geml-parser/dist/geml.js";
import { renderDocument } from "../src/render.js";
import { parseHTML } from "linkedom";
import { register } from "node:module";
import { strict as assert } from "node:assert";

// KaTeX (pulled in transitively when content.js is imported) logs a one-time
// "doesn't work in quirks mode" notice under linkedom; drop just that line so
// the suite output stays clean. Everything else still prints.
const _warn = console.warn;
console.warn = (...a) => { if (typeof a[0] === "string" && /quirks mode/i.test(a[0])) return; _warn(...a); };

// Stub `*.css` imports so the real content.js is importable in Node (M1/L3).
register("./css-stub-hooks.mjs", import.meta.url);

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("ok", name); }

// --- pure renderer helpers (H1/L1/L2) -------------------------------------
function render(src) {
  const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  return renderDocument(parse(src), document);
}
const hrefOf = (a) => a.getAttribute("href");
// No element in the subtree carries an unsafe scheme in a URL-bearing attribute
// (href/src). Plain visible text like "[[javascript:…]]" is harmless and ignored.
function noUnsafeUrlAttr(root) {
  for (const e of root.querySelectorAll("*")) {
    for (const attr of ["href", "src"]) {
      const v = e.getAttribute(attr);
      if (v && /^\s*(javascript|vbscript|data:text\/html)/i.test(v)) return false;
    }
  }
  return true;
}

// ==========================================================================
// H1 — URL scheme allowlist
// ==========================================================================

await test("H1 link: javascript: (any case) and other unsafe schemes are inert; safe schemes keep href", () => {
  const root = render(
    "a [j](javascript:alert(1)) b [m](JaVaScRiPt:alert(2)) c [d](data:text/html,<script>x</script>) " +
    "d [v](vbscript:msgbox(1)) e [f](file:///etc/passwd).\n",
  );
  const anchors = [...root.querySelectorAll("a")];
  assert.equal(anchors.length, 5, "five link anchors emitted");
  // Every unsafe-scheme link is neutralized: no href attribute reaches the DOM.
  for (const a of anchors) {
    assert.equal(a.hasAttribute("href"), false, "unsafe-scheme link has no href");
  }
  // And no javascript: URL anywhere in the rendered subtree.
  assert.doesNotMatch(root.innerHTML, /javascript:/i, "no javascript: URL in DOM");

  const ok = render(
    "a [h](https://example.com/p) b [r](sub/page.geml) c [n](#sec) d [e](mailto:a@b.com) f [t](tel:+1).\n\n" +
    "=== note {#sec}\nhi\n===\n",
  );
  assert.equal(hrefOf(ok.querySelector("a:nth-of-type(1)")), "https://example.com/p");
  const hrefs = [...ok.querySelectorAll("a")].map(hrefOf);
  assert.ok(hrefs.includes("https://example.com/p"), "https kept");
  assert.ok(hrefs.includes("sub/page.geml"), "relative kept");
  assert.ok(hrefs.includes("#sec"), "#anchor kept");
  assert.ok(hrefs.includes("mailto:a@b.com"), "mailto kept");
  assert.ok(hrefs.includes("tel:+1"), "tel kept");
});

await test("H1 media: javascript: src is blocked (inert span, no media element/src); data:image + relative load inline", () => {
  const blocked = render("![diagram](javascript:alert(1))\n");
  const span = blocked.querySelector("span.geml-media-blocked");
  assert.ok(span, "javascript: media → geml-media-blocked span");
  assert.equal(span.textContent, "diagram", "alt text preserved as fallback label");
  assert.equal(blocked.querySelector("img,audio,video"), null, "no media element created");
  assert.doesNotMatch(blocked.innerHTML, /javascript:/i, "no javascript: src in DOM");
  // no-alt variant still produces the inert placeholder
  assert.ok(render("![](javascript:alert(1))\n").querySelector("span.geml-media-blocked"));

  const dataImg = render("![i](data:image/png;base64,iVBORw0KGgo=)\n").querySelector("img");
  assert.ok(dataImg && dataImg.getAttribute("src").startsWith("data:image/"), "data:image loads inline");

  const relImg = render("![i](pics/a.png)\n").querySelector("img");
  assert.ok(relImg && relImg.getAttribute("src") === "pics/a.png", "relative image loads inline");
  const relAudio = render("![a](sounds/a.mp3)\n").querySelector("audio");
  assert.ok(relAudio && relAudio.getAttribute("src") === "sounds/a.mp3", "relative audio loads inline");
});

await test("H1 autoref: an unsafe-scheme autoref never becomes a javascript link; legit autorefs keep href", () => {
  // A javascript:/vbscript:/data: autoref does not parse as an autoref at all —
  // it stays literal text, so no anchor (and no href) is produced.
  for (const bad of ["[[javascript:alert(1)]]", "[[javascript:alert#x]]", "[[vbscript:msgbox#y]]", "[[data:text/html,x#y]]"]) {
    const root = render("see " + bad + " here.\n");
    assert.equal(root.querySelector("a.geml-autoref"), null, `no autoref anchor for ${bad}`);
    assert.equal(root.querySelector("a[href]"), null, `no href emitted for ${bad}`);
    assert.ok(noUnsafeUrlAttr(root), `no unsafe scheme in any href/src for ${bad}`);
  }
  // Legit autorefs still resolve to a working href.
  const anchor = render("see [[#sec]].\n\n=== note {#sec}\nhi\n===\n").querySelector("a.geml-autoref");
  assert.ok(anchor && hrefOf(anchor) === "#sec", "same-doc autoref keeps #anchor href");
  const docref = render("see [[report.geml#sec]].\n").querySelector("a.geml-autoref");
  assert.ok(docref && hrefOf(docref) === "report.geml#sec", "cross-doc autoref keeps its href");
});

// ==========================================================================
// L1 — remote media must not auto-load
// ==========================================================================

await test("L1: remote media (//host and absolute http(s)) becomes a click-to-load link, not auto-loading media", () => {
  for (const [src, kindWord] of [["//evil/beacon", "image"], ["https://evil.example/x.png", "image"], ["https://evil.example/clip.mp4", "video"]]) {
    const root = render(`![grab](${src})\n`);
    const a = root.querySelector("a.geml-remote-media");
    assert.ok(a, `remote media ${src} → geml-remote-media link`);
    assert.equal(a.getAttribute("target"), "_blank", "opens in a new context");
    const rel = a.getAttribute("rel") || "";
    assert.match(rel, /noopener/, "rel has noopener");
    assert.match(rel, /noreferrer/, "rel has noreferrer");
    assert.equal(hrefOf(a), src, "link points at the remote URL (opt-in), not auto-loaded");
    assert.match(a.textContent, new RegExp(`Load ${kindWord}`), "click-to-load label names the media kind");
    // The important part: NO element auto-connects to the remote host on open.
    assert.equal(root.querySelector("img,audio,video"), null, "no auto-loading media element");
  }
  // Local/relative and data: media still load inline (no click-to-load gate).
  assert.equal(render("![i](pics/a.png)\n").querySelector("a.geml-remote-media"), null, "relative image not gated");
  assert.ok(render("![i](pics/a.png)\n").querySelector("img"), "relative image inline");
  assert.ok(render("![i](data:image/png;base64,iVBORw0KGgo=)\n").querySelector("img"), "data:image inline");
});

// ==========================================================================
// L2 — target=_blank must carry rel=noopener (+noreferrer)
// ==========================================================================

await test("L2: every target=_blank link the viewer emits carries rel noopener + noreferrer", () => {
  // Explicit link target (both {target=_blank} and {target=\"_blank\"} spellings),
  // plus the L1 remote-media link, which also opens _blank.
  const root = render(
    'a [x](https://e.com){target=_blank} b [y](https://e2.com){target="_blank"} c ![m](https://evil.example/x.png).\n',
  );
  const blanks = [...root.querySelectorAll('a[target="_blank"]')];
  assert.ok(blanks.length >= 3, "at least three _blank anchors (two links + remote media)");
  for (const a of blanks) {
    const rel = a.getAttribute("rel") || "";
    assert.match(rel, /noopener/, "target=_blank has rel noopener");
    assert.match(rel, /noreferrer/, "target=_blank has rel noreferrer");
  }
  // A link without target=_blank is not forced to _blank.
  const plain = render("a [x](https://e.com).\n").querySelector("a");
  assert.notEqual(plain.getAttribute("target"), "_blank", "non-_blank link left alone");
});

// ==========================================================================
// M1 / L3 — driven end-to-end through the real content.js main()
// ==========================================================================

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTENT = "../src/content.js";
let caseN = 0;

function makeResp(text, url, { ok = true, ct = "text/csv" } = {}) {
  return { ok, url, headers: { get: (h) => (h.toLowerCase() === "content-type" ? ct : null) }, text: async () => text };
}

// Install fresh globals for one main() run and return {document, calls}.
// `routes` values are the response text, or `{ text, url, ct }` to answer with a redirected
// URL / another content-type. `files` answers the background worker's geml-read-file for
// file:// documents; every URL it is asked for lands in `asked`.
function install({ href, pathname, protocol, hash, docRaw, bodyHtml, routes = {}, files = {}, contentType = "text/plain" }) {
  const { document } = parseHTML(`<!doctype html><html><head></head><body>${bodyHtml || ""}</body></html>`);
  // content.js's activation guard requires contentType to be text/plain or
  // text/vnd.geml (or a file:// doc); linkedom doesn't set one, so pin it here.
  // Raw .geml hosts and file:// serve text/plain — the default — while a
  // text/html blob page must be refused (see the activation tests below).
  try { Object.defineProperty(document, "contentType", { value: contentType, configurable: true }); } catch { /* already fixed value */ }
  globalThis.document = document;
  globalThis.location = { href, pathname, protocol, hash };
  const asked = [];
  globalThis.chrome = {
    runtime: {
      getURL: (p) => "chrome-extension://test/" + p,
      sendMessage: async (msg) => {
        if (msg && msg.type === "geml-read-file") {
          asked.push(String(msg.url));
          return Object.prototype.hasOwnProperty.call(files, String(msg.url)) ? { ok: true, text: files[String(msg.url)] } : { ok: false };
        }
        return { ok: false };
      },
    },
  };
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    // The document's own body (http(s) readSource() path).
    if (protocol !== "file:" && String(url) === href) return makeResp(docRaw, href, { ct: "text/plain" });
    if (Object.prototype.hasOwnProperty.call(routes, String(url))) {
      const r = routes[String(url)];
      return typeof r === "string" ? makeResp(r, String(url)) : makeResp(r.text, r.url ?? String(url), { ct: r.ct ?? "text/plain" });
    }
    return makeResp("", String(url), { ok: false });
  };
  return { document, calls, asked };
}

// Import (a fresh copy of) content.js so its top-level main() runs against the
// globals just installed; wait until it finishes (body class set) for render cases.
async function runMain(opts) {
  const ctx = install(opts);
  await import(`${CONTENT}?case=${caseN++}`);
  if (opts.expectRender === false) {
    await sleep(20); // early-return path: give any stray async work a beat, then assert
  } else {
    for (let i = 0; i < 200 && ctx.document.body.className !== "geml-body"; i++) await sleep(5);
  }
  // body.className is set BEFORE the awaited upgradeCodeGraph, so the paint poll
  // above returns before any code-graph fetchDoc runs. For R2-3, wait until every
  // .cg-mount has left the initial "loading code graph …" state — i.e. each mount
  // has been built (or refused), which is when all fetchDoc calls have settled.
  if (opts.waitCodeGraph) {
    for (let i = 0; i < 400; i++) {
      const mounts = [...ctx.document.querySelectorAll(".cg-mount")];
      if (mounts.length && mounts.every((m) => !/^loading/.test(m.textContent || ""))) break;
      await sleep(5);
    }
  }
  return ctx;
}

await test("M1 (http): same-origin src table fetches with credentials:'omit'; cross-origin and //host are refused", async () => {
  const href = "https://site.test/docs/report.geml";
  const raw =
    '=== table {#a format=csv src="data.csv"}\n===\n\n' +
    '=== table {#b format=csv src="https://evil.example/x.csv"}\n===\n\n' +
    '=== table {#c format=csv src="//evil.example/y.csv"}\n===\n';
  const ctx = await runMain({
    href, pathname: "/docs/report.geml", protocol: "https:", docRaw: raw,
    routes: { "https://site.test/docs/data.csv": "Seg, V\nA, 1\nB, 2\n" },
  });

  const srcCalls = ctx.calls.filter((c) => c.url !== href); // exclude the document fetch
  assert.ok(srcCalls.some((c) => c.url === "https://site.test/docs/data.csv"), "same-origin data.csv was fetched");
  assert.ok(srcCalls.length > 0 && srcCalls.every((c) => c.opts && c.opts.credentials === "omit"),
    "every src-table fetch uses credentials:'omit'");
  assert.ok(!ctx.calls.some((c) => c.url.includes("evil.example")), "cross-origin and //host src were NEVER fetched");

  const html = ctx.document.body.innerHTML;
  assert.ok(ctx.document.querySelector("table"), "the allowed same-origin table rendered");
  assert.match(html, /Data not loaded from https:\/\/evil\.example\/x\.csv/, "cross-origin table left as a placeholder");
  assert.match(html, /Data not loaded from \/\/evil\.example\/y\.csv/, "//host table left as a placeholder");
});

await test("activation: an http(s) .geml served as text/html (a blob page) is NOT rendered or fetched (36c7422)", async () => {
  const href = "https://github.com/o/r/blob/main/report.geml";
  const ctx = await runMain({
    href, pathname: "/o/r/blob/main/report.geml", protocol: "https:",
    contentType: "text/html", // a GitHub blob page, not raw text
    docRaw: '=== table {#a format=csv src="data.csv"}\n===\n',
    routes: { "https://github.com/o/r/blob/main/data.csv": "Seg, V\nA, 1\n" },
    expectRender: false,
  });
  assert.notEqual(ctx.document.body.className, "geml-body", "a text/html page must not be rendered as GEML");
  assert.equal(ctx.calls.length, 0, "the guard returns before readSource — nothing (doc or src) is fetched");
});

await test("M1 (file://): same-directory src files are read by the background worker; ../ escape and absolute file path are never asked", async () => {
  // A file:// page is an opaque origin: Chrome refuses the content script's own
  // fetch of a sibling, so every src= file goes through the worker's
  // geml-read-file — a table's, and a data block's route with its line range.
  const href = "file:///C:/docs/report.geml";
  const raw =
    '=== table {#a format=csv src="data.csv"}\n===\n\n' +
    '=== table {#b format=csv src="../secret.csv"}\n===\n\n' +
    '=== table {#c format=csv src="file:///C:/Windows/win.ini"}\n===\n\n' +
    '=== data {#r src=logs/r.jsonl#L2-3}\n===\n\n' +
    'Second line: ![[#r[0]["v"]]].\n';
  const ctx = await runMain({
    href, pathname: "/C:/docs/report.geml", protocol: "file:",
    bodyHtml: `<pre>${raw.replace(/</g, "&lt;")}</pre>`,
    files: {
      "file:///C:/docs/data.csv": "Seg, V\nA, 1\n",
      "file:///C:/docs/logs/r.jsonl": '{"v":"one"}\n{"v":"two"}\n{"v":"three"}\n',
    },
  });

  assert.ok(ctx.asked.includes("file:///C:/docs/data.csv"), "same-directory data.csv was read through the worker");
  assert.ok(ctx.asked.includes("file:///C:/docs/logs/r.jsonl"), "a data route is read by its path, below the document's directory");
  assert.ok(!ctx.calls.some((c) => c.url.startsWith("file:")), "the content script never fetches a file:// URL itself");
  assert.ok(!ctx.asked.some((u) => u.includes("secret.csv")), "../ escape was NEVER asked");
  assert.ok(!ctx.asked.some((u) => u.toLowerCase().includes("win.ini")), "absolute file path was NEVER asked");
  const html = ctx.document.body.innerHTML;
  assert.ok(ctx.document.querySelector("table"), "the allowed same-directory table rendered");
  assert.match(html, /Data not loaded from \.\.\/secret\.csv/, "../ table left as a placeholder");
  assert.match(ctx.document.body.textContent, /Second line: two\./, "the sliced jsonl line was projected");
});

await test("L3: only paths ending in .geml/.gemlhistory render; a text/plain URL merely containing .geml does not", async () => {
  for (const [pathname, shouldRender] of [
    ["/report.geml", true],
    ["/log.gemlhistory", true],
    ["/notes.geml.txt", false],       // manifest glob matches, but path ends .txt
    ["/download", false],             // e.g. ...?x=a.geml — query is not in pathname
  ]) {
    const href = "https://site.test" + pathname + (pathname === "/download" ? "?x=a.geml" : "");
    const ctx = await runMain({ href, pathname, protocol: "https:", docRaw: "# Title\n\ntext\n", expectRender: shouldRender });
    const rendered = ctx.document.body.className === "geml-body";
    const fetchedDoc = ctx.calls.some((c) => c.url === href);
    assert.equal(rendered, shouldRender, `${pathname}: rendered=${rendered}, expected ${shouldRender}`);
    if (!shouldRender) {
      assert.equal(fetchedDoc, false, `${pathname}: main() returned before reading/rendering (no doc fetch)`);
    }
  }
});

await test("activation: text/vnd.geml (the IANA-registered type) renders like text/plain; another text/* type does not", async () => {
  // A server whose MIME table knows the registration sends .geml as
  // text/vnd.geml, which Chrome shows as plain text exactly like text/plain —
  // the guard must take both. It is a whitelist, not a text/* prefix: a
  // text/markdown response at a .geml path is some other document.
  for (const [contentType, shouldRender] of [
    ["text/plain", true],
    ["text/vnd.geml", true],
    ["text/markdown", false],
  ]) {
    const href = "https://site.test/report.geml";
    const ctx = await runMain({ href, pathname: "/report.geml", protocol: "https:", contentType, docRaw: "# Title\n\ntext\n", expectRender: shouldRender });
    const rendered = ctx.document.body.className === "geml-body";
    assert.equal(rendered, shouldRender, `${contentType}: rendered=${rendered}, expected ${shouldRender}`);
    if (!shouldRender) assert.equal(ctx.calls.length, 0, `${contentType}: the guard returns before readSource — nothing fetched`);
  }
});

// ==========================================================================
// ROUND 2
// ==========================================================================

// --------------------------------------------------------------------------
// R2-2 — control-character-obfuscated schemes in the pure renderer.
// render.js schemeOf() strips [\x00-\x20] before detecting the scheme, so a
// `java<HT>script:` or a leading <0x01>javascript: still reads as javascript:
// and is neutralized (no href). Browsers drop those embedded C0 controls before
// acting on a URL, so failing to strip them here would let the link fire.
// --------------------------------------------------------------------------

await test("R2-2 link: control-char-obfuscated javascript: stays inert (viewer schemeOf); legit links keep href", () => {
  const TAB = String.fromCharCode(9); // a real HT byte, NOT the two chars "\t"
  const C1 = String.fromCharCode(1);  // a real C0 control, NOT the text "\\x01"

  // (a) Through parse → render: the viewer's OUTPUT must be safe for each dest.
  // (The reference parser already nulls these hrefs, so this guards the whole
  // pipeline; the render.js-specific defense is asserted in (b).)
  for (const dest of ["javascript:alert(1)", "java" + TAB + "script:alert(1)", C1 + "javascript:alert(1)"]) {
    const root = render("see [m](" + dest + ") end.\n");
    for (const a of root.querySelectorAll("a")) {
      const h = a.getAttribute("href");
      if (h == null) continue;
      const norm = h.replace(/[\x00-\x20]/g, "").toLowerCase();
      assert.ok(!norm.startsWith("javascript:"), `no javascript: href after control-strip (got ${JSON.stringify(h)})`);
    }
    assert.ok(noUnsafeUrlAttr(root), "no unsafe scheme in any href/src");
  }

  // (b) Direct renderDocument on a synthetic model. The parser strips embedded
  // control chars before render.js ever sees them, so feeding an href that STILL
  // contains the control byte is the only seam that exercises the viewer's own
  // schemeOf() [\x00-\x20] stripping — the actual R2-2 fix.
  const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  const model = {
    diagnostics: [],
    children: [{
      kind: "paragraph",
      inlines: [
        { type: "link", href: "java" + TAB + "script:alert(1)", children: [{ type: "text", value: "a" }] },
        { type: "link", href: C1 + "javascript:alert(2)", children: [{ type: "text", value: "b" }] },
        { type: "link", href: "https://ok.example/p", children: [{ type: "text", value: "c" }] },
        { type: "link", href: "#sec", children: [{ type: "text", value: "d" }] },
        { type: "link", href: "sub/page.geml", children: [{ type: "text", value: "e" }] },
      ],
    }],
  };
  const anchors = [...renderDocument(model, document).querySelectorAll("a")];
  assert.equal(anchors[0].hasAttribute("href"), false, "TAB-obfuscated javascript: link is inert");
  assert.equal(anchors[1].hasAttribute("href"), false, "leading-C0 javascript: link is inert");
  assert.equal(anchors[2].getAttribute("href"), "https://ok.example/p", "https kept");
  assert.equal(anchors[3].getAttribute("href"), "#sec", "#anchor kept");
  assert.equal(anchors[4].getAttribute("href"), "sub/page.geml", "relative kept");
});

// --------------------------------------------------------------------------
// R2-6 — remote-media classified by SCHEME, not slash count. `https:/host`
// (ONE slash) normalizes to https://host in a browser and would auto-connect,
// so it must be gated exactly like a two-slash absolute URL — not mistaken for
// local media. Relative and data: media still load inline.
// --------------------------------------------------------------------------

await test("R2-6 media: single-slash & protocol-relative remote schemes are click-to-load, not auto-loaded", () => {
  for (const [src, why] of [["https:/host/beacon.png", "single-slash https"], ["//host/x.png", "protocol-relative"]]) {
    const root = render("![x](" + src + ")\n");
    const a = root.querySelector("a.geml-remote-media");
    assert.ok(a, `${why} → click-to-load remote-media link`);
    assert.equal(a.getAttribute("target"), "_blank", `${why}: opens in a new context`);
    const rel = a.getAttribute("rel") || "";
    assert.match(rel, /noopener/, `${why}: rel has noopener`);
    assert.match(rel, /noreferrer/, `${why}: rel has noreferrer`);
    assert.equal(hrefOf(a), src, `${why}: link carries the opt-in URL`);
    assert.equal(root.querySelector("img,audio,video"), null, `${why}: NO auto-loading media element`);
  }
  // Local/relative and data: still load inline — the gate is remote-only.
  const rel = render("![x](pic.png)\n");
  assert.equal(rel.querySelector("a.geml-remote-media"), null, "relative image not gated");
  assert.ok(rel.querySelector("img") && rel.querySelector("img").getAttribute("src") === "pic.png", "relative image inline");
  const data = render("![x](data:image/png;base64,iVBORw0KGgo=)\n");
  assert.equal(data.querySelector("a.geml-remote-media"), null, "data:image not gated");
  assert.ok(data.querySelector("img") && data.querySelector("img").getAttribute("src").startsWith("data:image/"), "data:image inline");
});

// --------------------------------------------------------------------------
// R2-3 — the code-graph fetchDoc in content.js shares the src-table's
// isSameOriginSrc confinement. Driven end-to-end through main(): a
// geml-code-graph diagram block becomes a .cg-mount[data-src]; upgradeCodeGraph
// → codeGraphWaves → buildCodeGraph → fetchDoc.
//
// SEAM NOTE (why the negatives are what they are): the code-graph path runs
// data-src through the renderer's own cgJoin() path-normalizer BEFORE fetchDoc.
// cgJoin collapses `//` → `/` and resolves `..`, so `//host`, a same-scheme
// absolute (`https://evil` on an https page) and `../escape` all relativize to
// same-origin / same-directory and never reach a foreign host — cgJoin, not the
// guard, stops those. The inputs that genuinely reach fetchDoc as an escape and
// are REFUSED by isSameOriginSrc are a cross-SCHEME absolute (http:// on an
// https page) and an absolute file:/// outside the doc directory; those are the
// guard-exercising negatives below. `//host` / `../` are kept as documented
// same-origin invariants. All mounts resolve to errors (no data-graph), so the
// draw runtime is a no-op under linkedom.
// --------------------------------------------------------------------------

// A same-origin sibling that loads but yields no drawable graph (container index
// with a #modules table lacking the module/doc columns → buildCodeGraph errors,
// so no data-graph is set and codeGraphRuntime stays a no-op). The point of the
// case is only that the sibling WAS fetched.
const CG_SIBLING = '=== meta\ncontainer = "x"\n===\n\n=== table {#modules format=csv header=1}\na, b\n1, 2\n===\n';

await test("R2-3 (http): code-graph fetchDoc fetches same-origin siblings (credentials omit); cross-origin is refused", async () => {
  const href = "https://site.test/docs/report.geml";
  const raw =
    '=== diagram {#g1 format=geml-code-graph src="sibling.geml"}\n===\n\n' +
    '=== diagram {#g2 format=geml-code-graph src="http://evil.example/g.geml"}\n===\n\n' +
    '=== diagram {#g3 format=geml-code-graph src="//evil.example/y.geml"}\n===\n';
  const ctx = await runMain({
    href, pathname: "/docs/report.geml", protocol: "https:", docRaw: raw,
    routes: { "https://site.test/docs/sibling.geml": CG_SIBLING },
    waitCodeGraph: true,
  });

  const cg = ctx.calls.filter((c) => c.url !== href); // drop the document read
  // fetchDoc ALLOWED the same-origin sibling — with credentials omitted.
  const sib = cg.find((c) => c.url === "https://site.test/docs/sibling.geml");
  assert.ok(sib, "same-origin sibling was fetched");
  assert.equal(sib.opts && sib.opts.credentials, "omit", "sibling fetch omits credentials");
  // The cross-scheme absolute genuinely reaches fetchDoc as a foreign origin and
  // is REFUSED — never requested (this is the isSameOriginSrc guard firing).
  assert.ok(!cg.some((c) => c.url === "http://evil.example/g.geml"), "cross-origin doc was never requested");
  // Belt: NO code-graph fetch ever leaves the document's origin (covers the
  // //host case, which cgJoin relativizes onto site.test rather than the foreign host).
  assert.ok(cg.length > 0 && cg.every((c) => { try { return new URL(c.url).host === "site.test"; } catch { return false; } }),
    "every code-graph fetch stayed on the document origin");
});

await test("R2-3 (file://): code-graph fetchDoc reads same-directory siblings; absolute/out-of-dir paths are refused", async () => {
  const href = "file:///C:/docs/report.geml";
  const raw =
    '=== diagram {#g1 format=geml-code-graph src="data.geml"}\n===\n\n' +
    '=== diagram {#g2 format=geml-code-graph src="file:///C:/Windows/win.ini"}\n===\n\n' +
    '=== diagram {#g3 format=geml-code-graph src="../secret.geml"}\n===\n';
  const ctx = await runMain({
    href, pathname: "/C:/docs/report.geml", protocol: "file:",
    bodyHtml: `<pre>${raw.replace(/</g, "&lt;")}</pre>`,
    routes: { "file:///C:/docs/data.geml": CG_SIBLING },
    waitCodeGraph: true,
  });

  const cg = ctx.calls; // file:// reads the document from the <pre>, so no doc fetch
  const sib = cg.find((c) => c.url === "file:///C:/docs/data.geml");
  assert.ok(sib, "same-directory sibling was fetched");
  assert.equal(sib.opts && sib.opts.credentials, "omit", "sibling fetch omits credentials");
  // The absolute out-of-directory file path genuinely reaches fetchDoc and is
  // REFUSED — never requested (isSameOriginSrc's file:// directory guard firing).
  assert.ok(!cg.some((c) => /win\.ini/i.test(c.url)), "absolute out-of-dir file path was never requested");
  // Belt: NO code-graph fetch escapes the document's own directory (covers the
  // ../escape case, which cgJoin resolves back inside file:///C:/docs/).
  assert.ok(cg.length > 0 && cg.every((c) => c.url.startsWith("file:///C:/docs/")),
    "every code-graph fetch stayed inside the document directory");
});

console.warn = _warn;
// ==========================================================================
// F — 页面布局（计划 F）：样式表是第二份不可信输入
//   F1  内含词的开放值进 CSS 前按形状放行，跳不出自己的规则
//   F2  状态值 / 块 id 进 class 名前被清洗
//   F3  component= 只在注册表**自有**属性里查，原型链上的名字画成默认
//   F4  状态名可以是 __proto__ / constructor，不污染原型、页照画
//   F5  frame 复用 × 嵌套是乘法：放置数超上限整页不画，退回默认，线性时间
//   F6  样式文件同源、无凭据、拒 HTML、拒越源重定向；跨域与 //host 的 embed 从不 fetch
//   F7  file:// 下入口里 ../../ 越出目录的路径连 bg 都不问
//   F8  超过 4 MB 的样式表当读不到
//   F9  诊断横幅里的样式表文本是 textContent，不是标记
// ==========================================================================

import { readFileSync } from "node:fs";
import { loadStylesheet, resolveStyle } from "../src/parse-entry.js";
import { renderBlock } from "../src/render.js";
import { renderPage, safeCssValue, classFor, PLACEMENT_CAP } from "../src/layout.js";
import { createState, COMPONENTS } from "../src/components.js";
import { loadPageStyle, STYLE_DOC_BYTES_CAP } from "../src/style-entry.js";

const FIX = new URL("../../../geml-parser/test/fixtures/style-page/", import.meta.url);
const F_PAGE = readFileSync(new URL("first-page.geml", FIX), "utf8");
const F_STYLE = readFileSync(new URL("first-page.style.geml", FIX), "utf8");
const F_ENTRY = '=== meta\nprofile = "geml-style/v1"\ndefault-style = "github.style.geml"\n===\n';
const fdom = () => parseHTML("<!doctype html><html><head></head><body></body></html>");
const fvm = (sheetText, docText) => {
  const model = parse(docText);
  const vm = resolveStyle(loadStylesheet(parse(sheetText)), [{ path: "page.geml", doc: model }]);
  return { vm, model };
};
const F_DOC = '=== text {#hdr}\nheader\n===\n=== table {#tree format=csv}\nname\na\n===\n=== text {#main}\nbody\n===\n';

await test("F1 CSS: open-domain box values are admitted by shape; braces, ;, quotes, url( and comments never reach the stylesheet", () => {
  for (const bad of ['0} body{display:none} .x{', "red; background: url(x)", '</style><script>1</script>', "1px solid #fff !important", 'attr(x "', "a /* b */", "@import x", ""]) {
    assert.equal(safeCssValue(bad), null, JSON.stringify(bad));
  }
  for (const ok of ["321px", "0", 0, "#1f2328", "1px solid #d0d7de", "rgb(36, 41, 47)", "0 8px", "calc(100% - 16px)", "bold"]) {
    assert.notEqual(safeCssValue(ok), null, String(ok));
  }
  const { vm, model } = fvm(
    '=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#s slots="text#hdr"}\n===\n' +
    '=== style-rule {#evil match="text#hdr" width="0} body{display:none} .x{" color="red; background: url(x)" padding=8px}\n===\n' +
    '=== style-rule {#evil2 match="text#hdr" when="$t=x" border="1px solid #000; } * { visibility: hidden"}\n===\n' +
    '=== style-state {#t type=scalar match="text#hdr" on=toggle init-value=y}\n===\n', F_DOC);
  const out = renderPage(vm, model, fdom().document, { renderBlock, labels: [], components: {}, state: null });
  assert.equal(out.unsafe.length, 3, out.unsafe.join("\n"));
  assert.match(out.css, /\.geml-b-hdr \{ padding: 8px \}/);
  assert.equal(/url\(|visibility|\bbody\s*\{/.test(out.css), false, out.css);
  for (const rule of out.css.split("\n")) if (rule && !rule.startsWith("@media")) assert.equal((rule.match(/[{}]/g) || []).length, 2, rule);
});

await test("F2 class names: state values and block ids are reduced to [A-Za-z0-9_-] before they reach a selector", () => {
  assert.equal(classFor('#a"b}c'), "geml-b-a_b_c");
  const { vm } = fvm('=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#s slots="text#hdr"}\n===\n=== style-state {#tab type=scalar match="text#hdr" on=select init-value=a}\n===\n', F_DOC);
  const { document } = fdom();
  const state = createState(vm, document);
  state.set("tab", 'x" } body { color: red } .y{');
  const cls = [...document.body.classList].find((c) => c.startsWith("geml-s-tab-"));
  assert.match(cls, /^geml-s-tab-[A-Za-z0-9_-]+$/, cls);
});

await test("F3 registry: component=constructor / __proto__ / toString render as the default, never call Object's methods", () => {
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const { vm, model } = fvm(`=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#s slots="text#hdr"}\n===\n=== style-rule {#r match="text#hdr" component=${name}}\n===\n`, F_DOC);
    const out = renderPage(vm, model, fdom().document, { renderBlock, labels: [], components: COMPONENTS, state: null });
    assert.ok(out.root, `${name}: ${out.error}`);
    assert.match(out.root.querector?.("[data-block]")?.textContent ?? out.root.textContent, /header/, name);
  }
});

await test("F4 state names: __proto__ and constructor as state ids neither pollute Object.prototype nor break the page", () => {
  const before = Object.keys(Object.prototype).length;
  const { vm, model } = fvm(
    '=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#s slots="table#tree"}\n===\n' +
    '=== style-state {#__proto__ type=scalar match="table#tree" on=toggle init-value=open}\n===\n' +
    '=== style-state {#constructor type=scalar match="table#tree" on=select init-value=a}\n===\n' +
    '=== style-rule {#r match="table#tree" when="$__proto__=closed, $constructor=b" width=0}\n===\n', F_DOC);
  const { document } = fdom();
  const state = createState(vm, document);
  state.set("__proto__", "closed");
  state.set("constructor", "b");
  const out = renderPage(vm, model, document, { renderBlock, labels: [], components: COMPONENTS, state });
  assert.ok(out.root, out.error);
  assert.match(out.css, /body\.geml-s-__proto__-closedbody\.geml-s-constructor-b \.geml-b-tree/);
  assert.equal(Object.keys(Object.prototype).length, before, "no enumerable key landed on Object.prototype");
  assert.equal(({}).polluted, undefined);
});

await test("F5 fan-out: a 12-level diamond of frames (4096 leaf placements) is refused past the cap, quickly, and falls back", () => {
  const K = 12;
  let sheet = '=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#s slots="#f0, #f0"}\n===\n';
  for (let i = 0; i < K; i++) sheet += `=== style-frame {#f${i} slots="${i + 1 < K ? `#f${i + 1}, #f${i + 1}` : "text#hdr"}"}\n===\n`;
  const { vm, model } = fvm(sheet, F_DOC);
  assert.deepEqual(vm.diagnostics.filter((d) => d.severity === "error"), [], "the checker is linear and finds nothing wrong — the blow-up is a render-time property");
  const t0 = Date.now();
  const out = renderPage(vm, model, fdom().document, { renderBlock, labels: [], components: {}, state: null });
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
  assert.match(out.error, new RegExp(`more than ${PLACEMENT_CAP}`));
  // and a page that stays under the cap still renders
  const small = fvm('=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#s slots="#a, #a"}\n===\n=== style-frame {#a slots="text#hdr, text#hdr"}\n===\n', F_DOC);
  const ok = renderPage(small.vm, small.model, fdom().document, { renderBlock, labels: [], components: {}, state: null });
  assert.equal(ok.root.querySelectorAll("[data-block]").length, 4);
});

await test("F6 (https) style files: same-origin only, credentials:'omit', HTML answers refused, off-origin redirects refused, cross-origin embeds never fetched", async () => {
  const href = "https://site.test/docs/page.geml";
  const evilSheet = '=== meta\nprofile = "geml-style/v1"\n===\n=== embed {#x src="https://evil.example/x.geml"}\n===\n=== embed {#y src="//evil.example/y.geml"}\n===\n' + F_STYLE;
  const ctx = await runMain({
    href, pathname: "/docs/page.geml", protocol: "https:", docRaw: F_PAGE,
    routes: { "https://site.test/docs/_index/index.geml": F_ENTRY, "https://site.test/docs/_index/github.style.geml": evilSheet },
  });
  assert.ok(ctx.document.querySelector(".geml-page"), "the page rendered (refused embeds are warnings)");
  const styleCalls = ctx.calls.filter((c) => c.url !== href);
  assert.ok(styleCalls.length >= 2 && styleCalls.every((c) => c.opts && c.opts.credentials === "omit"), "every style fetch is credentials:'omit'");
  assert.equal(ctx.calls.some((c) => c.url.includes("evil.example")), false, "cross-origin and //host embeds were never fetched");

  // The entry served as HTML (a pretty 404 with status 200): not a stylesheet.
  const html = await runMain({
    href, pathname: "/docs/page.geml", protocol: "https:", docRaw: F_PAGE,
    routes: { "https://site.test/docs/_index/index.geml": { text: "<!doctype html><p>not found</p>", ct: "text/html" } },
  });
  assert.equal(html.document.querySelector(".geml-page"), null);
  assert.ok(html.document.querySelector(".geml-doc"), "plain rendering");

  // The entry redirected off-origin: refused even though the request URL was same-origin.
  const redirected = await runMain({
    href, pathname: "/docs/page.geml", protocol: "https:", docRaw: F_PAGE,
    routes: { "https://site.test/docs/_index/index.geml": { text: F_ENTRY, url: "https://evil.example/index.geml" } },
  });
  assert.equal(redirected.document.querySelector(".geml-page"), null);
  assert.equal(redirected.calls.some((c) => c.url.includes("github.style.geml")), false, "nothing the redirected entry named was fetched");
});

await test("F7 (file://) the entry's ../../ escape resolves outside the document directory and is never asked of the background worker", async () => {
  const href = "file:///C:/docs/site/page.geml";
  const ctx = await runMain({
    href, pathname: "/C:/docs/site/page.geml", protocol: "file:", docRaw: F_PAGE,
    bodyHtml: `<pre>${F_PAGE.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`,
    files: {
      "file:///C:/docs/site/_index/index.geml": '=== meta\nprofile = "geml-style/v1"\ndefault-style = "../../secret.geml"\n===\n=== style-screen {#page slots="text#content"}\n===\n',
      "file:///C:/docs/secret.geml": '=== meta\nprofile = "geml-style/v1"\n===\n=== style-rule {#r match="text" color=red}\n===\n',
    },
  });
  assert.ok(ctx.asked.includes("file:///C:/docs/site/_index/index.geml"), "the same-directory entry went through the worker");
  assert.equal(ctx.asked.includes("file:///C:/docs/secret.geml"), false, "the escape was refused before any message was sent");
  assert.ok(ctx.document.querySelector(".geml-page"), "the entry itself is fine; the refused default-style is a warning");
});

await test("F8 size: a stylesheet over the byte cap is treated as unreadable, with a warning, not parsed", async () => {
  const site = "https://host.test/site/";
  const huge = '=== meta\nprofile = "geml-style/v1"\n===\n' + "%% ".padEnd(STYLE_DOC_BYTES_CAP + 10, "x") + "\n";
  const files = new Map([
    [site + "_index/index.geml", '=== meta\nprofile = "geml-style/v1"\ndefault-style = "huge.geml"\n===\n'],
    [site + "_index/huge.geml", huge],
  ]);
  const warn = console.warn; const warns = []; console.warn = (...a) => warns.push(a.join(" "));
  let page;
  try {
    page = await loadPageStyle({ docUrl: site + "page.geml", fetchText: async (u) => files.get(u) ?? null, model: parse(F_DOC), parse, loadStylesheet, resolveStyle });
  } finally { console.warn = warn; }
  assert.ok(warns.some((w) => /larger than/.test(w)), warns.join(" | "));
  assert.ok(page.vm.diagnostics.some((d) => d.code === "style-embed-not-expanded" && /huge\.geml/.test(d.message)));
});

await test("F9 banner: stylesheet text that reaches the diagnostics banner is text, never markup", async () => {
  const href = "https://site.test/docs/page.geml";
  const ctx = await runMain({
    href, pathname: "/docs/page.geml", protocol: "https:", docRaw: F_PAGE,
    routes: {
      "https://site.test/docs/_index/index.geml": F_ENTRY,
      "https://site.test/docs/_index/github.style.geml":
        '=== meta\nprofile = "geml-style/v1"\n===\n=== style-screen {#page slots="text#content"}\n===\n=== style-rule {#r match="text#content" scroll="<img src=x onerror=alert(1)>"}\n===\n',
    },
  });
  const banner = ctx.document.querySelector(".geml-diag-error");
  assert.ok(banner, "style-invalid-value is an error, so the banner shows");
  assert.match(banner.textContent, /onerror/);
  assert.equal(ctx.document.querySelector("img"), null, "the payload is text in the banner, not an element");
});


// ==========================================================================
// ROUND 6
// ==========================================================================

// V-1. For http(s) and file URLs a browser reads `\` as `/`, so `/\host`,
// `\\host` and `\/host` are the protocol-relative `//host`: off the page's
// origin, and on file:// a UNC host. The remote and open-redirect tests look
// at the URL as the browser reads it, not at the spelling.
await test("round 6: a backslash spelling of //host is remote — media is click-to-load, a link or embed gets no href", () => {
  for (const src of ["/\\evil.example/a.png", "\\\\evil.example/a.png", "\\/evil.example/a.png", "\\\\evil.example/clip.mp4"]) {
    const root = render(`![a](${src})\n`);
    // assert.ok, not assert.equal: a failing equal would serialise a DOM node,
    // which exhausts the heap under linkedom instead of naming the case.
    assert.ok(root.querySelector("img,audio,video") === null, `${src}: no auto-loading media element`);
    assert.ok(root.querySelector("a.geml-remote-media"), `${src}: a click-to-load link instead`);
  }
  for (const dest of ["/\\evil.example/x", "\\\\evil.example/x", "\\/evil.example/x"]) {
    const root = render(`see [l](${dest}) and [[${dest}.geml#s]].\n\n=== embed {src=${dest}.geml}\n===\n`);
    const live = [...root.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
    assert.deepEqual(live, [], `${dest}: no live href`);
  }
  // The parser keeps a control byte out of the model; a model built elsewhere
  // can still carry one between the two slashes.
  const { document } = parseHTML("<!doctype html><html><head></head><body></body></html>");
  const TAB = String.fromCharCode(9);
  const model = {
    diagnostics: [],
    children: [{
      kind: "paragraph",
      inlines: [
        { type: "link", href: "/" + TAB + "\\evil.example/x", children: [{ type: "text", value: "a" }] },
        { type: "image", src: " \\\\evil.example/a.png", alt: "b", attrs: {} },
      ],
    }],
  };
  const root = renderDocument(model, document);
  assert.equal(root.querySelector("a:not(.geml-remote-media)").hasAttribute("href"), false, "TAB between the slashes: still no href");
  assert.ok(root.querySelector("img") === null, "leading space before \\\\host: still click-to-load");
  // A backslash inside a path is still a path on this page.
  const local = render("![i](pics\\a.png)\n").querySelector("img");
  assert.ok(local && local.getAttribute("src") === "pics\\a.png", "pics\\a.png loads inline");
});

// V-6. Any named target can open a new browsing context — `_new`, or a name no
// window has yet — and hands the opened page window.opener and the referrer
// unless rel says otherwise. An author's `opener` asks for exactly that.
await test("round 6: every link with a target carries noopener noreferrer, and an author's opener token is dropped", () => {
  const root = render(
    "[t](https://e.com){target=_new} [u](https://e.com){target=foo rel=opener} " +
    "[v](https://e.com){target=_blank rel=\"opener nofollow\"} [w](https://e.com){target=_self rel=OPENER}\n",
  );
  const anchors = [...root.querySelectorAll("a[target]")];
  assert.equal(anchors.length, 4);
  for (const a of anchors) {
    const rel = (a.getAttribute("rel") || "").split(/\s+/);
    assert.ok(rel.includes("noopener") && rel.includes("noreferrer"), `${a.getAttribute("target")}: rel=${a.getAttribute("rel")}`);
    assert.ok(!rel.some((t) => t.toLowerCase() === "opener"), `${a.getAttribute("target")}: opener dropped`);
  }
  assert.ok(anchors[2].getAttribute("rel").split(/\s+/).includes("nofollow"), "the author's other tokens stay");
});

// A self-contained codemap document: one call edge, drawn from `@self`.
const CG_SELF = '=== meta\nentry = "#a"\n===\n\n=== code {#a}\n===\n\n=== code {#b}\n===\n\n' +
  "=== table {#calls format=csv header=1}\nfrom, to, kind\n#a, #b, call\n===\n\n" +
  "=== diagram {#g format=geml-code-graph src=@self}\n===\n";

// V-5. decodeURIComponent throws on a `%` that starts no escape. The fragment
// is decoded before the first paint, where a throw leaves the page as raw text;
// the file name is decoded for the code-graph upgrade, where it stops the graph.
await test("round 6: a stray % in the fragment or the file name still renders the page and its code graph", async () => {
  const escaped = [];
  const onRejection = (e) => escaped.push(e);
  process.on("unhandledRejection", onRejection);
  try {
    const hashed = await runMain({
      href: "https://site.test/docs/report.geml#%", hash: "#%", pathname: "/docs/report.geml", protocol: "https:",
      docRaw: "# Title\n\nbody text\n",
    });
    assert.equal(hashed.document.body.className, "geml-body", "the page rendered");
    assert.match(hashed.document.querySelector(".geml-doc")?.textContent ?? "", /body text/, "the whole document: `%` names no block");

    const named = await runMain({
      href: "https://site.test/docs/100%.geml", pathname: "/docs/100%.geml", protocol: "https:",
      docRaw: CG_SELF, waitCodeGraph: true,
    });
    const mount = named.document.querySelector(".cg-mount");
    assert.ok(mount && mount.hasAttribute("data-graph"), `the @self graph was built: ${mount?.textContent}`);
    await sleep(10);
    assert.deepEqual(escaped.map(String), [], "nothing escaped the paint");
  } finally {
    process.off("unhandledRejection", onRejection);
  }
});

// V-4. On a static file:// page the code-graph runtime loads its search index
// by appending `<script src=_index/search-index.js>` when the reader types. A
// script element a content script inserts runs in the PAGE's world, so a .js
// beside a .geml would execute — documents are data, never code. The extension
// tells the runtime not to; with no index and no /_search there is no box.
await test("round 6: a file:// code graph draws no search box and never appends a <script>", async () => {
  const ctx = await runMain({
    href: "file:///C:/repo/map.geml", pathname: "/C:/repo/map.geml", protocol: "file:",
    bodyHtml: `<pre>${CG_SELF.replace(/</g, "&lt;")}</pre>`, waitCodeGraph: true,
  });
  const mount = ctx.document.querySelector(".cg-mount");
  assert.ok(mount && mount.hasAttribute("data-graph"), "the graph itself still draws");
  assert.ok(ctx.document.querySelector("input.cg-search") === null, "no search box without a search source");
  assert.equal(ctx.document.querySelectorAll("script").length, 0, "no script element anywhere in the page");
});

// V-2. A media-asset's `src=` is document data — an https beacon, a
// `\\host\share` UNC path — and the player's <video> loads whatever it is given
// on open. The player resolves the src against the document that holds the
// asset and keeps it only on the page's origin (on file://, inside the page's
// directory).
await test("round 6: a file:// player loads only assets beside the page, and only their metadata on open", async () => {
  const DIR = "file:///C:/ep/";
  const cut = '=== meta\nprofile = "geml-media/v1"\n===\n\n==== media {#tl tracks="video:video" primary=video}\n\n' +
    "=== media-clip {#c1 track=video src=#a1 in=0 out=2}\n===\n\n" +
    "=== media-clip {#c2 track=video src=#a2 in=0 out=2}\n===\n\n" +
    "=== media-clip {#c3 track=video src=#a3 in=0 out=2}\n===\n\n====\n\n" +
    '=== media-asset {#a1 src="https://evil.example/opened?who=victim" kind=video duration=9}\n===\n\n' +
    "=== media-asset {#a2 src=\\\\evil.example\\share\\v.mp4 kind=video duration=9}\n===\n\n" +
    "=== media-asset {#a3 src=assets/ok.mp4 kind=video duration=9}\n===\n";
  const entry = '=== meta\nprofile = "geml-style/v1"\n===\n\n=== style-screen {#page component=player axis=column slots="media#tl"}\n===\n';
  const info = console.info; console.info = () => {};
  let ctx;
  try {
    ctx = await runMain({
      href: DIR + "cut.geml", pathname: "/C:/ep/cut.geml", protocol: "file:",
      bodyHtml: `<pre>${cut.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</pre>`,
      files: { [DIR + "_index/index.geml"]: entry },
    });
  } finally { console.info = info; }
  assert.ok(ctx.document.querySelector(".geml-player"), "the player was drawn");
  const layers = [...ctx.document.querySelectorAll("video,audio")];
  assert.deepEqual(layers.map((v) => v.getAttribute("src")), [DIR + "assets/ok.mp4"], "only the asset beside the page");
  assert.equal(layers[0].getAttribute("preload"), "metadata", "nothing but metadata until play");
});

console.log(`\n${passed} test(s) passed.`);
