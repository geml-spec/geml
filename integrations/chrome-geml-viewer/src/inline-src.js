// Render-time inlining of `src=` content (§6 tables; GEP-0005 data blocks).
// A `table` with `src="file.csv"` or a `data` block with `src="file.jsonl"`
// has no inline body; this rewrites the GEML source so each such block
// carries the fetched content inline. A normal parse then handles data,
// compute, summary, chart, verification and column-name checking — no
// special render path needed.
//
// Pure: URL resolution and fetching are injected, so this has no browser
// dependency and is unit-testable.

const BLOCK_OPEN = /^(=+)\s+(table|data|view)\b(.*)$/;

// A `view` (GEP-0012) may derive from a data FILE, but it takes NO body — so
// the inlining above cannot give it one. It gets a sibling instead: the fetched
// rows become a `table` of facts placed before it, and the view's `src=` is
// repointed at that table's id. Without this a `view {src=rows.csv}` rendered
// EMPTY in the browser: the parse has no filesystem, so it warned
// `unchecked-cross-document-reference` and published a relation with no columns,
// while the same document rendered fully through the CLI.
let factsSeq = 0;
function factsId(attrs) {
  const own = /\{[^}]*#([A-Za-z0-9_-]+)/.exec(attrs);
  return own ? `${own[1]}-src` : `view-src-${++factsSeq}`;
}

// A `src=` carrying a `#` names a BLOCK, not a file, and this module only
// knows how to fetch files. Handing one to fetch() drops the fragment at the
// HTTP layer, so `src=A.geml#fy` returned the whole of A.geml, looksTabular
// said yes to it (it is text, and starts with neither `<` nor `{`), and the
// entire document — meta block, headings and all — was inlined as that table's
// body. A same-document `src=#id` is the parser's own job; a cross-document one
// needs a resolver this module does not have, and the parser reports it
// unresolved. Either way: leave the block alone.
const namesABlock = (src) => src.includes("#");

// A `data` block's `src=` is a ROUTE (§3.2, §3.3), as a `code` block's is: a
// file, optionally narrowed to lines by `#L<start>` or `#L<start>-<end>`,
// 1-based and inclusive. That fragment names lines of the FILE, not a block,
// so the file is this module's to fetch and slice — `src=log.jsonl#L3-8` was
// taken for a block address and never loaded. Any other fragment on a data
// route is an error the parser reports (`bad-source-range`); it is not fetched.
const LINE_RANGE = /^L(\d+)(?:-(\d+))?$/;
function dataRoute(src) {
  const hash = src.indexOf("#");
  if (hash < 0) return { path: src, from: 1, to: 0 };
  const m = LINE_RANGE.exec(src.slice(hash + 1));
  if (!m) return null;
  const from = Number(m[1]);
  return { path: src.slice(0, hash), from, to: m[2] === undefined ? from : Number(m[2]) };
}

// The file a block's `src=` names and the lines it takes (`to` 0 = all of
// them), or null when it names no file this module can fetch.
function fileRoute(type, src) {
  if (type === "data") return dataRoute(src);
  return namesABlock(src) ? null : { path: src, from: 1, to: 0 };
}

// The lines a route takes, as the parser slices them: a trailing newline ends
// the last line and is not one more. null when the file has no such lines —
// the block then stays external rather than showing a shorter slice.
function sliceRoute(text, { from, to }) {
  if (to === 0) return text;
  if (from < 1 || to < from) return null;
  const all = text.replace(/\r\n?/g, "\n").split("\n");
  if (all.length > 0 && all[all.length - 1] === "") all.pop();
  if (to > all.length) return null;
  return all.slice(from - 1, to).join("\n");
}

// The one real `src=` attribute in an open line's attribute text, or null.
// `src=` takes a quoted string OR a bare word — §4's attribute grammar makes
// both a string, so `src=data.csv` and `src="data.csv"` are the same model.
// Two guards a bare \bsrc= regex lacks: the token must start at an attribute
// boundary (start of text, whitespace, or `{`), and it must sit OUTSIDE any
// quoted value — `caption="see src=x"` is prose, not an attribute (§4 strings
// are "-delimited and cannot contain a `"`, so quote parity decides).
export function findSrc(attrs) {
  const re = /(^|[\s{])(src\s*=\s*(?:"([^"]*)"|([^\s}"]+)))/g;
  for (let m; (m = re.exec(attrs)); ) {
    const start = m.index + m[1].length;
    if (((attrs.slice(0, start).match(/"/g) ?? []).length & 1) === 0) {
      return { value: m[3] ?? m[4], start, end: start + m[2].length };
    }
  }
  return null;
}

// The declared format= (same boundary + quote-parity discipline), or null.
function findFormat(attrs) {
  const re = /(^|[\s{])format\s*=\s*(?:"([^"]*)"|([^\s}"]+))/g;
  for (let m; (m = re.exec(attrs)); ) {
    const start = m.index + m[1].length;
    if (((attrs.slice(0, start).match(/"/g) ?? []).length & 1) === 0) return m[2] ?? m[3];
  }
  return null;
}

export function hasSrcTable(raw) {
  return raw
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .some((l) => {
      const m = BLOCK_OPEN.exec(l);
      const src = m ? findSrc(m[3]) : null;
      return src != null && fileRoute(m[2], src.value) !== null;
    });
}

// Cheap guard for `src` responses that obviously aren't tabular data — an HTML
// error page or a JSON error body. A fetched body that fails this is treated as
// "not loaded" (placeholder) instead of being parsed into a garbage table.
// Plain-text errors can't be told apart from CSV and are intentionally not caught.
export function looksTabular(text) {
  const t = (text || "").replace(/^﻿/, "").trimStart();
  if (t === "") return false;
  if (t[0] === "<") return false; // HTML / XML
  if (t[0] === "{" || t[0] === "[") {
    try { JSON.parse(t); return false; } catch { /* not JSON — may be CSV */ }
  }
  return true;
}

// The format a `data` block's source file is read under when it declares
// none: the one its extension names (§3.2), `json` for any other.
function dataFormatOf(path) {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
  if (ext === "yaml" || ext === "yml") return "yaml";
  return ext === "jsonl" || ext === "csv" || ext === "tsv" ? ext : "json";
}

// The data-block twin of looksTabular: only inline what the declared format
// actually accepts, so an HTML error page never lands inside a data body.
function parsesAsData(text, fmt) {
  const body = (text || "").replace(/^﻿/, "");
  if (fmt === "json") { try { JSON.parse(body); return true; } catch { return false; } }
  if (fmt === "jsonl") {
    const lines = body.replace(/\r\n?/g, "\n").split("\n").filter((l) => l.trim() !== "");
    if (lines.length === 0) return false;
    try { for (const l of lines) JSON.parse(l); return true; } catch { return false; }
  }
  // §3.2: delimited text has no grammar to fail, so it is judged as a table's
  // file is — an HTML error page or a JSON error body is not it.
  if (fmt === "csv" || fmt === "tsv") return looksTabular(body);
  // The yaml subset is the parser's to judge, and it reports what lies outside
  // it; what is refused here is markup — an HTML or XML page in place of a file.
  if (fmt === "yaml") return body.trim() !== "" && !/^\s*</.test(body);
  return false; // engine-less formats stay external — the parser would not verify them anyway
}

// A fence longer than any run of `=` the fetched body contains. Fetched `src=`
// content is DATA — but it was inlined between the host's own fences, so a body
// line of `===` closed the table right there and everything after it parsed as
// top-level blocks of the TRUSTED document: a `=== embed` the host never wrote,
// pulling in a same-origin file the reader never asked for. GEML's long fences
// contain short ones (§3), so a fence one longer than the body's longest run
// keeps every `=` line inside the block, as a cell.
export function fenceFor(base, body) {
  let n = base.length;
  for (const l of body.split("\n")) {
    const t = l.replace(/\s+$/, "");
    if (/^=+$/.test(t) && t.length >= n) n = t.length + 1;
  }
  return "=".repeat(n);
}

// A labeled fence — `=== #id`, a `=` run of any length and an id — closes its
// block WHATEVER the opening fence's length (§3), so no fence fenceFor can pick
// keeps such a line inside the block. A fetched body holding a line of that
// shape is therefore not inlined at all: with `=== #d` in a csv read for
// `=== data {#d src=…}`, everything after that line became blocks of the host
// document — a heading, a link, an `embed` the host never wrote. The block
// stays external and the page shows its placeholder.
const LABELED_CLOSE_LINE = /^={3,}[ \t]*#\S+[ \t]*$/m;
export function holdsLabeledClose(body) {
  return LABELED_CLOSE_LINE.test((body || "").replace(/\r\n?/g, "\n"));
}

// resolveUrl(src) -> absolute URL string. fetchText(url) -> Promise<string|null>
// (null = could not load; the block is then left external for the renderer to
// show a placeholder).
export async function inlineSrcTables(raw, resolveUrl, fetchText) {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = BLOCK_OPEN.exec(lines[i]);
    const src = m ? findSrc(m[3]) : null;
    const route = src ? fileRoute(m[2], src.value) : null;
    if (!route) { out.push(lines[i]); continue; }

    const fence = m[1];
    const type = m[2];
    let j = i + 1; // find the matching close fence: an equal-length run of '='
    for (; j < lines.length; j++) {
      const t = lines[j].replace(/\s+$/, "");
      if (/^=+$/.test(t) && t.length === fence.length) break;
    }

    let text = null;
    try { text = await fetchText(resolveUrl(route.path)); } catch { text = null; }
    if (typeof text === "string") text = sliceRoute(text.replace(/^\uFEFF/, ""), route);

    // Which engine will read the inlined body: an explicit format= wins,
    // else the source extension names it (mirroring the parser's rule).
    const declared = findFormat(m[3]);
    const fmt = declared ?? (type === "data" ? dataFormatOf(route.path) : null);
    // Each block judges its own body here, where its type is known: a `table`
    // and a `view` over a data file take delimited text (an HTML page or a
    // JSON error body is not it), a `data` block what its engine accepts. A
    // fetcher that judged them all as tables refused every `.json` data file.
    const usable = text != null && text.trim() !== "" && !holdsLabeledClose(text)
      && (type === "table" || type === "view" ? looksTabular(text) : parsesAsData(text, fmt));

    if (usable) {
      // Strip exactly the matched attribute (and the whitespace run before it)
      // by index — a second regex pass could hit a `src=` lookalike elsewhere.
      let s = src.start;
      while (s > 0 && /\s/.test(m[3][s - 1])) s--;
      let attrs = m[3].slice(0, s) + m[3].slice(src.end);
      // A jsonl body inlined WITHOUT its format= would be read as json and
      // fail verification — inject the format the extension implied.
      if (type === "data" && declared === null && fmt !== "json") {
        attrs = /\}\s*$/.test(attrs)
          ? attrs.replace(/\}\s*$/, (t) => ` format=${fmt}` + t).replace(/\{\s+format=/, "{format=")
          : `${attrs} {format=${fmt}}`;
      }
      const body = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
      const f = fenceFor(fence, body); // see fenceFor: the body chooses the fence, not the host
      if (type === "view") {
        // Facts first, then the view that derives from them. `header=1` and the
        // delimiter come from the same extension rule the parser applies, and
        // any `format=`/`delim=`/`header=` the author wrote on the view moves to
        // the table with the body it describes.
        const id = factsId(m[3]);
        const bodyAttrs = [...attrs.matchAll(/\s(?:format|delim|header)=(?:"[^"]*"|[^\s}]+)/g)].map((x) => x[0].trim());
        const declaredFormat = /\bformat=/.test(bodyAttrs.join(" "));
        const fromExt = /\.tsv$/i.test(src.value) ? "tsv" : "csv";
        const tableAttrs = [`#${id}`, ...(declaredFormat ? [] : [`format=${fromExt}`, "header=1"]), ...bodyAttrs].join(" ");
        out.push(`${f} table {${tableAttrs}}`);
        out.push(body);
        out.push(f);
        out.push("");
        // `src=` goes back where the author's was: inside the object, at the
        // end, so the id it declared stays first and the line still reads like
        // the one they wrote.
        const viewAttrs = attrs.replace(/\s(?:format|delim|header)=(?:"[^"]*"|[^\s}]+)/g, "").trim();
        out.push(/\}$/.test(viewAttrs)
          ? `${fence} view ${viewAttrs.replace(/\s*\}$/, ` src=#${id}}`)}`
          : `${fence} view {src=#${id}}`);
        out.push(fence);
        i = j;
        continue;
      }
      out.push(f + " " + type + attrs);
      out.push(body);
      out.push(f);
    } else {
      for (let k = i; k <= j && k < lines.length; k++) out.push(lines[k]); // keep original
    }
    i = j;
  }
  return out.join("\n");
}
