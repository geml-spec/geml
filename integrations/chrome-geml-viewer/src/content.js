// Content script: detect a .geml document, parse it with the reference parser,
// render it to DOM, and upgrade math (KaTeX) and mermaid diagrams. Runs once at
// document_idle on URLs narrowed by include_globs in the manifest.

import { parse, codeGraphWaves, codeGraphRuntime } from "./parse-entry.js";
import { renderDocument, viewerDiagnostics } from "./render.js";
import { loadPage, paintPage } from "./page.js";
import { expandTransclusions } from "./transclude.js";
import { snapshot } from "./snapshot.js";
import { hasSrcTable, inlineSrcTables } from "./inline-src.js";
import { upgradeMath, upgradeMermaid, upgradeD2, upgradeGraphviz, upgradeCodeGraph } from "./upgrade.js";
import css from "./geml.css";
import katex from "katex";
import katexCss from "katex/dist/katex.css";

// Content types under which an http(s) response IS the raw .geml document.
// Raw hosts (raw.githubusercontent.com) and most static servers send
// text/plain; a server whose MIME table carries the IANA-registered type
// (text/vnd.geml, 2026-10-26) sends that, and Chrome shows both as plain text.
// A set, not a text/* prefix: text/html is a page about a .geml, never the
// document (see the guard in main).
const RAW_TYPES = new Set(["text/plain", "text/vnd.geml"]);

main();

async function main() {
  // include_globs matches any URL merely CONTAINING ".geml"; only act when the
  // path itself really ends in .geml/.gemlhistory. Content-type alone is NOT
  // enough: a text/plain response whose URL just contains ".geml" (e.g.
  // notes.geml.txt, or ?x=a.geml) could otherwise hijack any plain-text page.
  // A genuine .geml served as text/plain still renders — its path ends in .geml.
  const isGemlPath = /\.geml(history)?$/i.test(location.pathname);
  if (!isGemlPath) return;

  // The document must BE the raw .geml text — not an HTML page that merely has
  // .geml in its URL. GitHub's github.com/.../blob/....geml file *viewer* is a
  // full HTML document; without this guard readSource() would fetch that page's
  // HTML and parse GitHub's markup as GEML (garbage diagnostics). Over http(s)
  // the raw document arrives as one of RAW_TYPES (document.contentType carries
  // no parameters, so a `; charset=utf-8` never matters); a blob page is
  // text/html — skip it. file:// is always allowed (Chrome may label a local
  // .geml however it likes, and there readSource reads the <pre>).
  if (location.protocol !== "file:" && !RAW_TYPES.has(document.contentType)) return;

  let raw = await readSource();
  if (raw == null || raw.trim() === "") return;

  // §6: if any table loads from src=, fetch and inline it before parsing, so
  // data / compute / summary / chart / column-checking all run on inline data.
  // A src that fails to load is left external; the renderer shows a placeholder.
  if (hasSrcTable(raw)) {
    try {
      raw = await inlineSrcTables(
        raw,
        (src) => new URL(src, location.href).href,
        async (url) => {
          try {
            // M1: only load same-origin resources (and, on file://, only within
            // the document's own directory) and never with credentials, so a
            // crafted src= cannot exfiltrate cookies, reach a cross-origin host,
            // or read arbitrary local files. The code-graph fetchDoc below shares
            // this same isSameOriginSrc confinement (R2-3).
            if (!isSameOriginSrc(url)) return null;
            // A `file://` page is an opaque origin, so Chrome refuses this
            // script every read of a sibling file: the background worker reads
            // it (readText), under its own copy of the directory gate.
            if (location.protocol === "file:") return await readText(url);
            const r = await fetch(url, { credentials: "omit" });
            if (!r.ok) return null;
            if (r.url && !isSameOriginSrc(r.url)) return null; // redirect went off-origin
            // An HTML or XML page is no data file. Whether the body is usable is
            // judged by inlineSrcTables, per block: a table's test refused every
            // JSON body, and a `data` block's json file is one.
            const ct = r.headers.get("content-type") || "";
            if (/\b(html|xml)\b/i.test(ct)) return null;
            return await r.text();
          } catch {
            return null;
          }
        },
      );
    } catch (e) {
      console.error("[geml-viewer] src table inlining failed:", e);
    }
  }

  let model;
  try {
    model = parse(raw);
  } catch (e) {
    paintError(raw, e);
    return;
  }

  // Drop "cross-document not checked" warnings — a browser viewer limitation,
  // not a document problem. Real errors/warnings still show.
  model.diagnostics = viewerDiagnostics(model.diagnostics);

  // 页面布局（计划 F，page.js）：文档旁边有样式入口就按它画整页。没有、或它不认、或它有错，
  // 都退回下面今天的路径 —— 有错时多一条横幅说清楚。fetch 走 readText，和 src= 表、embed、
  // code-graph 同一道同源闸。
  let page = null;
  try {
    page = await loadPage({
      docUrl: location.href, raw, model,
      fetchText: async (url) => (isSameOriginSrc(url) ? await readText(url) : null),
    });
  } catch (e) {
    console.error("[geml-viewer] style entry failed:", e);
  }
  const paintStyled = (focus) => {
    const painted = paintPage(page, model, document, focus);
    if (painted.css != null && pageCss) pageCss.textContent = painted.css;
    return painted;
  };

  injectStyle();
  setTitleFromMeta(raw);

  // Render, optionally narrowed to the URL's `#id` (one block / a heading's
  // section — the client-side equivalent of `geml get #id`), then upgrade the
  // result. Repaint on `hashchange` so focusing / unfocusing a block is instant
  // with no reload. The model is parsed ONCE above; paint only re-renders and
  // re-upgrades the current DOM.
  const paint = async () => {
    const focus = decodedOr((location.hash || "").replace(/^#/, "")) || null;
    document.body.className = "geml-body";
    let usedLayout = false;
    if (page) {
      const painted = paintStyled(focus);
      usedLayout = painted.usedLayout;
      document.body.replaceChildren(painted.root);
    } else {
      document.body.replaceChildren(renderDocument(model, document, focus));
    }

    // Block transclusion (`=== embed`): the renderer painted degraded links; now
    // fetch same-origin targets and expand them in place. Must run BEFORE the
    // math/mermaid upgrades — borrowed content can carry math and diagrams, and
    // their placeholders have to exist when the upgraders scan the page. It sits
    // INSIDE paint because a repaint renders those placeholders again.
    if (!usedLayout && document.querySelector(".geml-transclusion-unexpanded")) {
      await expandTransclusions(document.body, {
        parse,
        docUrl: location.href,
        children: model.children,
        // Same confinement as the src= table fetch and the code-graph fetchDoc
        // above (M1 / R2-3): same-origin only, no credentials, no off-origin
        // redirects. An HTML content-type is never a GEML document — without the
        // check a pretty 404 page would render as GEML prose.
        fetchText: async (url) => {
          try {
            if (!isSameOriginSrc(url)) return null;
            return await readText(url);
          } catch {
            return null;
          }
        },
        // A reader toggling a section between its translation and its source
        // repaints it AFTER the upgrades below have run, which would leave the
        // rebuilt math and diagrams sitting there as their own source text.
        // Scoped to the element that changed, so the rest of the page is not
        // re-upgraded on every click.
        onPaint: (el) => upgradeIn(el),
      });
    }

    // Only offered once something was actually borrowed: a document with no
    // projection is already exactly what a snapshot of it would say, and a button
    // that does nothing is worse than no button.
    if (!usedLayout && document.querySelector(".geml-transclusion-expanded")) addExportButton(model);

    // Every upgrader below is a no-op when its root holds none of its
    // placeholders, so calling this for one repainted section costs a few
    // querySelectorAll and nothing else.
    const upgradeIn = async (root) => {
    upgradeMath(root, katex);
    // Mermaid is heavy (it dominated the old single bundle), so it lives in its
    // own chunk, loaded only when the document actually has a diagram — pages
    // without one never pay its parse/execute cost.
    if (root.querySelector(".geml-mermaid")) {
      const mermaid = await loadMermaid();
      if (mermaid) await upgradeMermaid(root, mermaid);
    }
    // The WASM engines (D2: Go→WASM + blob: worker; Graphviz: Emscripten WASM)
    // need CSP grants no extension page's CSP allows — each runs in its own
    // sandboxed iframe inside an offscreen document, created only when a page
    // actually has such a diagram.
    //
    // PARKED: only mermaid is popular enough to ship for now; render.js no
    // longer emits these placeholders. Re-enable checklist lives in build.mjs
    // ("PARKED ENGINES").
    // if (document.querySelector(".geml-d2")) {
    //   await upgradeD2(document, (sources) => renderViaSandbox("d2", sources));
    // }
    // if (document.querySelector(".geml-graphviz")) {
    //   await upgradeGraphviz(document, (sources) => renderViaSandbox("graphviz", sources));
    // }
    // geml-code-graph mounts: sibling codemap documents are fetched relative to
    // this page URL. On hosts whose page CSP restricts connect-src (e.g.
    // raw.githubusercontent.com), sibling fetches may be blocked — the mount
    // then degrades to a readable error instead of a graph.
    await upgradeCodeGraph(root, {
      waves: codeGraphWaves,
      parse,
      // Documents are data, never code: this is a content script, and a
      // <script> it appends runs in the page's main world, so the runtime must
      // not load a static search index that way. A file:// page then has no
      // search source, and the runtime leaves the search box out.
      runtime: (r) => codeGraphRuntime(r, { noScriptIndex: true }),
      selfName: decodedOr(location.pathname.split("/").pop() || ""),
      selfSource: raw,
      fetchDoc: async (rel) => {
        try {
          // R2-3: confine sibling-doc fetches exactly like the src= table fetch
          // above — same-origin over http(s), same-directory on file:// — so a
          // document-supplied `rel` cannot read arbitrary local files
          // (file:///etc/passwd), escape the directory (../), or beacon / SSRF a
          // cross-origin host. Refused fetches return null, which the code-graph
          // mount already degrades to a readable "sibling fetch blocked" error.
          const url = new URL(rel, location.href).toString();
          if (!isSameOriginSrc(url)) return null;
          const res = await fetch(url, { credentials: "omit" });
          if (!res.ok) return null;
          if (res.url && !isSameOriginSrc(res.url)) return null; // redirect went off-origin
          return await res.text();
        } catch { return null; }
      },
    });
    };

    await upgradeIn(document);
  };

  await paint();
  // Repaint when the #id changes (focus / unfocus a block) — no reload. Guarded
  // for the non-browser test env where there is no event target.
  if (typeof globalThis.addEventListener === "function") {
    globalThis.addEventListener("hashchange", () => { void paint(); });
  }
}

// A `%` that starts no escape (`#%`, `50%.geml`) makes decodeURIComponent
// throw, and a throw inside paint() leaves the page raw. The text as written is
// the best reading of it left.
function decodedOr(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

// Same-origin (and, for file:// documents, same-directory) guard for `src=`
// table fetches (M1). http(s): the resolved URL must share the document's
// origin — root-relative and ../ paths that stay on-site work, absolute
// cross-origin URLs do not. file://: every file: URL has an opaque ("null")
// origin, so an origin match is useless; instead require the URL to sit inside
// the document's own directory — no ../ escape, no absolute file:///… reads.
// On a `file://` page a content script's own fetch is blocked by CORS (opaque
// origin), so the read goes through the background worker, which re-checks the
// same confinement. Everywhere else a direct fetch is both allowed and cheaper.
async function readText(url) {
  if (location.protocol !== "file:") {
    const r = await fetch(url, { credentials: "omit" });
    if (!r.ok) return null;
    if (r.url && !isSameOriginSrc(r.url)) return null; // redirect went off-origin
    const ct = r.headers.get("content-type") || "";
    return /\bhtml\b/i.test(ct) ? null : await r.text();
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: "geml-read-file", url });
    return res?.ok ? res.text : null;
  } catch {
    return null;
  }
}

function isSameOriginSrc(url) {
  let u, base;
  try { u = new URL(url); base = new URL(location.href); } catch { return false; }
  if (base.protocol === "file:") {
    if (u.protocol !== "file:") return false;
    const dir = base.href.slice(0, base.href.lastIndexOf("/") + 1);
    return u.href.startsWith(dir);
  }
  return u.origin === base.origin && (u.protocol === "http:" || u.protocol === "https:");
}

// Ask the background worker to inject dist/mermaid.chunk.js into this tab's
// isolated world (it sets globalThis.__GEML_MERMAID__), then hand it back.
// executeScript rather than import(): a content script's dynamic import() is
// subject to the page CSP, which e.g. raw.githubusercontent.com sets to
// `default-src 'none'`. A load failure degrades to the diagram's source text.
async function loadMermaid() {
  if (globalThis.__GEML_MERMAID__) return globalThis.__GEML_MERMAID__;
  try {
    const r = await chrome.runtime.sendMessage({ type: "geml-load-mermaid" });
    if (!r || !r.ok) throw new Error(r && r.error ? r.error : "no response from background worker");
  } catch (e) {
    console.error("[geml-viewer] mermaid chunk load failed:", e);
    return null;
  }
  return globalThis.__GEML_MERMAID__ ?? null;
}

// Render diagram sources via the extension's offscreen document. Two hops:
// first ask the background worker to create the offscreen document (it hosts
// sandboxed iframes running the WASM engines — the only MV3 contexts whose CSP
// may allow what they need: D2's blob: worker, Graphviz's WASM instantiation),
// then send the batched engine-keyed render request, which the OFFSCREEN page
// answers (bg deliberately ignores it). Any failure degrades to per-source
// errors so the upgrade keeps the source text visible.
async function renderViaSandbox(engine, sources) {
  try {
    const up = await chrome.runtime.sendMessage({ type: "geml-offscreen-ensure" });
    if (!up || !up.ok) throw new Error(up && up.error ? up.error : "no response from background worker");
    const r = await chrome.runtime.sendMessage({ type: "geml-sandbox-render", engine, sources });
    if (!r || !Array.isArray(r.results)) {
      throw new Error(r && r.error ? r.error : "no response from offscreen document");
    }
    return r.results;
  } catch (e) {
    console.error(`[geml-viewer] ${engine} render via extension failed:`, e);
    return sources.map(() => ({ error: String(e && e.message ? e.message : e) }));
  }
}

// Prefer the original bytes (fetch); fall back to the rendered plain-text DOM.
async function readSource() {
  // file:// is a unique origin: fetch() is blocked by CORS, so read the DOM
  // directly (the page is shown as plain text in a <pre>). Only fetch over http(s).
  if (location.protocol !== "file:") {
    try {
      const r = await fetch(location.href);
      if (r.ok) return await r.text();
    } catch {
      /* fall through to the DOM */
    }
  }
  const pre = document.querySelector("pre");
  if (pre) return pre.textContent;
  return document.body ? document.body.innerText : null;
}

// 页的 CSS（layout.js 生成：每块的 box、variant）住在自己的 <style> 里，每次 paint 重写。
let pageCss = null;

function injectStyle() {
  const style = document.createElement("style");
  style.textContent = css + "\n" + rewriteKatexFonts(katexCss);
  document.head.appendChild(style);
  if (!pageCss) {
    pageCss = document.createElement("style");
    pageCss.id = "geml-page-css";
    document.head.appendChild(pageCss);
  }
}

// KaTeX's CSS references url(fonts/KaTeX_*.woff2); point those at the copies
// exposed via web_accessible_resources.
function rewriteKatexFonts(cssText) {
  const base = chrome.runtime.getURL("dist/fonts/");
  return cssText.replace(/url\(([^)]*?)fonts\/(KaTeX[^)]+?)\)/g, (_m, _p, f) => `url(${base}${f})`);
}

function setTitleFromMeta(raw) {
  const m = /^\s*title\s*=\s*"([^"]+)"/m.exec(raw);
  if (m) document.title = m[1];
}

function paintError(raw, e) {
  injectStyle();
  document.body.className = "geml-body";
  const doc = document.createElement("div");
  doc.className = "geml-doc";
  const banner = document.createElement("div");
  banner.className = "geml-diag geml-diag-error";
  banner.textContent = `GEML could not be parsed: ${e && e.message ? e.message : e}`;
  const pre = document.createElement("pre");
  pre.textContent = raw;
  doc.append(banner, pre);
  document.body.replaceChildren(doc);
}


/**
 * Hand what is on screen to a tab that can save it.
 *
 * Not a download from here: this page is served with a bare `sandbox` CSP, which
 * withholds `allow-downloads`, so a download started in this document is inert —
 * isolated world or not, because the document is what is sandboxed. The
 * extension's own page is a different origin and saves normally, and opening it
 * needs no permission at all.
 */
function addExportButton(model) {
  if (document.querySelector(".geml-export-btn")) return;
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "geml-export-btn";
  btn.textContent = "Export snapshot";
  btn.title = "Freeze what this page is showing as Markdown";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      const { md, untranslated } = snapshot(model, document.body);
      const name = (location.pathname.split("/").pop() || "snapshot").replace(/\.geml$/i, "") + ".md";
      await chrome.runtime.sendMessage({ type: "geml-export-snapshot", md, name, untranslated });
    } finally {
      btn.disabled = false;
    }
  });
  document.body.appendChild(btn);
}

