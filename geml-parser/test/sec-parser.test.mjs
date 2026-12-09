// Security regression tests for the geml-parser core (branch sec/audit-fixes).
//
// Each test PINS the secure behavior of a landed audit fix so the hole cannot
// silently reopen, and asserts that legitimate inputs still work. Everything is
// in-process against the compiled API — EXCEPT M2 (resolver confinement), whose
// guard lives in the CLI-only `resolverFor()` (not exported), so that one drives
// a single short-lived `geml check` (as test/cli.test.mjs does; no ports).
import { parse, renderHtml, serialize, mdToGeml, gemlToMd, translateBlocks } from "../dist/geml.js";
import { save, verify, firstChangedContent } from "../dist/history.js";
import { schemeOf as r7schemeOf, isSafeUrl as r7isSafeUrl } from "../dist/inline.js";
import { configure as configureMcp, handleLine as mcpLine } from "../dist/mcp.js";
import { nfd } from "../dist/attrs.js";
import { buildStatechart, mermaidOf } from "../dist/statechart.js";
import { statechartSvg, statechartSvgDataUrl, wrapLabel } from "../dist/statechart-svg.js";
import { checkForm } from "../dist/form-check.js";
import { profileIoFor } from "../dist/host-fs.js";
import { buildPlan } from "../dist/media-verbs.js";
import { BORROWED_CELLS } from "../dist/bounds.js";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdtempSync, mkdirSync, rmSync, existsSync, symlinkSync, lstatSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok", name); }

// ---------------------------------------------------------------------------
// C1 — note class attribute XSS (render.ts classAttr)
// ---------------------------------------------------------------------------
// A `.class` token is document-author-controlled; a crafted one must not be able
// to break out of the class="" attribute and inject an event handler.

test("C1: a crafted note class cannot break out of the class attribute (XSS)", () => {
  const html = renderHtml(parse('=== note {.x" onmouseover="alert(1)}\nbody\n===\n'), { source: "x.geml" });
  const m = html.match(/<aside\b[^>]*>/);
  assert.ok(m, "note rendered as an <aside>");
  const tag = m[0];
  // No event-handler attribute reached the HTML, and the attacker payload did
  // not survive as an attribute value.
  assert.doesNotMatch(html, /onmouseover=/, "no onmouseover= attribute anywhere");
  assert.ok(!html.includes("alert(1)"), "the payload was stripped (no `alert(1)`)");
  // The class value contains ONLY safe HTML class-token characters — the crafted
  // quote / space / parens were removed by classAttr's [A-Za-z0-9_-] sanitize.
  const cls = tag.match(/class="([^"]*)"/)[1];
  assert.match(cls, /^[A-Za-z0-9_ -]*$/, `class value sanitized, got: ${cls}`);
  const tokens = cls.split(/\s+/);
  assert.ok(tokens.includes("callout"), "keeps the base `callout` class");
  assert.ok(tokens.includes("note"), "keeps the block-type `note` class");
});

test("C1: a legitimate .warning class still renders as a class token", () => {
  const html = renderHtml(parse('=== note {.warning}\nheads up\n===\n'), { source: "x.geml" });
  const cls = html.match(/<aside\b[^>]*class="([^"]*)"/)[1];
  assert.ok(cls.split(/\s+/).includes("warning"), `.warning preserved as a class, got: ${cls}`);
});

// ---------------------------------------------------------------------------
// H1 — URL scheme allowlist (inline.ts isSafeUrl / classifyDest / image src)
// ---------------------------------------------------------------------------
// javascript:, data:text/html, … at an href/src sink are script-injection /
// local-read vectors and must be neutralized at the parse layer; http(s),
// relative, anchor, cross-doc, mailto:, tel: and data:image/* must survive.
const H1_DOC = [
  "[a](javascript:alert(1))", "",
  "[b](JaVaScRiPt:alert(1))", "",
  "[c](data:text/html,<script>bad</script>)", "",
  "![i](javascript:alert(2))", "",
  "# Sec {#sec}", "",
  "[ok1](https://example.com/p)", "",
  "[ok2](foo/bar)", "",
  "[ok3](#sec)", "",
  "[ok4](other.geml#frag)", "",
  "[ok5](mailto:a@b.com)", "",
  "[ok6](tel:+15551234)", "",
  "![ok7](data:image/png;base64,iVBORw0KGgo)",
].join("\n");
const H1 = renderHtml(parse(H1_DOC), { source: "x.geml" });

test("H1: dangerous URL schemes are neutralized (no js:/data:text-html at the sink)", () => {
  assert.doesNotMatch(H1, /href="javascript:/i, "no javascript: href");
  assert.doesNotMatch(H1, /src="javascript:/i, "no javascript: src");
  assert.ok(!H1.includes("data:text/html"), "no data:text/html anywhere in the output");
  assert.ok(!H1.includes("<script>bad"), "the data:text/html script body never reaches the HTML");
  // The three script-scheme links render inert (href defaulted to `#`), text kept.
  assert.match(H1, /<a href="#">a<\/a>/, "javascript: link inert, visible text kept");
  assert.match(H1, /<a href="#">b<\/a>/, "mixed-case JaVaScRiPt: link inert");
  assert.match(H1, /<a href="#">c<\/a>/, "data:text/html link inert");
  assert.match(H1, /<img class="media" src="" alt="i">/, "javascript: image src emptied");
});

test("H1: legitimate URLs and references still produce a working href/src", () => {
  assert.match(H1, /href="https:\/\/example\.com\/p"/, "https kept");
  assert.match(H1, /href="foo\/bar"/, "relative path kept");
  assert.match(H1, /href="#sec"/, "in-document anchor kept");
  assert.match(H1, /href="other\.html#frag"/, "cross-doc ref rewritten .geml -> .html");
  assert.match(H1, /href="mailto:a@b\.com"/, "mailto: kept");
  assert.match(H1, /href="tel:\+15551234"/, "tel: kept");
  assert.match(H1, /src="data:image\/png;base64,iVBORw0KGgo"/, "data:image/* media kept");
});

// ---------------------------------------------------------------------------
// H2 — table merged-cell span clamp (table.ts + render.ts coverage sweep)
// ---------------------------------------------------------------------------
// An oversized span must be clamped to the real grid so it can neither drive an
// O(hugerows x hugecols) coverage loop nor emit an absurd rowspan/colspan.
// (A CSV table's first row is the header, so header=1 + 2 body rows gives a true
// 2x2 body grid for r1c1 to span.)

test("H2: `span=` was withdrawn — no attribute value reaches the HTML as a cell span", () => {
  // This once clamped a giant `r1c1:9999999x9999999` to the grid, the fix for a
  // render-time blowup. The attribute is gone from §6 and the parser, so the
  // surface is gone with it — but a leftover `span=` in an old document must
  // stay INERT rather than quietly coming back as a merged cell.
  const src = '=== table {#t format=csv header=1 span="r1c1:9999999x9999999"}\nH1, H2\na, b\nc, d\n===\n';
  const t0 = Date.now();
  const html = renderHtml(parse(src), { source: "x.geml" });
  assert.ok(Date.now() - t0 < 5000, "render completed promptly");
  assert.ok(!html.includes("9999999"), "the oversized value never reaches the HTML");
  assert.doesNotMatch(html, /rowspan=|colspan=/, "a withdrawn attribute emits no span at all");
});

// ---------------------------------------------------------------------------
// M5 — nesting cap (geml.ts parser guard + render.ts depth guard)
// ---------------------------------------------------------------------------
// MAX_NESTING = 256 in BOTH parser and renderer. Input far past the cap must
// return a diagnostic (never a stack overflow) and render without a RangeError.
// The guard caps the model, so behavior is identical for any depth > 256; we use
// depths unmistakably past the cap yet fast. (20000 typed blocks is a 400MB input
// the reference parser rescans super-linearly (~100s) — a cost, not a vuln — so
// the block case uses 1000; both are ~4x-20x the cap.)
const nestedList = (d) => {
  const rows = [];
  for (let k = 0; k < d; k++) rows.push(" ".repeat(k) + "- i" + k);
  return rows.join("\n") + "\n";
};
const nestedBlocks = (d) => {
  let s = "=".repeat(d + 2) + " note\nbody\n" + "=".repeat(d + 2); // innermost = longest fence
  for (let k = d - 1; k >= 1; k--) { const f = "=".repeat(k + 2); s = f + " note\n" + s + "\n" + f; }
  return s + "\n";
};
const nestingErrs = (doc) => doc.diagnostics.filter((x) => x.severity === "error" && /nesting too deep/.test(x.message));

test("M5: deeply nested lists (5000) parse to a diagnostic and render without RangeError", () => {
  const doc = parse(nestedList(5000));
  const errs = nestingErrs(doc);
  assert.ok(errs.length >= 1, "parse reports a nesting-too-deep error (not a stack overflow)");
  assert.match(errs[0].message, /list nesting too deep \(max 256\)/);
  const html = renderHtml(doc, { source: "x.geml" }); // must not throw RangeError
  assert.ok(typeof html === "string" && html.length > 0, "render returned HTML");
});

test("M5: deeply nested typed blocks (1000) parse to a diagnostic; render bails via the guard div", () => {
  const doc = parse(nestedBlocks(1000));
  const errs = nestingErrs(doc);
  assert.ok(errs.length >= 1, "parse reports a nesting-too-deep error");
  assert.match(errs[0].message, /block nesting too deep \(max 256\)/);
  const html = renderHtml(doc, { source: "x.geml" }); // must not throw RangeError
  assert.match(html, /class="render-error">block nesting too deep/, "render depth guard fired (div, not a throw)");
});

test("M5: a normally-nested document parses and renders fully with no nesting diagnostic", () => {
  const list = parse("- a\n  - b\n    - c\n");
  assert.equal(nestingErrs(list).length, 0, "shallow list: no nesting diagnostic");
  const listHtml = renderHtml(list, { source: "x.geml" });
  assert.match(listHtml, /<ul>/, "list rendered");
  assert.ok(listHtml.includes("c"), "deepest item present");

  const blocks = parse("=== note {#o}\nouter\n\n==== note {#i}\ninner\n====\n===\n");
  assert.equal(nestingErrs(blocks).length, 0, "shallow nested blocks: no nesting diagnostic");
  const bHtml = renderHtml(blocks, { source: "x.geml" });
  assert.doesNotMatch(bHtml, /block nesting too deep/, "no render guard for a shallow document");
  assert.ok(bHtml.includes("inner"), "nested block content rendered");
});

// ---------------------------------------------------------------------------
// M2 — cross-document resolver confinement (geml.ts resolverFor, CLI path)
// ---------------------------------------------------------------------------
// resolverFor() confines cross-doc reads to the input file's subtree, so a
// crafted document cannot turn `geml check` into an arbitrary-file read oracle.
// resolverFor is not exported, so this drives the real CLI once (no ports).

test("M2: cross-doc refs escaping the base subtree are refused even though the target exists", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-sec-m2-"));
  try {
    const base = join(root, "base");
    const sub = join(base, "sub");
    mkdirSync(sub, { recursive: true });
    // The escape target really exists, one level ABOVE the base subtree.
    const realOutside = join(root, "outside.geml");
    writeFileSync(realOutside, "=== note {#x}\nsecret outside the base\n===\n");
    // A legit sibling inside the subtree, referenced relatively below.
    writeFileSync(join(sub, "child.geml"), "=== note {#x}\nchild inside the subtree\n===\n");
    assert.ok(existsSync(realOutside), "the escape target really exists");
    // A drive-stripped POSIX-absolute path that path.resolve() maps back to the
    // SAME real file — so the absolute case is also refused despite existing.
    const posixAbs = realOutside.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");
    const main = join(base, "main.geml");
    writeFileSync(main,
      "# Main {#top}\n\n" +
      "up  [a](../outside.geml#x)\n\n" +
      `abs [b](${posixAbs}#x)\n\n` +
      "in  [c](sub/child.geml#x)\n");

    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    assert.match(out, /cannot resolve document `\.\.\/outside\.geml`/, "the ../ escape is refused (read confined)");
    assert.match(out, /cannot resolve document `[^`]*outside\.geml`/, "the absolute path is refused too");
    // Confinement is not blanket denial: the in-subtree cross-doc ref resolves.
    assert.doesNotMatch(out, /child\.geml/, "a legit in-subtree cross-doc ref still resolves (no error)");
    assert.match(out, /2 error\(s\)/, "exactly the two escaping refs are refused");
    assert.equal(r.status, 1, "`geml check` exits 1 (errors present)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ===========================================================================
// ROUND 2 (branch sec/audit-fixes-r2)
// ===========================================================================

// ---------------------------------------------------------------------------
// R2-2 — control-character URL-scheme evasion (inline.ts schemeOf)
// ---------------------------------------------------------------------------
// Browsers strip leading/embedded C0 controls + spaces before acting on a URL,
// so `java\tscript:`, `\x01javascript:` and `java\nscript:` all execute as
// javascript:. schemeOf() must strip every [\x00-\x20] BEFORE matching the
// scheme so the allowlist cannot be evaded that way; http(s)/#/cross-doc/
// mailto/tel and data:image/* must still emit a working href/src.
const TAB = String.fromCharCode(9);   // literal TABs/controls are rejected by the
const NUL = String.fromCharCode(1);   // tools, so build the payloads dynamically
const STRIP_CTRL = /[\x00-\x20]/g;
// Every dangerous destination, exercised at BOTH an href sink (link) and a src
// sink (image), in one document rendered once.
const R2_2_BAD = [
  "javascript:alert(1)",
  "java" + TAB + "script:alert(1)",
  NUL + "javascript:alert(1)",
  "java\nscript:alert(1)",
  "JaVaScRiPt:alert(1)",
  "data:text/html,<script>bad</script>",
];
const R2_2_DOC = R2_2_BAD.flatMap((d, i) => [`[l${i}](${d})`, "", `![m${i}](${d})`, ""]).join("\n");
const R2_2_HTML = renderHtml(parse(R2_2_DOC), { source: "x.geml" });

test("R2-2: control-char / obfuscated dangerous schemes never reach an href/src", () => {
  // Collect every emitted href/src, normalize the way a browser would (drop
  // [\x00-\x20], lowercase) and assert none names a script/local-read scheme.
  const sinks = [...R2_2_HTML.matchAll(/(?:href|src)="([^"]*)"/g)].map((m) => m[1]);
  for (const v of sinks) {
    const n = v.replace(STRIP_CTRL, "").toLowerCase();
    assert.ok(!n.startsWith("javascript:"), `no javascript: at a sink, got: ${JSON.stringify(v)}`);
    assert.ok(!n.startsWith("data:text/html"), `no data:text/html at a sink, got: ${JSON.stringify(v)}`);
    assert.ok(!n.startsWith("vbscript:"), `no vbscript: at a sink, got: ${JSON.stringify(v)}`);
  }
  // And the raw payloads never survive anywhere in the output — but for the one
  // that spans a line: a destination ends with its line (§5.3), so that one is
  // no link or image at all, and its characters are printed as the text they are.
  const oneLine = R2_2_BAD.filter((d) => !d.includes("\n"));
  const html = renderHtml(parse(oneLine.flatMap((d, i) => [`[l${i}](${d})`, "", `![m${i}](${d})`, ""]).join("\n")), { source: "x.geml" });
  assert.ok(!html.includes("alert(1)"), "the javascript payload was stripped");
  assert.ok(!html.includes("<script>bad"), "the data:text/html script body never reaches the HTML");
  const split = parse("[l](java\nscript:alert(1))\n\n![m](java\nscript:alert(1))\n");
  const kinds = split.children.flatMap((b) => (b.inlines ?? []).map((n) => n.type));
  assert.deepEqual([...new Set(kinds)], ["text"], "a destination split by a line end makes no link and no image");
});

test("R2-2: legitimate URLs, refs and image data survive with a working href/src", () => {
  const html = renderHtml(parse([
    "[ok1](https://x)", "",
    "[ok2](#a)", "",
    "[ok3](other.geml#id)", "",
    "[ok4](mailto:a@b.com)", "",
    "[ok5](tel:+15551234)", "",
    "![ok6](data:image/png;base64,iVBORw0KGgo)",
  ].join("\n")), { source: "x.geml" });
  assert.match(html, /href="https:\/\/x"/, "https kept");
  assert.match(html, /href="#a"/, "in-document anchor kept");
  assert.match(html, /href="other\.html#id"/, "cross-doc ref rewritten .geml -> .html");
  assert.match(html, /href="mailto:a@b\.com"/, "mailto: kept");
  assert.match(html, /href="tel:\+15551234"/, "tel: kept");
  assert.match(html, /src="data:image\/png;base64,iVBORw0KGgo"/, "data:image/* media kept");
});

// ---------------------------------------------------------------------------
// R2-7 — inline recursion cap (inline.ts MAX_INLINE_NESTING = 100)
// ---------------------------------------------------------------------------
// A pathologically nested link label (thousands deep) would overflow the
// parseInline<->scanAtoms recursion; the cap degrades over-deep content to text
// and emits ONE diagnostic instead of throwing a RangeError.
const inlineNestErrs = (doc) => doc.diagnostics.filter((x) => x.severity === "error" && /inline nesting too deep/.test(x.message));

test("R2-7: a 20000-deep nested link label is one link over text, never a RangeError", () => {
  // A link never nests in a link (§5.3(3)): the outermost is the link and what
  // its text holds is text, so the label that once recursed 20,000 deep — and
  // was cut off at the bound with a diagnostic — has nothing to recurse into.
  let s = "x";
  for (let i = 0; i < 20000; i++) s = "[" + s + "](d)";
  let doc, threw = null;
  try { doc = parse(s); } catch (e) { threw = e; }
  assert.equal(threw, null, `parse must not throw (got ${threw && threw.name})`);
  assert.equal(inlineNestErrs(doc).length, 0);
  const [link] = doc.children[0].inlines;
  assert.equal(link.type, "link");
  assert.deepEqual(link.children, [{ type: "text", value: s.slice(1, s.lastIndexOf("](d)")) }]);
  // What still nests is emphasis, and that is held to the bound.
  const deep = parse("*".repeat(300) + "x" + "*".repeat(300));
  assert.ok(inlineNestErrs(deep).length >= 1, "emphasis past the bound is reported");
  assert.match(inlineNestErrs(deep)[0].message, /inline nesting too deep \(max 100\)/);
  const html = renderHtml(doc, { source: "x.geml" });
  assert.ok(typeof html === "string" && html.length > 0, "render returned HTML");
});

test("R2-7: a normally-nested inline parses with NO inline-nesting diagnostic", () => {
  const doc = parse("# H {#id}\n\na [**b** _c_](x) [[#id]] and `code`\n");
  assert.equal(inlineNestErrs(doc).length, 0, "no false inline-nesting diagnostic for shallow inline");
  const html = renderHtml(doc, { source: "x.geml" });
  assert.match(html, /<strong>b<\/strong>/, "emphasis inside the link label still parsed");
  assert.match(html, /<a href="x">/, "the link itself rendered");
  assert.match(html, /<code>code<\/code>/, "trailing inline code rendered");
});

// ---------------------------------------------------------------------------
// R2-8 — resolver symlink confinement (geml.ts resolverFor, CLI path)
// ---------------------------------------------------------------------------
// A symlink/junction that sits lexically INSIDE the input's subtree but points
// OUTSIDE it passes a purely lexical `..`/absolute check, yet realpathSync
// follows it to a real path outside the base. resolverFor() re-checks the REAL
// target against the REAL base and refuses the escape ("cannot resolve
// document"), while a legit in-subtree sibling still resolves. resolverFor is
// not exported, so this drives the real `geml check` once (as the M2 test does).

test("R2-8: a symlink/junction escaping the base subtree is refused; an in-subtree sibling resolves", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-sec-r2-8-"));
  try {
    const base = join(root, "base");
    const outside = join(root, "outside");
    mkdirSync(base, { recursive: true });
    mkdirSync(outside, { recursive: true });
    // The escape target really exists, OUTSIDE the base subtree (id #s).
    writeFileSync(join(outside, "secret.geml"), "=== note {#s}\nsecret outside the base\n===\n");
    // A legit sibling INSIDE the subtree (id #x).
    writeFileSync(join(base, "sibling.geml"), "=== note {#x}\nchild inside the subtree\n===\n");

    // Prefer a file symlink; on Windows without privilege that throws EPERM, so
    // fall back to a directory junction (which does not require privilege). If
    // NEITHER can be created, skip — exactly like cli.test.mjs's bin-symlink test.
    let escapeRef;
    try {
      symlinkSync(join("..", "outside", "secret.geml"), join(base, "evil.geml"), "file");
      escapeRef = "evil.geml";
    } catch {
      try {
        symlinkSync(outside, join(base, "evildir"), "junction");
        escapeRef = "evildir/secret.geml";
      } catch {
        console.log("skip (symlinks unavailable)");
        return;
      }
    }

    const main = join(base, "main.geml");
    writeFileSync(main, "# Main {#top}\n\nesc [a](" + escapeRef + "#s)\n\nin  [b](sibling.geml#x)\n");

    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    // The escaping symlink is refused: confined resolver returns null -> "cannot
    // resolve document" naming the ref the author wrote.
    // Escape EVERY regex metacharacter, not just `/` — same as the sibling case
    // below. A ref carrying a `\` (a Windows-shaped path) would otherwise land
    // in the pattern as an escape and match something else entirely.
    const escLeaf = escapeRef.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    assert.match(out, new RegExp(`cannot resolve document \`${escLeaf}\``), "the symlink escape is refused (read confined)");
    // Confinement is not blanket denial: the in-subtree sibling still resolves.
    assert.doesNotMatch(out, /sibling\.geml/, "a legit in-subtree cross-doc ref still resolves (no error)");
    assert.match(out, /1 error\(s\)/, "exactly the one escaping ref is refused");
    assert.equal(r.status, 1, "`geml check` exits 1 (an error is present)");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// R2-9 — history verify is DoS-bounded (history.ts verify incremental replay)
// ---------------------------------------------------------------------------
// verify() reconstructs every revision incrementally (one reverse patch per
// step, O(N)) rather than rebuilding each from the nearest keyframe (O(N^2)); a
// multi-hundred-revision sidecar that used to take tens of seconds now verifies
// in milliseconds. The bound is deliberately generous (CI variance) — the point
// is linear vs quadratic, not a tight number. Correctness is unchanged: it still
// re-hashes EVERY revision, so tampering one is caught at exactly that revision.
const R2_9_N = 400;
const r2_9_dir = mkdtempSync(join(tmpdir(), "geml-sec-r2-9-"));
const r2_9_geml = join(r2_9_dir, "big.geml");
const r2_9_hist = join(r2_9_dir, "big.gemlhistory");
// A document with many addressable blocks; each revision edits a rotating block
// so the reverse patch stays small yet every revision's content differs.
const R2_9_BLOCKS = 30;
const r2_9_doc = (rev) => {
  let s = "# Synthetic doc\n\n";
  for (let b = 0; b < R2_9_BLOCKS; b++) {
    const bump = b === (rev % R2_9_BLOCKS) ? `edited-at-rev-${rev} ` : "";
    s += `=== note {#b${b}}\n${bump}paragraph ${b} lorem ipsum dolor sit amet consectetur adipiscing\n===\n\n`;
  }
  return s;
};
for (let i = 0; i < R2_9_N; i++) {
  writeFileSync(r2_9_geml, r2_9_doc(i));
  save({ gemlPath: r2_9_geml, historyPath: r2_9_hist, summary: `rev ${i}`, author: "tester", at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 60000) });
}

test(`R2-9: verifying a ${R2_9_N}-revision history is fast (linear) and passes`, () => {
  const t0 = Date.now();
  const v = verify(r2_9_hist, r2_9_geml);
  const ms = Date.now() - t0;
  assert.ok(ms < 8000, `verify completed under the DoS bound (${ms}ms)`);
  assert.equal(v.ok, true, v.errors.join("; "));
  assert.equal(v.checked, R2_9_N, "every revision was reconstructed & hash-checked");
  assert.equal(v.errors.length, 0, "an intact history reports no errors");
});

test("R2-9: the fast verify still catches a tampered revision at exactly that revision", () => {
  const src = readFileSync(r2_9_hist, "utf8");
  const ids = [...src.matchAll(/=== history-revision \{id="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ids.length >= R2_9_N, "all revision blocks present in the sidecar");
  const victim = ids[Math.floor(ids.length / 2)]; // a mid-chain revision
  // Strip ONLY that revision's recorded hash -> its reconstructed bytes no longer
  // match, every other revision is untouched.
  const tampered = src.replace(new RegExp(`(=== history-revision \\{id="${victim}"[^}]*?) hash="[^"]+"`), "$1");
  assert.notEqual(tampered, src, "the victim revision's hash attribute was stripped");
  const tamperedPath = r2_9_hist + ".tampered";
  writeFileSync(tamperedPath, tampered);
  const v = verify(tamperedPath);
  assert.equal(v.ok, false, "verify rejects the tampered sidecar");
  const hashErrs = v.errors.filter((e) => /reconstructed hash/.test(e));
  assert.equal(hashErrs.length, 1, "exactly one revision is flagged");
  assert.ok(hashErrs[0].includes(victim), "the flagged revision is precisely the tampered one");
  assert.equal(v.checked, R2_9_N, "verify still walks the whole chain");
  rmSync(r2_9_dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// R2-10 — table compute is DoS-bounded (table.ts aggregate memoization)
// ---------------------------------------------------------------------------
// A `sum()`/`avg()`/… aggregate over a column is constant across rows, yet the
// per-row evaluator used to rescan the whole table every row — O(R^2) per
// aggregate, so a few-thousand-row sheet with many aggregate columns took ~a
// minute. Each (fn,column) is now memoized once per formula -> O(R). Bound is
// generous (CI variance); the value produced must stay exactly correct.

test("R2-10: a 3000-row x 40-sum() compute table renders fast (linear) with the right total", () => {
  const R = 3000, M = 40;
  const formulas = Array.from({ length: M }, (_, k) => `T${k} = sum(V)`).join("; ");
  const rows = Array.from({ length: R }, () => "1").join("\n");
  // GEP-0012 moved derivation to `view`, and the memoization being measured
  // moved with it: the facts are the table, the forty aggregates are the view.
  const src = `=== table {#facts format=csv header=1}\nV\n${rows}\n===\n\n=== view {#big src=#facts compute="${formulas}"}\n===\n`;
  const t0 = Date.now();
  const doc = parse(src);           // compute runs here (parse time)
  const html = renderHtml(doc, { source: "x.geml" });
  const ms = Date.now() - t0;
  assert.ok(ms < 6000, `parse+render completed under the DoS bound (${ms}ms)`);
  assert.equal(doc.diagnostics.filter((d) => d.severity === "error").length, 0, "no compute errors");
  const tbl = doc.children.find((c) => c.type === "view").table;
  const ci = tbl.columns.indexOf("T0");
  assert.ok(ci > 0, "the T0 compute column exists");
  // sum(V) over 3000 rows of `1` is exactly 3000 — the same in every row.
  assert.equal(tbl.rows[0][ci].value, R, "first row's aggregate is correct");
  assert.equal(tbl.rows[R - 1][ci].value, R, "last row's aggregate is correct (full scan, not truncated)");
  const last = tbl.columns.indexOf(`T${M - 1}`);
  assert.equal(tbl.rows[0][last].value, R, "the last aggregate column is also correct");
});

// ---------------------------------------------------------------------------
// --root — user-widened resolver confinement (geml.ts resolverFor, CLI path)
// ---------------------------------------------------------------------------
// `geml check --root <dir>` widens the confinement base from the input's own
// directory to an ancestor the USER names on the command line — a deliberate,
// per-invocation grant that a document can never make for itself. The widened
// base is then enforced exactly as M2/R2-8 pin the default one: `..` and
// absolute escapes past the root, and symlinks whose REAL target lies outside
// it, are still refused. Web/viewer surfaces never pass a root.

test("--root: in-root ../ refs resolve and are really read; escapes past the root are still refused", () => {
  const tmp = mkdtempSync(join(tmpdir(), "geml-sec-root-"));
  try {
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "spec"), { recursive: true });
    mkdirSync(join(repo, "docs"), { recursive: true });
    // The escape target really exists, one level ABOVE the granted root.
    const secret = join(tmp, "secret.md");
    writeFileSync(secret, "# secret above the root\n");
    writeFileSync(join(repo, "README.md"), "# readme\n");
    writeFileSync(join(repo, "spec", "other.geml"), "=== note {#x}\nspec target\n===\n");
    // A drive-stripped POSIX-absolute path that path.resolve() maps back to the
    // SAME real file — the absolute case must be refused despite existing.
    const posixAbs = secret.replace(/\\/g, "/").replace(/^[A-Za-z]:/, "");
    const main = join(repo, "docs", "main.geml");
    writeFileSync(main,
      "# Main {#top}\n\n" +
      "up   [a](../README.md)\n\n" +
      "spec [b](../spec/other.geml#x)\n\n" +
      "miss [c](../spec/other.geml#nope)\n\n" +
      "esc  [d](../../secret.md)\n\n" +
      "abs  [e](" + posixAbs + ")\n");

    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main, "--root", repo], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    // The widened base admits repo-relative refs from a sibling directory…
    assert.doesNotMatch(out, /cannot resolve document `\.\.\/README\.md`/, "../README.md resolves under --root");
    assert.doesNotMatch(out, /cannot resolve document `\.\.\/spec\/other\.geml`/, "../spec/other.geml resolves under --root");
    // …and the admitted target is REALLY read: its ids are validated.
    assert.match(out, /unresolved reference `\.\.\/spec\/other\.geml#nope`/, "anchors in the resolved doc are still checked");
    // The boundary stands at the root: `..` past it and absolute paths refused.
    assert.match(out, /cannot resolve document `\.\.\/\.\.\/secret\.md`/, "../ past the root is refused (read confined)");
    const absEsc = posixAbs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(out, new RegExp("cannot resolve document `" + absEsc + "`"), "an absolute path is refused under --root too");
    assert.match(out, /3 error\(s\)/, "exactly the two escapes + the dangling anchor are errors");
    assert.equal(r.status, 1, "`geml check` exits 1 (errors present)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("--root: without the flag the boundary stays the input's own directory (no silent widening)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "geml-sec-root-off-"));
  try {
    const repo = join(tmp, "repo");
    mkdirSync(join(repo, "docs"), { recursive: true });
    writeFileSync(join(repo, "README.md"), "# readme\n");
    const main = join(repo, "docs", "main.geml");
    writeFileSync(main, "# Main {#top}\n\nup [a](../README.md)\n");

    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    assert.match(out, /cannot resolve document `\.\.\/README\.md`/, "the ../ ref is refused without an explicit --root grant");
    assert.equal(r.status, 1, "`geml check` exits 1 (an error is present)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("--root: a symlink inside the root pointing past it is refused (R2-8 holds at the widened base)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "geml-sec-root-sym-"));
  try {
    const repo = join(tmp, "repo");
    const outside = join(tmp, "outside");
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    // The escape target really exists, OUTSIDE the granted root (id #s).
    writeFileSync(join(outside, "secret.geml"), "=== note {#s}\nsecret outside the root\n===\n");
    // A legit target INSIDE the root, one level above the input (id #x).
    writeFileSync(join(repo, "sibling.geml"), "=== note {#x}\ninside the root\n===\n");

    // Prefer a file symlink; on Windows without privilege that throws EPERM, so
    // fall back to a directory junction. If NEITHER can be created, skip —
    // exactly like the R2-8 test above.
    let escapeRef;
    try {
      symlinkSync(join("..", "outside", "secret.geml"), join(repo, "evil.geml"), "file");
      escapeRef = "../evil.geml";
    } catch {
      try {
        symlinkSync(outside, join(repo, "evildir"), "junction");
        escapeRef = "../evildir/secret.geml";
      } catch {
        console.log("skip (symlinks unavailable)");
        return;
      }
    }

    const main = join(repo, "docs", "main.geml");
    writeFileSync(main, "# Main {#top}\n\nesc [a](" + escapeRef + "#s)\n\nin  [b](../sibling.geml#x)\n");

    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main, "--root", repo], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    const escLeaf = escapeRef.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    assert.match(out, new RegExp(`cannot resolve document \`${escLeaf}\``), "the symlink escape past the root is refused");
    // Widening is not blanket denial: the in-root ref above the input resolves.
    assert.doesNotMatch(out, /sibling\.geml/, "an in-root ../ cross-doc ref still resolves (no error)");
    assert.match(out, /1 error\(s\)/, "exactly the one escaping ref is refused");
    assert.equal(r.status, 1, "`geml check` exits 1 (an error is present)");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Interpolation scanner (§4) — flood inputs must stay under a DoS budget.
// Brace/escape floods are linear; descending unclosed backtick runs are the
// worst case (each run's indexOf rescans the tail — same pre-existing pattern
// as scanAtoms) and must not regress catastrophically.
test("interpolation scanner: brace/escape floods and unclosed backtick runs stay under the DoS bound", () => {
  const t0 = Date.now();
  parse("{".repeat(100_000));
  parse("\\a".repeat(50_000) + "{{v}}");
  let s = "";
  for (let k = 450; k >= 1; k--) s += "`".repeat(k) + "x"; // ~100 KB of descending unclosed runs
  parse(s + "{{v}}");
  const ms = Date.now() - t0;
  assert.ok(ms < 5000, `parse completed under the DoS bound (${ms}ms)`);
});

// ===========================================================================
// ROUND 3 (branch claude/gemi-viewer-parser-security-h54fl5)
// ===========================================================================

// ---------------------------------------------------------------------------
// R3-F1 — a block id is any non-whitespace run (§4) and was interpolated raw
// into the labeled-close RegExp on the main parse path; a crafted id threw an
// uncaught SyntaxError or caused a ReDoS. Ids must be regex-escaped (reLit).
// ---------------------------------------------------------------------------

test("R3-F1: crafted block ids never crash the parser or cause ReDoS (RegExp injection)", () => {
  const t0 = Date.now();
  for (const id of ["a(", "(x+x+)+y", "a{2,}", "a|b", "[a-", "a\\", ".*", "^$"]) {
    const d = parse(`=== code {#${id}}\nhello\n===\n`);
    assert.ok(Array.isArray(d.children), `parsed without throwing for id #${id}`);
  }
  // A catastrophic-backtracking id with a matching-looking body line stays linear.
  parse("=== code {#(x+x+)+y}\n=== #" + "x".repeat(40) + "\nbody\n===\n");
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `crafted-id parses stayed under the DoS bound (${ms}ms)`);
});

test("R3-F1: a normal id still closes on its labeled fence and both blocks survive", () => {
  const d = parse("=== code {#snip}\nA\n=== #snip\n\n=== code {#after}\nB\n===\n");
  assert.ok(d.ids.includes("snip") && d.ids.includes("after"), "both ids registered");
  const snip = d.children.find((b) => b.id === "snip");
  assert.deepEqual(snip.raw, ["A"], "labeled close consumed — body is just `A`");
});

// ---------------------------------------------------------------------------
// R3-F3 — the line scanners were polynomial. Every head form ended in
// `…[ \t]*(\{…\})?[ \t]*$`: when the optional group is absent, two whitespace
// runs compete for the same characters and the engine tries every division of
// them. The heading form was worse still — a LAZY `(.*?)` in front of the two
// runs made it cubic. Measured before the fix, on ONE line:
//     `=== note` + 8k tabs + `{`   ->  84 s   (FENCE_SEL, selector.ts)
//     `# T`      + 8k tabs + `{`   ->  84 s   (HEADING, geml.ts)
//     `# T`      + 4k tabs + `{`   ->  10.5 s (doubling the tabs x8 the time)
// An 8 KB line is a denial-of-service payload against anything that parses an
// untrusted document, which is the parser's whole job. Fixed by nesting the
// trailing run inside the optional group (fences) and by scanning instead of
// matching (headings). These bound the WHOLE document parse, so they fail on a
// regression in any one of the scanners.
// ---------------------------------------------------------------------------

test("R3-F3: a near-miss whitespace flood in every head form parses in linear time", () => {
  // TWO sizes, because the two regressions have different exponents and one
  // size cannot fail cleanly on both. 3k trips a CUBIC heading (~4 s) while a
  // quadratic fence is still only milliseconds; 60k trips a QUADRATIC fence
  // (~5 s) while a cubic heading would not fail, it would HANG. Linear is under
  // a millisecond at either size, so the 3 s bar never flakes.
  const heads = ["=== note", "# T", "## Deep", "=== code", "#### x"];
  for (const n of [3_000, 60_000]) {
    const pad = "\t".repeat(n);
    for (const head of heads) {
      // A valid head prefix, a long run of tabs, then one byte that DENIES the
      // match — the shape that made the engine explore every split of the run.
      const line = `${head}${pad}{`;
      const t0 = Date.now();
      parse(line + "\n");
      const ms = Date.now() - t0;
      assert.ok(ms < 3000, `a ${n / 1000}k whitespace flood after ${JSON.stringify(head)} took ${ms} ms — a head scanner is backtracking again`);
    }
  }
});

test("R3-F3: the rewritten head scanners still read every legitimate head", () => {
  // The fix changed HOW these match, so pin WHAT they match. The brace rules are
  // the subtle part: `{…}` may contain `{`, and the lazy text took the FIRST
  // brace that still reached the end of the line — not the last.
  const d = parse([
    "# Plain",
    "",
    "## Titled {#sec .cls}",
    "",
    "### Spaced   {#sp}   ",
    "",
    "#### Brace} in text {#br}",
    "",
    "=== code {#c lang=js}",
    "x",
    "===",
    "",
  ].join("\n"));
  const heads = d.children.filter((b) => b.kind === "heading");
  assert.deepEqual(heads.map((h) => h.text), ["Plain", "Titled", "Spaced", "Brace} in text"],
    "heading text stops before the attrs brace and keeps a `}` that is part of the text");
  // `Plain` carries no attrs, so its id is the slug of its text — proof the
  // scanner handed the WHOLE line to the text, with no phantom attrs group.
  assert.deepEqual(heads.map((h) => h.id), ["plain", "sec", "sp", "br"], "ids come off the attrs object, or the slug when there is none");
  assert.ok(heads[1].classes.includes("cls"), "classes survive too");
  const code = d.children.find((b) => b.type === "code");
  assert.equal(code.id, "c", "the fence head still yields its id");
  assert.equal(code.attrs.lang, "js", "and its attrs");
  const errs = d.diagnostics.filter((x) => x.severity === "error");
  assert.equal(errs.length, 0, `no errors: ${JSON.stringify(errs)}`);
});

test("R3-F3: a heading whose text holds a `}` before its trailing group keeps it as text", () => {
  // §4: the object is found leftwards from the final `}`, so the `}` inside the
  // text is never part of it. Getting this backwards silently moves bytes
  // between the two.
  const d = parse("# a}b {#c}\n");
  const h = d.children.find((b) => b.kind === "heading");
  assert.equal(h.text, "a}b", "text keeps its own closing brace");
  assert.equal(h.id, "c", "and the trailing group is read as attrs");
  // A group glued to the text is not an object: whitespace has to precede it.
  const glued = parse("# a}b{#c}\n").children[0];
  assert.equal(glued.text, "a}b{#c}", "a glued group stays text");
  assert.equal(glued.attrs.id, undefined);
});

// ---------------------------------------------------------------------------
// R3-F2 — `set --body` on a typed block assembled head+body+close, so a `===`
// fence in the raw body closed the block early and injected sibling blocks.
// ---------------------------------------------------------------------------

test("R3-F2: set --body cannot inject a sibling block via a fence in the raw body", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r3f2-"));
  try {
    const f = join(dir, "doc.geml");
    const original = "=== code {#snippet lang=py}\nprint(0)\n===\n";
    writeFileSync(f, original);
    const body = 'print(1)\n===\n\n=== meta\nbrand="INJECTED"\n===\n';
    const r = spawnSync(process.execPath, ["dist/geml.js", "set", f, "#snippet", "--body", "--in", "-"],
      { input: body, encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 1, "the injecting set is refused");
    assert.match((r.stderr || "") + (r.stdout || ""), /block count/i, "refusal cites the block-count guard");
    assert.equal(readFileSync(f, "utf8"), original, "the document is left byte-identical");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-F2: set --body still swaps a legitimate body in place", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r3f2b-"));
  try {
    const f = join(dir, "doc.geml");
    writeFileSync(f, "=== code {#snippet lang=py}\nprint(0)\n===\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "set", f, "#snippet", "--body", "--in", "-"],
      { input: "print(42)\n", encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, "a normal body swap succeeds");
    const out = readFileSync(f, "utf8");
    assert.match(out, /print\(42\)/, "new body written");
    assert.match(out, /#snippet/, "id preserved");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// R3-F3 — rename `#foo` also rewrote the DIFFERENT id `#foo.bar` (`.` looked
// like a boundary). runRename must refuse when any other id would change.
// ---------------------------------------------------------------------------

test("R3-F3: rename refuses when it would also change a different id sharing the prefix", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r3f3-"));
  try {
    const f = join(dir, "dot.geml");
    const original = "=== code {#foo}\na\n===\n\n=== code {#foo.bar}\nb\n===\n";
    writeFileSync(f, original);
    const r = spawnSync(process.execPath, ["dist/geml.js", "rename", f, "#foo", "#baz"],
      { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 1, "collateral rename refused");
    assert.equal(readFileSync(f, "utf8"), original, "document left byte-identical");
    assert.match(readFileSync(f, "utf8"), /#foo\.bar/, "the sibling id is untouched");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R3-F3: a rename with no id collision still rewrites the declaration and its reference", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r3f3b-"));
  try {
    const f = join(dir, "ok.geml");
    writeFileSync(f, "# Title {#foo}\n\nsee [[#foo]]\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "rename", f, "#foo", "#baz"],
      { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, "clean rename succeeds");
    const out = readFileSync(f, "utf8");
    assert.match(out, /#baz/, "declaration renamed");
    assert.ok(!out.includes("#foo"), "the #foo reference was rewritten (none left)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// Resolver robustness — the confinement must FAIL CLOSED (return "unresolvable")
// on anything it cannot read, never crash `geml check`. A crafted document
// chooses the ref target, so every rejection path is attacker-reachable.
// ---------------------------------------------------------------------------

test("resolver: a ref whose target is unreadable (a directory wearing the name) is refused, not a crash", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-sec-res-"));
  try {
    const base = join(root, "base");
    mkdirSync(join(base, "dir.geml"), { recursive: true }); // a DIRECTORY named like a doc
    const main = join(base, "main.geml");
    writeFileSync(main, "# M {#t}\n\nref [a](dir.geml#x)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    // The wording moved when links to directories stopped being broken links:
    // this target EXISTS, so the accurate complaint is about the anchor, not
    // about resolving the document. The invariant this test is here for — fail
    // closed, cleanly, on a target chosen by a crafted document — is unchanged.
    assert.match(out, /unresolved reference `dir\.geml#x`/, "an unreadable target is reported, not thrown");
    assert.doesNotMatch(out, /EISDIR|ENOTDIR|Error:|at .*geml\.js:/, "no raw exception / stack trace leaked");
    assert.equal(r.status, 1, "exits 1 with the diagnostic (clean failure)");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// The "never throw on a crafted document" contract (the invariant behind R2-7
// and R3-F1): parse() must always return a model + diagnostics. These are the
// structural edge cases most likely to reach an unguarded index/regex.
// ---------------------------------------------------------------------------

// §9.1 — documents are data, never code. This is the family that produced
// `yaml.load` vs `safe_load`, SnakeYAML gadget chains, fastjson's `@type`, .NET
// TypeNameHandling and Python pickle: in every one of them the DATA got to say
// what the runtime should instantiate or execute. GEML is immune because
// `coerce()` has exactly five outcomes and none of them is "a type the document
// named" — but immunity by omission is invisible, and the next person to add a
// convenience ("let a value declare its type") would remove it without a single
// test going red. These tests are that test.
test("§9.1: a meta value can only become a string, a number or a boolean", () => {
  const doc = parse([
    "=== meta",
    'quoted = "5"',
    "int = 42",
    "float = 1.5",
    "yes = true",
    "no = false",
    "bare = hello",
    "===",
    "",
    "x",
  ].join("\n"));
  const meta = doc.children.find((b) => b.kind === "block" && b.type === "meta");
  const kinds = Object.fromEntries(Object.entries(meta.data).map(([k, v]) => [k, typeof v]));
  assert.deepEqual(kinds, {
    quoted: "string", int: "number", float: "number",
    yes: "boolean", no: "boolean", bare: "string",
  });
  // Not merely "these six are scalars" — NOTHING in the map may be an object or
  // a function, which is what a type-tag feature would introduce.
  for (const [k, v] of Object.entries(meta.data)) {
    assert.ok(["string", "number", "boolean"].includes(typeof v), `${k} is ${typeof v}`);
    assert.ok(v === null || typeof v !== "object", `${k} must not be an object`);
  }
});

test("§9.1: type-tag syntax borrowed from YAML or fastjson stays literal text", () => {
  // Each of these is a real payload shape from the family. GEML must read every
  // one as a STRING — no class loading, no constructor, no JNDI lookup.
  const payloads = {
    py: "!!python/object/apply:os.system",
    java: "!!javax.script.ScriptEngineManager",
    // fastjson's marker without its surrounding JSON quotes: a `"` inside a
    // quoted attribute value is a separate, already-tracked gap (attrs.ts has no
    // `\"` unescape), and mixing it in here would test that instead of this.
    fastjson: "@type:com.sun.rowset.JdbcRowSetImpl",
    dotnet: "$type:System.Diagnostics.Process",
    ruby: "!ruby/object:Gem::Requirement",
  };
  const src = "=== meta\n"
    + Object.entries(payloads).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join("\n")
    + "\n===\n\nx\n";
  const doc = parse(src);
  const meta = doc.children.find((b) => b.kind === "block" && b.type === "meta");
  for (const [k, v] of Object.entries(payloads)) {
    assert.equal(typeof meta.data[k], "string", `${k} must stay a string`);
    assert.equal(meta.data[k], v, `${k} must be preserved verbatim, not interpreted`);
  }
  assert.equal(doc.diagnostics.filter((d) => d.severity === "error").length, 0,
    "…and it is ordinary content, not an error — the payload is only dangerous to a processor that interprets it");
});

test("§9.1: an unquoted attribute value cannot become anything but a scalar either", () => {
  // The same coercion feeds block attributes, where a value reaches `src=`,
  // `data=` and `format=` — every place a processor acts on document text.
  const doc = parse('=== note {#n level=3 flag=true name=plain other="!!python/object"}\nbody\n===\n');
  const b = doc.children.find((x) => x.kind === "block" && x.type === "note");
  assert.deepEqual(
    Object.fromEntries(Object.entries(b.attrs).map(([k, v]) => [k, typeof v])),
    { level: "number", flag: "boolean", name: "string", other: "string" },
  );
});

test("parse never throws on structurally hostile documents (fences, attrs, tables, refs)", () => {
  const hostile = [
    "===",                                        // bare close, no open
    "=== code",                                   // open, never closed
    "=== code {#a}\n=== #b\n",                    // labeled close naming a DIFFERENT id
    // GEP-0012: the formula evaluator is reached through a `view`, so the fuzz
    // has to go there to still reach it.
    "=== table {#f format=csv}\nA, B\n1, 2\n===\n=== view {#t src=#f compute=\"X = @@@\"}\n===",  // bad formula
    "=== table {#f2 format=csv}\nA, B\n1, 2\n===\n=== view {#t2 src=#f2 summary=\"A = @@@\"}\n===", // bad summary
    "=== table {#f3 format=csv}\nA, B\n1, 2\n===\n=== view {#t3 src=#f3 compute=\"X = bogus(A)\"}\n===", // unknown fn
    "=== meta\n= = =\n===",                       // malformed meta body
    "{#}\n",                                      // empty id token
    "=== code {#a} {#b}\nx\n===",                 // two attr objects
    "# H {#dup}\n\n=== note {#dup}\nx\n===",      // duplicate id
    "[a](",                                        // unbalanced link
    "[[#",                                         // unterminated autoref
    "[^",                                          // unterminated footnote
    "|a|b|\n|-",                                   // truncated md-ish table
  ];
  for (const src of hostile) {
    const d = parse(src);
    assert.ok(d && Array.isArray(d.children), `parse returned a model for: ${JSON.stringify(src.slice(0, 30))}`);
    assert.ok(Array.isArray(d.diagnostics), "diagnostics array present");
  }
});

test("renderHtml never throws on the same hostile documents (and injects no author script)", () => {
  // The CLI page legitimately inlines its OWN <script> (table sort / code-graph
  // runtime). What must never appear is a script the DOCUMENT supplied, or any
  // remote script src (the extension bundle is scanned for that separately).
  const payload = '<script>alert(1)</script>';
  for (const src of ["===", "=== code", "{#}\n", "[a](", "[[#", "=== code {#a}\n=== #b\n", `# H {#i}\n\n${payload}\n`]) {
    const html = renderHtml(parse(src), { source: "x.geml" });
    assert.equal(typeof html, "string", "rendered to a string");
    assert.doesNotMatch(html, /<script[^>]+src=/i, "no remote script src emitted");
    assert.ok(!html.includes(payload), "a document-supplied <script> is escaped, never emitted raw");
  }
});

// ===========================================================================
// ROUND 4 (inline audit after 1.8.0 — emphasis pairs across inline atoms)
// ===========================================================================

// ---------------------------------------------------------------------------
// R4-1 — emphasis pairing must stay LINEAR (inline.ts processEmphasis)
// ---------------------------------------------------------------------------
// `bottom` exists to bound the opener search, but it recorded `closer.prev` — a
// node of the MAIN list, normally a text or atom node — while the search walked
// only delimiters. The sentinel could therefore never be reached, so every
// closer that found no opener re-walked the entire prefix: quadratic. Measured
// before the fix, at the document level:
//     "a* ".repeat(30000)   (88 KB)  ->  4.7 s
//     "a~~ ".repeat(30000)  (117 KB) ->  3.0 s
//     "*a".repeat(30000)    (59 KB)  ->  0.9 s
// i.e. ~25 s for a single 200 KB paragraph, from any untrusted document. The fix
// threads the delimiters onto their own chain (so the walk steps delimiter to
// delimiter) and records the bound as a delimiter POSITION, which stays valid
// after the delimiter it names is consumed. All of these are now milliseconds;
// the bar is deliberately generous, since what it pins is linear vs quadratic.
test("R4-1: 200 KB of pathological delimiter runs parses in linear time", () => {
  const payloads = [
    "a* ".repeat(70_000),        // close-only `*` runs: never an opener, always searched
    "a~~ ".repeat(50_000),       // the same for `~~`
    "a*. ".repeat(50_000),       // punctuation flanking kills `open`, keeps `close`
    "*a".repeat(100_000),        // pairs immediately, but every second run fails first
    "`c`* ".repeat(40_000),      // atoms between the delimiters (1.8.0's new shape)
    "![a](b)* ".repeat(22_000),  // …media atoms too
    "*[x](y)".repeat(25_000),    // a delimiter run on each side of a link atom
    "*\\*".repeat(100_000),      // escaped punctuation is its own atom, interleaved
  ];
  for (const src of payloads) {
    const t0 = Date.now();
    const doc = parse(src);
    const ms = Date.now() - t0;
    assert.ok(ms < 5000, `${(src.length / 1024).toFixed(0)} KB of delimiter runs took ${ms} ms — the opener search is unbounded again`);
    assert.ok(Array.isArray(doc.children), "parse returned a model");
  }
});

test("R4-1: ordinary emphasis, strong and strike still pair (the bound is not a wall)", () => {
  const doc = parse("a *em* b **st** c ~~del~~ d ***both*** e *[l](x)* f\n");
  const html = renderHtml(doc, { source: "x.geml" });
  assert.match(html, /<em>em<\/em>/, "emphasis pairs");
  assert.match(html, /<strong>st<\/strong>/, "strong pairs");
  assert.match(html, /<del>del<\/del>/, "strike pairs");
  assert.match(html, /<em><strong>both<\/strong><\/em>|<strong><em>both<\/em><\/strong>/, "a 3-run pairs as both");
  assert.match(html, /<em><a href="x">l<\/a><\/em>/, "emphasis still pairs ACROSS a link atom (GEP-0007)");
});

// ---------------------------------------------------------------------------
// R4-2 — a `~` run of three or more must not hang or throw (inline.ts)
// ---------------------------------------------------------------------------
// `use` was 2 unconditionally for `~`, but a run can be left with ONE character
// after a first pairing. Pairing it again took `n` past zero, and since the loop
// only advances when `n === 0`, the same closer was re-paired forever, allocating
// a wrap node each time: `~~~a~~~` — seven bytes — hung the parser outright, with
// memory climbing. Where the closer did land on 0 while the opener went negative,
// finalize reached `"~".repeat(-1)` and parse threw an uncaught RangeError
// (`~~~~a~~~`). Both break §9's "a crafted document is data, never a crash"
// contract from any input path: `geml check`, the MCP server, the viewer.
//
// Driven in a CHILD process so a regression FAILS on the timeout instead of
// hanging this suite for ever.
const R4_2_CASES = ["~~~a~~~", "~~~~a~~~", "~~~x~~~y~~~", "~~~a~~b~~~", "~~~~~a~~~~~", "~~~", "a~~~b~~~c"];
// A file URL, which is what a child's `import` takes on every platform: a bare
// absolute path is no ESM specifier on Windows, where `D:` reads as a scheme.
const R4_2_DIST = new URL("../dist/geml.js", import.meta.url).href;

test("R4-2: a `~` run of 3+ neither hangs nor throws, and its leftover stays literal", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
const { parse } = await import(${JSON.stringify(R4_2_DIST)});
const out = {};
for (const s of ${JSON.stringify(R4_2_CASES)}) out[s] = parse(s + "\\n").children[0].inlines;
process.stdout.write(JSON.stringify(out));
`], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.signal, null, "the child was NOT killed — a `~~~` run no longer loops for ever");
  assert.equal(child.status, 0, `parse must not throw: ${(child.stderr || "").split("\n").slice(0, 3).join(" ")}`);
  const got = JSON.parse(child.stdout);

  // A run with one character left over is not a delimiter (a lone `~` never was),
  // so it stays literal text — exactly what `~~~a~~` and `~~a~~~` already did.
  assert.deepEqual(got["~~~a~~~"], [
    { type: "text", value: "~" },
    { type: "strike", children: [{ type: "text", value: "a" }] },
    { type: "text", value: "~" },
  ], "`~~~a~~~` is one strike between two literal tildes");
  assert.deepEqual(got["~~~~a~~~"], [
    { type: "text", value: "~~" },
    { type: "strike", children: [{ type: "text", value: "a" }] },
    { type: "text", value: "~" },
  ], "`~~~~a~~~` spends two on the strike and keeps the rest literal");
  // Nothing vanishes: every `~` is either a delimiter that paired or literal text.
  for (const [src, inlines] of Object.entries(got)) {
    const count = (x) => JSON.stringify(x).split("~").length - 1;
    const kept = count(inlines) + 2 * JSON.stringify(inlines).split('"strike"').length - 2;
    assert.ok(kept >= 0 && count(inlines) <= (src.match(/~/g) || []).length,
      `no tilde is invented for ${JSON.stringify(src)}`);
  }
  assert.equal(got["~~~"].length, 1, "a bare run pairs with nothing");
  assert.deepEqual(got["~~~"][0], { type: "text", value: "~~~" }, "…and is literal text");
});

// ---------------------------------------------------------------------------
// R4-3 — the atom scanner must stay LINEAR (inline.ts scanAtoms)
// ---------------------------------------------------------------------------
// readBracket/readParen counted depth FORWARD from the opener on every construct
// tried, so each position that fails to be a link/image/auto-reference/footnote
// rescanned the whole tail. Measured before the fix, on parseInline alone:
//     "[[".repeat(80000)   (160 KB) -> 39.8 s   (tries the `[[…]]` form, then the link form)
//     "[^".repeat(80000)   (160 KB) -> 23.8 s
//     "![".repeat(80000)   (160 KB) -> 22.3 s
//     "[a](".repeat(80000) (320 KB) -> 20.7 s
//     "[".repeat(80000)    ( 80 KB) ->  9.0 s
// The partner of every `[`/`(` is now computed in ONE stack pass, shared by every
// nesting level through an offset, so a failed construct costs O(1). Same bound,
// same reason as R4-1: linear vs quadratic, not a tight number.
test("R4-3: 200 KB of bracket/paren floods parses in linear time", () => {
  const payloads = [
    "[[".repeat(100_000),   // auto-reference form tried, then the link form
    "![".repeat(100_000),   // media form
    "[^".repeat(100_000),   // footnote form
    "[a](".repeat(50_000),  // label matches, destination never closes
    "[".repeat(100_000),    // nothing closes at all
    "[a](b)".repeat(30_000),// …and the shape that DOES match, for contrast
  ];
  const t0 = Date.now();
  for (const src of payloads) parse(src);
  const ms = Date.now() - t0;
  assert.ok(ms < 5000, `bracket/paren floods took ${ms} ms — a construct scanner is rescanning the tail again`);
});

test("R4-3: every inline construct still reads its span (the shared pair map is exact)", () => {
  const doc = parse([
    "# Sec {#sec}", "",
    "[lab](https://e.com/p) ![alt](pic.png) [[#sec]] [^fn]", "",
    "nested [a[b]c](d.geml#sec) and dest parens [x](https://e.com/a(b)c)", "",
    "attrs [y](https://e.com){rel=\"noopener\"} and ![z](pic.png){as=\"image\"}", "",
    "=== text {#inl}", "projected sentence", "===", "",
    "projection ![[#inl]] here", "",
    "=== text {#fn}", "footnote body", "===",
  ].join("\n"));
  const html = renderHtml(doc, { source: "x.geml" });
  assert.match(html, /<a href="https:\/\/e\.com\/p">lab<\/a>/, "link label and destination");
  assert.match(html, /<img class="media" src="pic\.png" alt="alt">/, "image");
  assert.match(html, /<a href="#sec">Sec<\/a>/, "auto-reference takes the heading's text");
  assert.match(html, /class="fn"/, "footnote reference");
  assert.match(html, /href="d\.html#sec">a\[b\]c</, "a bracket INSIDE a label stays in the label");
  assert.match(html, /href="https:\/\/e\.com\/a\(b\)c"/, "balanced parens inside a destination stay in it");
  assert.match(html, /rel="noopener"/, "trailing attrs still attach");
  assert.match(html, /transclusion-inline/, "the inline projection expanded");
  assert.ok(html.includes("projected sentence"), "…with the target's content");
  assert.equal(doc.diagnostics.filter((d) => d.severity === "error").length, 0,
    `no errors: ${JSON.stringify(doc.diagnostics)}`);
});

// ---------------------------------------------------------------------------
// R4-4 — a block type is document text, so the registry cannot be a plain object
// ---------------------------------------------------------------------------
// `REGISTRY[type]` answered for the whole prototype chain: `=== constructor`
// (and toString, valueOf, hasOwnProperty, isPrototypeOf, propertyIsEnumerable,
// toLocaleString) returned an inherited FUNCTION. Not undefined, so the
// unknown-block-type warning never fired — a document could name a type
// `geml check` accepted in silence — and that function was stored as the block's
// `mode`, a value the published `BodyMode` type says cannot occur and one
// JSON.stringify drops without a word. REGISTRY is a Map now, like every other
// document-keyed registry in the parser.
const PROTO_NAMES = ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString"];

test("R4-4: a prototype-chain name as a block type warns like any unknown type", () => {
  for (const name of PROTO_NAMES) {
    const doc = parse(`=== ${name} {#x}\nbody\n===\n`);
    const b = doc.children.find((x) => x.kind === "block");
    assert.ok(b, `${name} parsed as a typed block`);
    assert.equal(typeof b.mode, "string", `${name}: mode must be a string, got ${typeof b.mode}`);
    assert.equal(b.mode, "raw", `${name}: an unknown type keeps its body raw`);
    const codes = doc.diagnostics.map((d) => d.code);
    assert.ok(codes.includes("unknown-block-type"), `${name}: the unknown-type warning fires (got ${JSON.stringify(codes)})`);
    // …and the model stays JSON-round-trippable (a function silently vanishes).
    assert.equal(JSON.parse(JSON.stringify(b)).mode, "raw", `${name}: mode survives JSON`);
    renderHtml(doc, { source: "x.geml" }); // must not throw
  }
});

test("R4-4: the registered types still resolve to their own body mode", () => {
  const modes = {};
  for (const t of ["note", "text", "meta", "code", "table", "data", "embed", "math", "diagram"]) {
    const doc = parse(`=== ${t} {#x}\nbody\n===\n`);
    const b = doc.children.find((x) => x.kind === "block");
    modes[t] = b.mode;
    assert.ok(!doc.diagnostics.some((d) => d.code === "unknown-block-type"), `${t} is a registered type`);
  }
  assert.equal(modes.note, "flow", "note is flow");
  assert.equal(modes.text, "flow", "text is flow");
  assert.equal(modes.meta, "data", "meta is data");
  assert.equal(modes.code, "raw", "code is raw");
});

// ---------------------------------------------------------------------------
// R4-5 — prototype pollution through document-controlled KEYS
// ---------------------------------------------------------------------------
// `__proto__`, `constructor` and friends are ordinary text in a `=== meta` body,
// an attribute object and a `{{…}}` reference — all three land in structures the
// document names the keys of. Nothing there may reach Object.prototype, become a
// non-scalar, or make a lookup answer for something the document never wrote.
// (`coerce` only ever yields string/number/boolean, so an assignment to
// `__proto__` is a no-op rather than a swap, and `ctx.meta` is a Map, so
// `{{__proto__}}` misses instead of resolving to the prototype.)
test("R4-5: `__proto__`/`constructor` as meta, attr and reference keys pollute nothing", () => {
  const before = Object.keys(Object.prototype).length;
  const doc = parse([
    "=== meta",
    "__proto__ = polluted",
    "constructor = polluted",
    "toString = polluted",
    "title = ok",
    "===",
    "",
    "# H {#h}",
    "",
    "=== note {#n .x __proto__ constructor=polluted toString=polluted}",
    "body {{title}}",
    "===",
  ].join("\n"));

  // Nothing was grafted onto the prototype — checked on a FRESH object, on the
  // prototype itself, and by key count (a defined-but-hidden property).
  assert.equal({}.polluted, undefined, "a fresh object gained nothing");
  assert.equal(Object.prototype.polluted, undefined, "Object.prototype gained nothing");
  assert.equal(({}).title, undefined, "…nor the legitimate key");
  assert.equal(Object.keys(Object.prototype).length, before, "no enumerable prototype key was added");
  assert.equal(typeof {}, "object", "and Object still behaves");

  const meta = doc.children.find((b) => b.kind === "block" && b.type === "meta");
  // Every value that DID land is an own, scalar property.
  for (const [k, v] of Object.entries(meta.data)) {
    assert.ok(Object.prototype.hasOwnProperty.call(meta.data, k), `${k} is an OWN property`);
    assert.ok(["string", "number", "boolean"].includes(typeof v), `${k} is a scalar, got ${typeof v}`);
  }
  assert.equal(meta.data.title, "ok", "the legitimate key is unaffected");
  // The attribute object is scalars-only too.
  const note = doc.children.find((b) => b.kind === "block" && b.type === "note");
  for (const [k, v] of Object.entries(note.attrs)) {
    assert.ok(Object.prototype.hasOwnProperty.call(note.attrs, k), `attr ${k} is an OWN property`);
    assert.ok(["string", "number", "boolean"].includes(typeof v), `attr ${k} is a scalar, got ${typeof v}`);
  }
  // `attrs` and `data` ARE plain objects, so `attrs["valueOf"]` still answers
  // with Object.prototype.valueOf — a function. What makes every read of them
  // safe is that the key is always a literal, and no literal the parser or the
  // renderer looks up is an Object.prototype member. That is the invariant to
  // pin: adding an attribute named like a prototype member (or a lookup keyed by
  // document text, which is what REGISTRY was — see R4-4) reopens the hole.
  const READ_KEYS = [
    "src", "data", "format", "format-data", "delim", "header", "schema", "lang", "anchor",
    "caption", "hidden", "as", "rel", "target", "type", "x", "y", "size", "series", "rows",
    "name", "entry-via", "module", "container", "entry", "compute", "summary", "span",
  ];
  for (const key of READ_KEYS) {
    assert.equal(key in {}, false,
      `the attribute name \`${key}\` must not be an Object.prototype member — a plain-object lookup would answer for the prototype`);
  }
  renderHtml(doc, { source: "x.geml" }); // must not throw
});

test("R4-5: `{{__proto__}}` is an unknown reference, not a prototype lookup", () => {
  // META_REF_SRC admits a leading `_`, so `{{__proto__}}` and `{{constructor}}`
  // are well-formed references. Resolving them against a plain object would have
  // interpolated `[object Object]` / a function's source text into the document.
  const doc = parse("=== meta\ntitle = ok\n===\n\n{{__proto__}} {{constructor}} {{toString}} {{title}}\n");
  const para = doc.children.find((b) => b.kind === "paragraph");
  assert.ok(!/object Object|native code|function/.test(para.text),
    `no prototype value was interpolated, got: ${JSON.stringify(para.text)}`);
  assert.ok(para.text.includes("ok"), "the real key still interpolates");
  const codes = doc.diagnostics.filter((d) => d.code === "unknown-metadata-reference");
  assert.equal(codes.length, 3, "each prototype name is reported as unknown");
});

// ---------------------------------------------------------------------------
// R4-6 — the `data:` gate: image payloads reach a MEDIA src and nowhere else
// ---------------------------------------------------------------------------
// isSafeUrl(url, true) admits `data:image/*` for media, which includes
// `data:image/svg+xml` — and SVG can carry script. That is safe ONLY because the
// renderer puts a media src in an `<img>`/`<video>`/`<audio>` element, where a
// browser loads SVG in restricted mode (no script, no external fetch), and
// because `data:` never reaches an href or any element that would execute it.
// Both halves of that argument are properties of the code, so both are pinned
// here: a route that ever emitted a document src into an `<object>`, `<iframe>`,
// `<embed>` or an href would turn this gate into a live XSS.
const R4_6_SVG = "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'></svg>";
const R4_6_HTML = renderHtml(parse([
  `![img](${R4_6_SVG})`, "",
  `[link](${R4_6_SVG})`, "",
  "![png](data:image/png;base64,iVBORw0KGgo)", "",
  "![htm](data:text/html,<script>alert(1)</script>)", "",
  "[htm2](data:text/html,<script>alert(1)</script>)", "",
  `![vid](${R4_6_SVG}){as="video"}`, "",
  `![aud](${R4_6_SVG}){as="audio"}`,
].join("\n")), { source: "x.geml" });

test("R4-6: a data:image payload reaches only a media src — never an href, never a scriptable element", () => {
  // No element that would EXECUTE a document-supplied document.
  assert.doesNotMatch(R4_6_HTML, /<(object|iframe|embed|foreignObject)\b/i, "no scriptable container is ever emitted");
  // No data: URI at an href, whatever its media type.
  for (const m of R4_6_HTML.matchAll(/href="([^"]*)"/g)) {
    assert.ok(!/^[\x00-\x20]*data:/i.test(m[1]), `no data: URI at an href, got ${JSON.stringify(m[1])}`);
  }
  // The svg link renders inert (href defaulted to `#`), its text kept.
  assert.match(R4_6_HTML, /<a href="#">link<\/a>/, "a data: link is inert");
  assert.match(R4_6_HTML, /<a href="#">htm2<\/a>/, "so is a data:text/html link");
  // data:text/html is refused even for media: the src is emptied.
  assert.match(R4_6_HTML, /<img class="media" src="" alt="htm">/, "data:text/html media src is blanked");
  assert.ok(!R4_6_HTML.includes("data:text/html"), "the text/html payload appears nowhere in the page");
  // The svg payload that IS admitted is escaped, and sits in a media element only.
  assert.ok(!R4_6_HTML.includes("<svg"), "the SVG markup is escaped, never emitted as markup");
  assert.doesNotMatch(R4_6_HTML.replace(/"[^"]*"/g, '""'), /\son[a-z]+\s*=/i, "no event-handler attribute anywhere");
  for (const m of R4_6_HTML.matchAll(/src="([^"]*)"/g)) {
    if (!/^data:/i.test(m[1])) continue;
    assert.match(m[1], /^data:image\//i, `an admitted data: src is image/* only, got ${JSON.stringify(m[1])}`);
  }
  // …and the legitimate image data URI still works.
  assert.match(R4_6_HTML, /src="data:image\/png;base64,iVBORw0KGgo"/, "data:image/png media kept");
});

// ---------------------------------------------------------------------------
// R4-7 — emphasis wrapping must not smuggle content past the HTML escaping
// ---------------------------------------------------------------------------
// 1.8.0 gives em/strong/del children that used to be text only: a link, an image,
// a code span, a projection. The renderer reaches them through a NEW tree shape,
// so every author-controlled slot is re-checked at every sink, wrapped and
// unwrapped, in a paragraph and inside a typed block.
test("R4-7: every author slot stays escaped when emphasis wraps the construct", () => {
  const payloads = [
    '" onmouseover="alert(1)',
    '"><img src=x onerror=alert(1)>',
    "<script>alert(1)</script>",
    "</script><script>alert(1)</script>",
    "javascript:alert(1)",
    "</style><svg onload=alert(1)>",
  ];
  const slot = (P) => [
    `[${P}](https://ok)`, `[t](${P})`, `[t](https://ok){rel="${P}"}`, `[t](https://ok){target="${P}"}`,
    `![${P}](pic.png)`, `![a](${P})`, "`" + P + "`", `[[#${P}]]`, `[^${P}]`, `![[#${P}]]`, P,
  ];
  const wrap = [(x) => `*${x}*`, (x) => `**${x}**`, (x) => `~~${x}~~`, (x) => `~~*${x}*~~`];
  let checked = 0;
  for (const P of payloads) {
    for (const frag of slot(P)) {
      for (const w of wrap) {
        const html = renderHtml(parse(`# H {#h}\n\npara ${w(frag)} end\n\n=== note {#n}\n${w(frag)}\n===\n`), { source: "x.geml" });
        checked++;
        // (a) nothing the document wrote may land inside a <script>/<style> body
        for (const m of html.matchAll(/<(script|style)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
          assert.ok(!m[2].includes("alert(1)"), `document payload inside <${m[1]}>: ${P}`);
        }
        // The page's own <style>/<script> are renderer literals; blank them, then
        // read the remaining tags. Inside a quoted value `on…=` is inert text, so
        // only markup OUTSIDE the quotes can be an event handler.
        const outside = html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<script(?:\s[^>]*)?>[\s\S]*?<\/script>/g, "");
        for (const tag of outside.matchAll(/<[a-z][a-z0-9]*\b[^>]*>/gi)) {
          const bare = tag[0].replace(/"[^"]*"/g, '""');
          assert.doesNotMatch(bare, /\son[a-z]+\s*=/i, `event handler emitted for ${JSON.stringify(P)}: ${tag[0].slice(0, 90)}`);
          assert.equal((tag[0].match(/"/g) || []).length % 2, 0, `attribute breakout for ${JSON.stringify(P)}: ${tag[0].slice(0, 90)}`);
          for (const v of tag[0].matchAll(/"([^"]*)"/g)) {
            assert.ok(!v[1].includes("<") && !v[1].includes(">"), `raw angle bracket in an attribute value: ${v[1].slice(0, 60)}`);
          }
        }
        // (b) no dangerous scheme at any sink, normalized the way a browser does
        for (const m of outside.matchAll(/(?:href|src)="([^"]*)"/g)) {
          const v = m[1].replace(/[\x00-\x20]/g, "").toLowerCase();
          assert.ok(!v.startsWith("javascript:") && !v.startsWith("vbscript:") && !v.startsWith("data:text/html"),
            `dangerous sink for ${JSON.stringify(P)}: ${JSON.stringify(m[1])}`);
        }
      }
    }
  }
  assert.ok(checked >= 250, `the matrix really ran (${checked} renders)`);
});

// ---------------------------------------------------------------------------
// R4-8 — scheme-allowlist evasions BEYOND the C0 controls R2-2 pins
// ---------------------------------------------------------------------------
// schemeOf strips [\x00-\x20] before matching, which covers the C0 family. These
// are the neighbours of that class: DEL (0x7f, NOT stripped by a browser's URL
// parser either), a Cyrillic/Greek homoglyph, a full-width colon, and mixed case
// around an embedded newline. Each must end up inert — either refused as a
// scheme, or reduced to a relative path whose control bytes esc() replaces.
test("R4-8: DEL, homoglyph and full-width-colon scheme evasions never reach a live sink", () => {
  const DEL = String.fromCharCode(0x7f);
  const bad = [
    `java${DEL}script:alert(1)`,      // DEL inside the scheme
    `${DEL}javascript:alert(1)`,      // DEL before it
    "ϳavascript:alert(1)",       // GREEK LETTER YOT homoglyph for `j`
    "јavascript:alert(1)",       // CYRILLIC SMALL LETTER JE
    "javascript：alert(1)",       // FULLWIDTH COLON
    "JaVa\nScRiPt:alert(1)",          // mixed case around a newline
    "\tj\ta\tv\ta\ts\tc\tr\ti\tp\tt:alert(1)", // one control per character
  ];
  const html = renderHtml(parse(bad.flatMap((d, i) => [`[l${i}](${d})`, "", `![m${i}](${d})`, ""]).join("\n")), { source: "x.geml" });
  for (const m of html.matchAll(/(?:href|src)="([^"]*)"/g)) {
    // Normalize the way a browser does before acting on a URL: drop C0+space.
    const v = m[1].replace(/[\x00-\x20]/g, "").toLowerCase();
    assert.ok(!v.startsWith("javascript:"), `no javascript: at a sink, got ${JSON.stringify(m[1])}`);
    assert.ok(!v.startsWith("vbscript:"), `no vbscript: at a sink, got ${JSON.stringify(m[1])}`);
    // A DEL byte in an emitted URL is replaced by U+FFFD, so a scheme cannot be
    // reassembled from it downstream either.
    assert.ok(!m[1].includes(DEL), `no raw DEL byte at a sink, got ${JSON.stringify(m[1])}`);
  }
  assert.ok(!html.includes("alert(1)</a>"), "no payload became link text through a stripped scheme");
  // The all-tabs form IS a javascript: URL to a browser, so it must be refused
  // outright rather than emitted as a relative path.
  assert.match(html, /<a href="#">l6<\/a>/, "the control-separated scheme is refused (inert link)");
  assert.match(html, /<img class="media" src="" alt="m6">/, "…and its media src is blanked");
});


// ---------------------------------------------------------------------------
// R5-1 — the write guard must hold for a NESTED block (security audit, batch 1)
//
// R3-F2 refused a `--body` whose fence closed the target early and injected a
// sibling `=== meta` — by comparing the TOP-LEVEL block count before and after.
// A block nested in a note is not a top-level child, so the same injection
// inside the note left that count untouched and the write went through. The
// invariant that holds at every depth: the target block, re-parsed, must span
// exactly the region that was spliced in.
// ---------------------------------------------------------------------------
const cliRun = (args, input) => spawnSync(process.execPath, ["dist/geml.js", ...args], { input, encoding: "utf8", timeout: 60_000 });

test("R5-1: set --body on a block nested in a note cannot inject a sibling `=== meta`", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r5-1-"));
  try {
    const f = join(dir, "doc.geml");
    const original = "==== note {#n}\n=== code {#c lang=py}\nprint(0)\n===\n====\n";
    writeFileSync(f, original);
    const r = cliRun(["set", f, "#c", "--body", "--in", "-"], 'print(1)\n===\n=== meta\nbrand="INJECTED"\n===\n');
    assert.equal(r.status, 1, "the injecting write is refused");
    assert.match(r.stderr, /does not stay one block|changes the block count/, "and says why");
    assert.equal(readFileSync(f, "utf8"), original, "the document is left byte-identical");
    // The guard is a guard, not a lock: an honest nested body still writes.
    const ok = cliRun(["set", f, "#c", "--body", "--in", "-"], "print(2)\nprint(3)\n");
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(readFileSync(f, "utf8"), /print\(2\)\nprint\(3\)\n===\n====\n$/, "the nested block took the new body and nothing else moved");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("R5-1: a whole-row coordinate write cannot be a fence or a hidden line, in a nested table or a top-level one", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r5-1b-"));
  try {
    for (const [name, src] of [
      ["nested.geml", "==== note {#n}\n=== table {#t format=csv}\nA, B\n1, 2\n3, 4\n===\n====\n"],
      ["top.geml", "=== table {#t format=csv}\nA, B\n1, 2\n3, 4\n===\n"],
    ]) {
      const f = join(dir, name);
      writeFileSync(f, src);
      for (const value of ["===\n", "=====\n", "=== note {#x}\n", "%% hidden\n"]) {
        const r = cliRun(["set", f, "#t[1]", "--in", "-"], value);
        assert.equal(r.status, 1, `${name}: ${JSON.stringify(value)} must be refused`);
        assert.match(r.stderr, /cannot begin with a fence|does not stay one block|changes the block count/);
        assert.equal(readFileSync(f, "utf8"), src, `${name}: untouched after ${JSON.stringify(value)}`);
      }
      const ok = cliRun(["set", f, "#t[1]", "--in", "-"], "9, 9\n");
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(readFileSync(f, "utf8"), /\n9, 9\n3, 4\n/, `${name}: an ordinary row still writes`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


// ---------------------------------------------------------------------------
// R5 batch 2 — history attributes, and two quadratic regexes
// ---------------------------------------------------------------------------

// The sidecar's attribute reader SEARCHED `hash=(…)` with a regex, so a summary
// of `x" hash="sha256:0…` planted a second `hash=` the search found first and
// the chain's own verify failed. Written escaped per §4 and read as a sequence
// of pairs now, a quote inside a summary is a quote inside a summary.
test("R5-4: a summary carrying quotes and a `hash=` round-trips whole and the sidecar still verifies", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r5-4-"));
  try {
    const f = join(dir, "doc.geml"), h = join(dir, "doc.gemlhistory");
    writeFileSync(f, "=== note {#a}\none\n===\n");
    const summary = 'x" hash="sha256:0000" \\ tail';
    save({ gemlPath: f, historyPath: h, summary });
    const side = readFileSync(h, "utf8");
    assert.equal((side.match(/ hash="/g) ?? []).length, 2, "one hash per keyframe and revision — the planted one is inside the summary's quotes");
    const v = spawnSync(process.execPath, ["dist/geml.js", "history", "verify", f], { encoding: "utf8", timeout: 60_000 });
    assert.equal(v.status, 0, v.stderr + v.stdout);
    const got = spawnSync(process.execPath, ["dist/geml.js", "history", "get", f], { encoding: "utf8", timeout: 60_000 });
    assert.ok((got.stdout + got.stderr).includes(summary), "the summary reads back exactly as written");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// §4 has no escape for a newline, so a summary carrying one ended the attribute
// line where it stood and the rest became new lines of the sidecar — a forged
// `=== history-revision` block, if that is what followed.
test("R5-4: a summary or author with a newline is refused before anything is written", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-r5-4b-"));
  try {
    const f = join(dir, "doc.geml"), h = join(dir, "doc.gemlhistory");
    writeFileSync(f, "=== note {#a}\none\n===\n");
    const forged = 'x\n===\n=== history-revision {id="19990101T000000Z-deadbeef" summary="INJECTED" hash="sha256:00"}\n===';
    assert.throws(() => save({ gemlPath: f, historyPath: h, summary: forged }), /summary must be a single line/);
    assert.throws(() => save({ gemlPath: f, historyPath: h, summary: "ok", author: "a\r\nb" }), /author must be a single line/);
    assert.equal(existsSync(h), false, "nothing was written");
    const r = spawnSync(process.execPath, ["dist/geml.js", "history", "save", f, "-m", forged], { encoding: "utf8", timeout: 60_000 });
    assert.notEqual(r.status, 0, "the CLI refuses too");
    assert.match(r.stderr, /single line/);
    assert.equal(existsSync(h), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// `splitName` and `orderView` matched with lazy patterns that backtracked
// quadratically over the attribute — and an attribute is author input of any
// length: 128 KB held the parser for 23 s and 8 s. Scanned now.
test("R5-3: a 128 KB compute= name suffix and a 128 KB order= key parse in linear time, and mean what they meant", () => {
  const facts = "=== table {#f format=csv}\nA, B\n1, 2\n3, 4\n===\n";
  for (const [label, attr] of [["compute", `compute="X [${"%".repeat(128000)} = 1"`], ["order", `order="A${" ".repeat(128000)}x"`]]) {
    const t = Date.now();
    parse(facts + `=== view {#v src=#f ${attr}}\n===\n`);
    assert.ok(Date.now() - t < 1500, `${label}: ${Date.now() - t} ms`);
  }
  const doc = parse(facts + "=== view {#v src=#f compute=\"H [%.1f] = A + B\" order=\"'H' desc\"}\n===\n");
  assert.equal(doc.diagnostics.filter((d) => d.severity === "error").length, 0);
  assert.deepEqual(doc.children[1].table.rows.map((r) => r[2].text), ["7.0", "3.0"], "computed, formatted, and ordered desc by a quoted key");
  const asc = parse(facts + "=== view {#v src=#f order=\"B asc\"}\n===\n");
  assert.deepEqual(asc.children[1].table.rows.map((r) => r[1].text), ["2", "4"]);
  const bad = parse(facts + "=== view {#v src=#f order=\"Nope desc\"}\n===\n");
  assert.ok(bad.diagnostics.some((d) => d.code === "view-unknown-column"), "a key naming no column is still refused");
});


// ---------------------------------------------------------------------------
// R5 batch 3 — hardening: the serializer's round trip, md→geml's silence, an
// author class wearing the renderer's chrome
// ---------------------------------------------------------------------------

// `\=== meta {…}` parses to a paragraph whose text is `=== meta {…}`, the
// backslash consumed (§5.3). Emitted verbatim, that text was a live block on the
// next parse: one `--to geml` promoted escaped prose to a meta block, a heading, a
// list, a hidden line. The escape goes back on any emitted line that would start
// a block.
test("R5-2: escaped block syntax in a paragraph survives serialize() as a paragraph", () => {
  const shape = (d) => d.children.map((b) => (b.kind === "block" ? `block:${b.type}` : b.kind)).join(",");
  for (const src of [
    "\\=== meta {profile=\"geml-history/v1\"}\nbrand = \"INJECTED\"\n\\===\n",
    "\\# Injected heading {#pwn}\n",
    "\\- item one\n\\- item two\n",
    "\\1. not a list\n",
    "\\%% hidden note\n",
  ]) {
    const d1 = parse(src);
    assert.equal(shape(d1), "paragraph", `precondition: ${JSON.stringify(src)} is prose`);
    const d2 = parse(serialize(d1));
    assert.equal(shape(d2), "paragraph", `still prose after serialize: ${JSON.stringify(src)}`);
    assert.deepEqual(d2.ids, d1.ids, "no id was invented");
  }
  assert.equal(serialize(parse("plain text here\n")).trim(), "plain text here", "a line that starts no block is left alone");
});

// A quoted attribute value could not hold a quote: the tokenizer ended the span
// at any `"`, and the serializer wrote one bare. §4's two escapes now work on
// both sides, so a value goes out as it came in.
test("R5-2: attribute values holding quotes and backslashes round-trip through serialize()", () => {
  for (const v of ['say "hi"', "back\\slash", 'both " and \\ here', "\\", '"', "a} b {c", "%d [x]"]) {
    const src = `=== note {#n k=${JSON.stringify(v)}}\nbody\n===\n`;
    const d1 = parse(src);
    assert.equal(d1.children[0].attrs.k, v, `parses to the value: ${JSON.stringify(v)}`);
    const d2 = parse(serialize(d1));
    assert.equal(d2.children[0].attrs.k, v, `survives serialize: ${JSON.stringify(v)}`);
    assert.deepEqual(d2.children[0].classes, [], "and grows no classes out of its own characters");
  }
  assert.equal(parse('=== note {p="C:\\path"}\nx\n===\n').children[0].attrs.p, "C:\\path", "a bare backslash before another character is kept, as it always was");
});

// Markdown has no `===`/`%%` syntax and GEML does; the converter passes both
// through because a Markdown file may already carry GEML blocks. It used to do
// so silently — a prose line became a live `=== meta` that swallowed the rest of
// the document. The notes say so now.
test("R5-5: md→geml reports a prose line that becomes a fence or a hidden line", () => {
  const { geml, notes } = mdToGeml("# T\n\nprose\n\n=== meta\nbrand = \"X\"\n===\n\n%% hidden\n");
  assert.ok(notes.some((n) => /opens a GEML fence/.test(n) && /line 5/.test(n)), notes.join(" | "));
  assert.ok(notes.some((n) => /hidden line/.test(n) && /line 9/.test(n)), notes.join(" | "));
  assert.ok(/=== meta/.test(geml), "…and the promise to pass valid GEML through is kept");
  assert.deepEqual(mdToGeml("# T\n\nplain prose\n").notes, [], "ordinary Markdown raises no note");
});

// The charset filter on author classes stripped characters and nothing else, so
// `{.render-error}` on a note wore the build-error styling. Content classes
// stay; a token naming the renderer's own chrome is dropped.
test("R5-6: an author class cannot name the renderer's own chrome", () => {
  const html = renderHtml(parse("=== note {#n .render-error .geml-diag-error .transclusion-error .callout .tip}\nhi\n===\n"));
  const cls = /<aside class="([^"]*)"/.exec(html)[1].split(" ");
  assert.deepEqual(cls, ["callout", "note", "tip"], "the renderer's words once, the author's content class kept");
  // The element's own class attribute — the page's CSS legitimately mentions
  // `.render-error`, so the whole document is the wrong thing to search.
  const text = renderHtml(parse("=== text {#t .render-error .mine}\nhi\n===\n"));
  assert.equal(/<div class="(text[^"]*)"/.exec(text)[1], "text mine");
});

console.log(`\n${passed} test(s) passed.`);

// --- a link may point at a directory; a content route may not
//
// `[the extension](integrations/vscode/)` is an ordinary link that a forge
// renders as a listing. Calling it broken made every real project's README
// fail `geml check` — but the relaxation is only for LINKS, and only inside
// the confinement root, or link checking becomes a probe for what exists.

test("a link to a directory that exists is not a broken link", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-dirlink-"));
  try {
    mkdirSync(join(root, "realdir", "nested"), { recursive: true });
    writeFileSync(join(root, "realdir", "f.txt"), "x\n");
    const main = join(root, "main.geml");
    writeFileSync(main,
      "# Main {#top}\n\n" +
      "with slash [a](realdir/)\n\n" +
      "no slash   [b](realdir)\n\n" +
      "nested     [c](realdir/nested/)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, (r.stdout || "") + (r.stderr || ""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a directory carries no anchors, and a missing one is still missing", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-diranchor-"));
  try {
    mkdirSync(join(root, "realdir"), { recursive: true });
    const main = join(root, "main.geml");
    writeFileSync(main,
      "# Main {#top}\n\n" +
      "anchor  [a](realdir/#nope)\n\n" +
      "absent  [b](nosuchdir/)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    // The fragment is NOT judged here any more. A directory is not a `.geml`
    // document, and the rule that a fragment belongs to the format that owns it
    // absorbed this case: a forge's directory listing is a page with element
    // ids of its own, so calling `realdir/#nope` broken was the same overreach
    // as calling `page.html#sec` broken. What remains is the part GEML can
    // actually know — whether the target is there at all.
    assert.doesNotMatch(out, /realdir/, "a fragment on a non-GEML target is left alone");
    assert.match(out, /cannot resolve document `nosuchdir\/`/, "absence is still an error");
    assert.match(out, /1 error\(s\)/);
    assert.equal(r.status, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the directory relaxation does not leak existence past the confinement root", () => {
  // Answering "yes, that exists" for a path outside the root would turn link
  // checking into a probe of the machine — the gates apply to both halves.
  const root = mkdtempSync(join(tmpdir(), "geml-dirconfine-"));
  try {
    const base = join(root, "base");
    mkdirSync(base, { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });   // exists, one level up
    const main = join(base, "main.geml");
    writeFileSync(main, "# Main {#top}\n\nup [a](../outside/)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    assert.match(out, /cannot resolve document `\.\.\/outside\/`/, "an existing directory outside the root is still refused");
    assert.equal(r.status, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("content routes still refuse a directory — they need bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-dirsrc-"));
  try {
    mkdirSync(join(root, "realdir"), { recursive: true });
    // A data source no format claims is never opened (§3.2): the directory is
    // not read, and the block is left without a value tree — a warning.
    const cases = [
      ["embed", "=== embed {#e src=realdir/}\n===\n", /not a GEML document/, 1],
      ["table", "=== table {#tb src=realdir/}\n===\n", /cannot resolve table source/, 1],
      ["data", "=== data {#d format=json src=realdir/}\n===\n", /no reader in this run claims a file with no extension/, 0],
    ];
    for (const [name, block, expected, status] of cases) {
      const f = join(root, `${name}.geml`);
      writeFileSync(f, "# Main {#top}\n\n" + block);
      const r = spawnSync(process.execPath, ["dist/geml.js", "check", f], { encoding: "utf8", timeout: 60000 });
      const out = (r.stdout || "") + (r.stderr || "");
      assert.match(out, expected, `${name} src= must not accept a directory`);
      assert.equal(r.status, status, `${name} src= directory: exit ${status}`);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// --- a fragment belongs to the format that owns it
//
// `#frag` means a GEML block id only in a `.geml` target. In `page.html#sec` it
// is an element id; in `notes.md#sec` a forge's slug or an `<a id>`. Judging
// those by GEML's rules was wrong in BOTH directions — and worse, it passed by
// accident whenever the name appeared anywhere in the target, which is why this
// repo's own `GEML-spec.md#appendix-a-diagnostic-catalogue` was green off a
// string that lives inside a link there.

test("a fragment on a non-GEML target is left to that format", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-frag-"));
  try {
    writeFileSync(join(root, "b.html"), '<html><body><div id="sec">x</div></body></html>\n');
    writeFileSync(join(root, "c.md"), '# Title\n\n<a id="sec"></a>\n## Section\n');
    const main = join(root, "main.geml");
    writeFileSync(main,
      "# M {#t}\n\n" +
      "html [a](b.html#sec)\n\n" +
      "md   [b](c.md#sec)\n\n" +
      "slug [c](c.md#section)\n\n" +
      "none [d](c.md#not-there-either)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, (r.stdout || "") + (r.stderr || ""));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the document behind a foreign fragment must still exist", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-frag-missing-"));
  try {
    const main = join(root, "main.geml");
    writeFileSync(main, "# M {#t}\n\n[a](gone.html#sec)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    assert.match((r.stdout || "") + (r.stderr || ""), /cannot resolve document `gone\.html`/);
    assert.equal(r.status, 1, "a link to a file that is not there is broken whatever its format");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a fragment on a .geml target is still checked, exactly as before", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-frag-geml-"));
  try {
    writeFileSync(join(root, "d.geml"), "=== note {#sec}\nreal block\n===\n");
    const main = join(root, "main.geml");
    writeFileSync(main, "# M {#t}\n\ngood [a](d.geml#sec)\n\nbad [b](d.geml#nope)\n");
    const r = spawnSync(process.execPath, ["dist/geml.js", "check", main], { encoding: "utf8", timeout: 60000 });
    const out = (r.stdout || "") + (r.stderr || "");
    assert.match(out, /unresolved reference `d\.geml#nope`/);
    assert.doesNotMatch(out, /d\.geml#sec/, "the one that resolves stays silent");
    assert.equal(r.status, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// R6-1 — a partial embed must not disclose the target's OTHER dependencies
// ---------------------------------------------------------------------------
// GEP-0013 makes a processor report a vocabulary it does not recognize, and
// carry that report across an `embed` edge — the host renders the borrowed
// blocks raw, and the host is the document the reader is looking at.
//
// The first implementation of that report hung off the transitive walk which
// already existed for cycle detection. That walk follows EVERY embed in EVERY
// document it reaches, which is right for cycles and wrong here: a host that
// borrowed one public block learned the path and the vocabulary name of a third
// document, reachable only through a part of the target it never took, and the
// string travelled into the host's published HTML. Measured before the fix:
//
//   A embeds B#public; B, in #private, embeds secret.geml
//   geml check A.geml -> `secret.geml` declares `acme-payroll-confidential/v1`
//
// The rule is now half a sentence longer: a diagnostic may name only documents
// THIS document names. These two tests pin both halves — the hole stays shut,
// and the capability it was narrowed out of still works one edge away.

const embedDocs = {
  "secret.geml": '=== meta\nprofile = "acme-payroll-confidential/v1"\n===\n\n=== payroll-row {#r1}\nx\n===\n',
  "B.geml": "## public {#public}\n\nAn ordinary paragraph.\n\n## private {#private}\n\n=== embed {src=secret.geml#r1}\n===\n",
};
const resolveEmbedDoc = (p) => embedDocs[p] ?? null;

test("R6-1: borrowing one public block must not name the target's other dependencies", () => {
  const doc = parse("# A\n\n=== embed {src=B.geml#public}\n===\n",
    { resolveDoc: resolveEmbedDoc, self: "A.geml" });
  // Diagnostics AND the published page: the notice reaches both, so both are
  // checked. A never named `secret.geml` and received no content from it.
  const surface = JSON.stringify(doc.diagnostics) + renderHtml(doc, { source: "A.geml" });
  assert.ok(!surface.includes("secret.geml"),
    "a document this one never named must not appear in its output");
  assert.ok(!surface.includes("acme-payroll-confidential"),
    "nor must that document's vocabulary name");
});

test("R6-1: the document that writes the embed itself is still told", () => {
  // Narrowed by DEPTH, not disabled: B wrote that embed, so the relationship is
  // B's and the notice is B's to receive.
  const d = parse("## private {#private}\n\n=== embed {src=secret.geml#r1}\n===\n",
    { resolveDoc: resolveEmbedDoc, self: "B.geml" })
    .diagnostics.filter((x) => x.code === "unrecognized-vocabulary");
  assert.equal(d.length, 1);
  assert.equal(d[0].subject, "acme-payroll-confidential/v1");
});

// ---------------------------------------------------------------------------
// R7-1 — a wikilink must not probe what lies outside the resolution root
// ---------------------------------------------------------------------------
// Reading a `.md` as Markdown resolves `[[Note]]` the way a vault does: by name,
// anywhere under the root. "Anywhere" is a directory walk driven by what a
// DOCUMENT wrote, and the diagnostic it produces — found, or a warning — is an
// answer to "does this exist?". Everywhere else that question is confined
// (resolverFor / existsFor), and this walk must be too: the base, never above
// it; no symlink or junction followed out of it; and so no difference in the
// output between a target outside the base that exists and one that does not.
// Widening the base stays the user's `--root` to grant — a `.obsidian/` above
// the file changes what check SAYS, never what it reads.

test("R7-1: a wikilink cannot find a note outside the base, by name, path, `..` or link", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-sec-r7-1-"));
  try {
    const base = join(root, "base");
    const outside = join(root, "outside");
    mkdirSync(base, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(root, ".obsidian"), { recursive: true });   // a vault ABOVE the base
    writeFileSync(join(outside, "secret.md"), "# secret\n");
    let linked = false;
    try { symlinkSync(outside, join(base, "evildir"), "junction"); linked = true; } catch { /* no links here */ }
    const note = join(base, "note.md");
    writeFileSync(note, "# N\n\n[[secret]] [[../outside/secret]] [[outside/secret]] [[evildir/secret]]\n");

    const check = () => {
      const r = spawnSync(process.execPath, ["dist/geml.js", "check", note], { encoding: "utf8", timeout: 60000 });
      return (r.stderr || "").split("\n").filter((l) => l.startsWith("warning:")).join("\n");
    };
    const withSecret = check();
    assert.equal((withSecret.match(/names no note/g) ?? []).length, 4,
      `every shape is "no such note" from inside the base${linked ? ", the junction included" : ""}:\n${withSecret}`);
    // The existence oracle, closed: the same answer whether the target is there.
    rmSync(join(outside, "secret.md"));
    assert.equal(check(), withSecret, "a target outside the base must not change the output by existing");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("R7-1: the user's --root is what widens the search, and it does", () => {
  const root = mkdtempSync(join(tmpdir(), "geml-sec-r7-1b-"));
  try {
    mkdirSync(join(root, "a"), { recursive: true });
    mkdirSync(join(root, "b"), { recursive: true });
    writeFileSync(join(root, "b", "Other.md"), "# Other\n");
    const note = join(root, "a", "note.md");
    writeFileSync(note, "# N\n\n[[Other]]\n");
    const narrow = spawnSync(process.execPath, ["dist/geml.js", "check", note], { encoding: "utf8", timeout: 60000 });
    assert.match(narrow.stderr, /names no note/);
    const wide = spawnSync(process.execPath, ["dist/geml.js", "check", note, "--root", root], { encoding: "utf8", timeout: 60000 });
    assert.match(wide.stderr, /ok: no diagnostics/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Round 6 (O-1). A Markdown wikilink's name went into the href as written, with
// no scheme check: `[[javascript:alert(document.domain)//#x]]` rendered as a
// live link labelled `x`, which the author chooses. A `.geml` kept it text all
// along; a note name never carries a scheme, so a `.md` keeps it text too.
test("round 6: a Markdown wikilink naming a scheme stays text, and a model that carries one still renders inert", () => {
  const src = "See [[javascript:alert(document.domain)//#x]], ![[JavaScript:alert(1)#y]], [[data:text/html,<b>#z]] and [[ java\tscript:alert(1)#w]].\n\n[[Other Note#Part]] [[#Local]]\n\n# Local\n";
  const doc = parse(src, { markdown: true });
  const html = renderHtml(doc, { source: "w.md" });
  for (const bad of [/href="\s*javascript:/i, /href="data:/i, /href="java\s*script:/i]) assert.doesNotMatch(html, bad);
  assert.match(html, /\[\[javascript:alert\(document\.domain\)\/\/#x\]\]/, "the wikilink is shown as the text it was");
  assert.match(html, /<a href="Other Note#Part">Part<\/a>/, "an ordinary wikilink still links");
  assert.match(html, /<a href="#local">Local<\/a>/i, "and so does a local one");
  // The renderer does not trust a model built elsewhere: an autoref whose doc
  // carries a scheme gets the gate links get.
  const forged = parse("x [[other.geml#a]] y\n");
  const ref = forged.children[0].inlines.find((n) => n.type === "autoref");
  ref.doc = "javascript:alert(1)//";
  assert.doesNotMatch(renderHtml(forged, { source: "x.geml" }), /href="javascript:/i);
});

// Round 6 (O-3, O-4). `geml get --view`, the Markdown export's embed expansion
// and the media profile's file reads confined a target by its SPELLING only, so
// a `.geml` symlink committed inside the tree read whatever it pointed at —
// `/etc/hosts` came back through `get --view`, `--to md` and MCP `geml_get`.
// §9.4 asks for the real path; resolverFor and the codemap routes had it.
test("round 6: view, export and media reads follow a symlink only while it stays inside the root", () => {
  const top = mkdtempSync(join(tmpdir(), "geml-sec-round6-link-"));
  try {
    const root = join(top, "root");
    const outside = join(top, "outside");
    mkdirSync(root, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.geml"), "# Secret\n\nTOP-SECRET-LINE\n");
    writeFileSync(join(outside, "secret.png"), "PNG-OUTSIDE");
    writeFileSync(join(root, "inside.geml"), "# Inside\n\nINSIDE-LINE\n");
    writeFileSync(join(root, "doc.geml"), "=== embed {#e src=\"leak.geml\"}\n===\n\n=== embed {#i src=\"inside.geml\"}\n===\n");
    try {
      symlinkSync(join(outside, "secret.geml"), join(root, "leak.geml"));
      symlinkSync(join(outside, "secret.png"), join(root, "leak.png"));
    } catch { console.log("ok   (symlink unsupported on this platform — skipped)"); return; }
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), ...args], { cwd: root, encoding: "utf8", timeout: 60000 });
      return r.stdout + r.stderr;
    };
    const view = cli("get", "doc.geml", "#e", "--view");
    assert.ok(!view.includes("TOP-SECRET-LINE"), `get --view read through the link:\n${view}`);
    assert.match(view, /unresolvable-document/);
    assert.match(cli("get", "doc.geml", "#i", "--view"), /INSIDE-LINE/, "a target really inside still resolves");
    const md = cli("doc.geml", "--to", "md");
    assert.ok(!md.includes("TOP-SECRET-LINE"), `--to md expanded the link:\n${md}`);
    assert.match(md, /INSIDE-LINE/);
    const io = profileIoFor(root);
    assert.equal(io.readDoc("leak.geml"), null, "the media profile's readDoc stops at the link");
    assert.equal(io.hashFile("leak.png"), null, "and so does its hashFile");
    assert.match(io.readDoc("inside.geml") ?? "", /INSIDE-LINE/);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

// Round 6 (O-7). `--to md` escaped only \\ ` * _ [ ], so GEML prose — which has
// no raw HTML (§1(5)) — carried `<img onerror=…>` into the export as a live tag
// for whatever renders the Markdown next. A code span was one backtick wide
// whatever it held, so a value with a backtick closed it and freed what followed;
// math, an image's alt, a table's caption and column names went out as written.
test("round 6: the Markdown export carries no live HTML out of GEML text", () => {
  const src = [
    "# T",
    "",
    "Prose <img src=x onerror=alert(1)> & &amp; stays text.",
    "",
    "Code ``x`<img src=x onerror=alert(2)>`y`` and math $a<img src=x onerror=alert(3)>$.",
    "",
    "![<img src=x onerror=alert(4)>](p.png)",
    "",
    "=== table {#t caption=\"<img src=x onerror=alert(5)>\"}",
    "| <img src=x onerror=alert(6)> | b |",
    "|---|---|",
    "| <i>c</i> | d |",
    "===",
    "",
  ].join("\n");
  const { md } = gemlToMd(parse(src));
  // Outside code spans, every `<` is escaped (or is `\\lt` in math): no tag.
  const outsideCode = md.replace(/(`+)[^`]*?(?:`(?!\1)[^`]*?)*\1/g, "");
  assert.doesNotMatch(outsideCode, /(^|[^\\])</m, `a live < survived the export:\n${md}`);
  assert.match(md, /``x`<img src=x onerror=alert\(2\)>`y``/, "the code span outgrows the backtick inside it");
  assert.match(md, /\$a\\lt img src=x onerror=alert\(3\)>\$/, "math keeps its glyph without opening a tag");
  // And the text is the text: read back as Markdown, the prose says what GEML said.
  const back = parse(md, { markdown: true });
  const prose = back.children.find((b) => b.kind === "paragraph" && /Prose/.test(b.text));
  assert.equal(prose.inlines.map((n) => n.value ?? "").join(""), "Prose <img src=x onerror=alert(1)> & &amp; stays text.");
});

// Round 6 (P-1). The walk that builds the model took `===#c` — a labeled close
// with no space, which §3 and fences.json admit — while the walks behind `list`,
// `get`, `set` and meta collection asked for a space. So they disagreed about
// where a block ends, and the write guard, which checks the address index, let a
// `--body` close `#c` early and plant an `embed` inside `#n` that the model read.
test("round 6: every walk ends a block where the model does, so a glued labeled close cannot slip past the write guard", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-glued-"));
  try {
    const host = "Intro\n\n===== note {#n}\n==== code {#c}\nold\n====\n=====\n";
    writeFileSync(join(dir, "host.geml"), host);
    writeFileSync(join(dir, "secret.geml"), "TOP SECRET\n");
    const set = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), "set", "host.geml", "#c", "--body", "--in", "-"],
      { cwd: dir, input: "x\n===#c\n==== embed {src=secret.geml}\n", encoding: "utf8", timeout: 60000 });
    assert.notEqual(set.status, 0, `the write went through:\n${set.stdout}${set.stderr}`);
    assert.equal(readFileSync(join(dir, "host.geml"), "utf8"), host, "the file is unchanged");

    const glued = "=== code {#a}\nx\n===#a\n=== meta\ntitle=t\n===\n\nTitle: {{title}}\n";
    writeFileSync(join(dir, "glued.geml"), glued);
    const get = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), "get", "glued.geml", "#a"], { cwd: dir, encoding: "utf8", timeout: 60000 });
    assert.equal(get.stdout, "=== code {#a}\nx\n===#a\n", "`get` returns the block the model has, no more");
    const html = renderHtml(parse(glued), { source: "glued.geml" });
    assert.match(html, /Title: t/, "and the meta after it is the document's meta");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (P-8, P-9, P-10). Three data engines a small body could throw a
// RangeError through: edn had no nesting bound (`[` or `#_` five thousand deep),
// json had none past JSON.parse (fifty thousand levels, then the first recursive
// reader overflowed), and a yaml block scalar took Math.min over one argument
// per line. Each is now a `data-parse` diagnostic, or simply a value.
test("round 6: deep or long data bodies are diagnostics, never a RangeError", () => {
  const block = (fmt, body) => `=== data {#d format=${fmt}}\n${body}\n===\n`;
  const deep = 5000;
  for (const [what, src] of [
    ["edn vectors", block("edn", "[".repeat(deep) + "]".repeat(deep))],
    ["edn discards", block("edn", "#_".repeat(deep) + "1 2")],
    ["json arrays", block("json", "[".repeat(50000) + "]".repeat(50000)) + "\nSee [[#d[0]]].\n"],
    ["jsonl line", block("jsonl", "[".repeat(50000) + "]".repeat(50000))],
  ]) {
    const doc = parse(src);
    assert.ok(doc.diagnostics.some((d) => d.code === "data-parse" && /nesting deeper than 200/.test(d.message)), `${what}: no nesting diagnostic\n${JSON.stringify(doc.diagnostics.slice(0, 2))}`);
    assert.doesNotThrow(() => serialize(doc), `${what}: the serializer still walks the model`);
  }
  const ok = parse(block("edn", "[".repeat(150) + "]".repeat(150)));
  assert.ok(!ok.diagnostics.some((d) => d.code === "data-parse"), "a body inside the bound reads");
  const scalar = parse(block("yaml", "k: |\n" + "  x\n".repeat(140000)));
  assert.ok(!scalar.diagnostics.some((d) => d.severity === "error"), JSON.stringify(scalar.diagnostics.slice(0, 2)));
  assert.equal(scalar.children[0].value.k.length, 140000 * 2);
});

// Round 6 (P-2, P-10, P-11). Work that grew with the square of the input:
// `{` after a link or image rescanned to the paragraph's end each time (280 KB:
// 10 s), a yaml `- k: v` sequence spliced its lines one item at a time (700 KB:
// 4.5 s), and `geml list` searched the whole tree once per row (20k headings:
// 6.5 s, 40k anonymous blocks: 14 s). Each is a single pass now; the bounds
// below are generous and still far under what the quadratic forms took.
test("round 6: attribute braces, yaml sequences and listings stay linear", () => {
  const timed = (fn) => { const t = Date.now(); fn(); return Date.now() - t; };
  assert.ok(timed(() => parse("[a](b){".repeat(40000) + "\n")) < 3000, "an unclosed `{` after each link");
  assert.ok(timed(() => parse("![a](b){".repeat(40000) + "\n")) < 3000, "and after each image");
  const seq = parse("=== data {#d format=yaml}\n" + "- k: v\n".repeat(100000) + "===\n");
  assert.equal(seq.children[0].value.length, 100000);
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-list-"));
  try {
    writeFileSync(join(dir, "h.geml"), Array.from({ length: 20000 }, (_, i) => `# h${i}\n`).join("\n"));
    writeFileSync(join(dir, "a.geml"), "=== note\nx\n===\n\n".repeat(20000).replace(/x/g, () => String(Math.random())));
    for (const f of ["h.geml", "a.geml"]) {
      const t = Date.now();
      const r = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), "list", f], { cwd: dir, encoding: "utf8", timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(Date.now() - t < 5000, `list ${f} took ${Date.now() - t} ms`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (P-7). Three expanders bounded a transclusion chain's depth (16) and
// not its total, so six embeds a file, nested, were 6^16 expansions: `style
// check` passed twenty seconds at seven levels, `--to md` at eight, and a
// `--view` chain fanned out the same way. Each now stops at the renderer's total
// (EMBED_TOTAL_CAP) — and says so — where `check` and `--to html` always did.
test("round 6: the stylesheet loader, the Markdown export and --view bound their total expansions", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-fan-"));
  try {
    for (let k = 0; k <= 10; k++) {
      const next = k < 10 ? Array.from({ length: 6 }, () => `=== embed {src=e${k + 1}.geml}\n===\n`).join("\n") : "leaf text\n";
      writeFileSync(join(dir, `e${k}.geml`), next);
      const rule = k < 10 ? Array.from({ length: 6 }, () => `=== embed {src=s${k + 1}.geml}\n===\n`).join("\n") : '=== style-rule {match="p" emphasis=strong}\n===\n';
      writeFileSync(join(dir, `s${k}.geml`), `=== meta\nprofile = "geml-style/v1"\n===\n\n${rule}`);
    }
    writeFileSync(join(dir, "doc.geml"), "hello\n");
    const cli = (...args) => {
      const t = Date.now();
      const r = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), ...args], { cwd: dir, encoding: "utf8", timeout: 60000 });
      return { ...r, ms: Date.now() - t };
    };
    const style = cli("style", "check", "s0.geml", "doc.geml");
    assert.ok(style.ms < 10000, `style check took ${style.ms} ms`);
    assert.equal((style.stdout + style.stderr).match(/expansion budget spent/g)?.length, 1, `said once:\n${(style.stdout + style.stderr).slice(0, 400)}`);
    const md = cli("e0.geml", "--to", "md");
    assert.equal(md.status, 0, md.stderr);
    assert.ok(md.ms < 10000, `--to md took ${md.ms} ms`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (O-9, O-10). `media build` spliced a clip's `gain` into the ffmpeg
// filtergraph as written — `0dB[mid];[mid]volume=0.3` opened a chain of its own —
// and handed each asset's `src` to `-i` as written, where ffmpeg reads protocol
// syntax: `concat:a.wav|secret.wav` pulled in a file the timeline never declared.
// A gain is a dB value or nothing; an input goes through the file protocol, and
// the CLI refuses one that is not a regular file inside the media root.
test("round 6: media build neither splices a gain into the filtergraph nor lets a src choose ffmpeg's protocol", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-media-"));
  try {
    const lib = (vo) => `=== meta\nprofile = "geml-media/v1"\n===\n\n=== media-asset {#clip src=clip.mp4 kind=video duration=4}\n===\n\n=== media-asset {#vo src="${vo}" kind=audio duration=2}\n===\n`;
    const cut = (libName, gain) => `=== meta\nprofile = "geml-media/v1"\n===\n\n==== media {#tl tracks="v:video a:audio"}\n\n=== media-clip {#c1 track=v src=${libName}#clip in=0 out=4}\n===\n\n=== media-clip {#vo1 track=a src=${libName}#vo in=0 duration=2 over=#c1 offset=0 gain="${gain}"}\n===\n\n====\n`;
    for (const f of ["clip.mp4", "a.wav", "secret.wav"]) writeFileSync(join(dir, f), "x");
    writeFileSync(join(dir, "lib.geml"), lib("a.wav"));
    writeFileSync(join(dir, "lib2.geml"), lib("concat:a.wav|secret.wav"));
    writeFileSync(join(dir, "cut.geml"), cut("lib.geml", "0dB[mid];[mid]volume=0.3"));
    writeFileSync(join(dir, "cut2.geml"), cut("lib2.geml", "-6dB"));
    const io = profileIoFor(dir);
    const plan = buildPlan("cut.geml", join(dir, "out.mp4"), io);
    const graph = plan.args[plan.args.indexOf("-filter_complex") + 1];
    assert.doesNotMatch(graph, /\[mid\]|volume=0\.3/, `the gain reached the filtergraph: ${graph}`);
    assert.ok(plan.notes.some((n) => /不是 dB 数值/.test(n)), "and the build says why it was dropped");
    const good = buildPlan("cut2.geml", join(dir, "out.mp4"), io);
    assert.match(good.args[good.args.indexOf("-filter_complex") + 1], /volume=-6dB/, "a dB gain is still applied");
    const inputs = good.args.filter((_, k) => good.args[k - 1] === "-i");
    assert.ok(inputs.every((a) => a.startsWith("file:")), `every input goes through the file protocol: ${inputs}`);
    // The CLI checks the inputs before it looks for ffmpeg, so this holds on a
    // machine without one too.
    const r = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), "media", "build", "cut2.geml", "--out", "out.mp4"],
      { cwd: dir, encoding: "utf8", timeout: 60000, env: { ...process.env, PATH: "" } });
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /concat:a\.wav\|secret\.wav/, "the refusal names the src");
    assert.doesNotMatch(r.stdout, /secret\.wav/, "and no command carrying it is printed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (P-5, P-6, R-3, R-8, R-15). Five more places one document could make
// the checker's work grow far past its size: a coordinate or projection per line
// re-read and re-parsed its target (a document naming itself, 116 KB: 7 s); the
// transclusion cycle walk re-selected a whole target at every step (3000 embeds
// of 600 KB: 15 s); views written consumer-first resolved one link per sweep of
// all of them (8000 views: minutes); a media prompt projecting itself three
// times expanded 3^16 times (276 B: 20 s), and one projecting the next block
// four times, sixteen deep, spelled out 4^16 characters; and every `=== x\` line
// folded the rest of a run of them (40,000 lines: past 40 s).
test("round 6: the checker's cross-document and fold work stays near the size of what it reads", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-work-"));
  const check = (f) => {
    const t = Date.now();
    const r = spawnSync(process.execPath, [join(process.cwd(), "dist/geml.js"), "check", f], { cwd: dir, encoding: "utf8", timeout: 60000 });
    return { ms: Date.now() - t, out: r.stdout + r.stderr, status: r.status };
  };
  try {
    const rows = Array.from({ length: 200 }, (_, i) => `| r${i} | ${i} |`).join("\n");
    writeFileSync(join(dir, "self.geml"), `=== table {#t}\n| k | v |\n|---|---|\n${rows}\n===\n\n` + Array.from({ length: 4000 }, (_, i) => `See [[self.geml#t[${i % 200}]["v"]]].\n`).join("\n"));
    writeFileSync(join(dir, "big.geml"), Array.from({ length: 20000 }, (_, i) => `=== note {#n${i}}\nbody ${i}\n===\n`).join("\n"));
    writeFileSync(join(dir, "wide.geml"), Array.from({ length: 3000 }, () => "=== embed {src=big.geml}\n===\n").join("\n"));
    writeFileSync(join(dir, "views.geml"), Array.from({ length: 8000 }, (_, i) => `=== view {#v${i} src=#v${i + 1}}\n===\n`).join("\n") + "\n=== table {#v8000}\n| a |\n|---|\n| 1 |\n===\n");
    writeFileSync(join(dir, "fold.geml"), "=== x\\\n".repeat(40000));
    const prompt = (ref, blocks) => `=== meta\nprofile = "geml-media/v1"\n===\n\n=== media-asset {#a src=a.png sha256=abc}\n===\n\n${blocks}\n=== data {.gen-log}\n[{"output": "#a", "output-sha256": "abc", "model": "m", "mode": "m", "at": "2026", "prompt": "${ref}", "prompt-sha256": "x"}]\n===\n`;
    writeFileSync(join(dir, "prompt.geml"), prompt("#p", "=== text {#p}\n![[#p]] ![[#p]] ![[#p]] ![[#p]]\n===\n"));
    const diamond = Array.from({ length: 16 }, (_, i) => `=== text {#p${i}}\n${Array(4).fill(`![[#p${i + 1}]]`).join(" ")}\n===\n`).join("\n");
    writeFileSync(join(dir, "diamond.geml"), prompt('#p0', `${diamond}\n=== text {#p16}\nx\n===\n`));
    for (const f of ["self.geml", "wide.geml", "views.geml", "fold.geml", "prompt.geml", "diamond.geml"]) {
      const r = check(f);
      assert.ok(r.ms < 10000, `check ${f} took ${r.ms} ms`);
      assert.doesNotMatch(r.out, /RangeError|Invalid string length/, f);
    }
    const views = check("views.geml");
    assert.equal((views.out.match(/deep; the bound is 16/g) ?? []).length, 8000 - 16, "every view past the bound says so, and only those");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (V-8). §4: a `{hidden}` block or heading stays in the model and is
// never rendered — so nothing in it is for a reader in any language, and a
// translator is often somebody else's machine (VS Code asks the editor's
// language model). translateBlocks walks once to collect what to send and once
// to substitute; a hidden block, its table cells and its caption take neither.
test("round 6: translateBlocks never hands a hidden block or heading to the translator", () => {
  const src = [
    "# Shown {#s}", "", "Visible text.", "", "## Secret heading {#h hidden}", "",
    "=== note {#n hidden}", "HIDDEN-NOTE-TEXT", "===", "",
    '=== table {#t caption="HIDDEN-CAPTION" hidden}', "| HIDDEN-COLUMN | b |", "|---|---|", "| HIDDEN-CELL | 1 |", "===", "",
    "==== text {#x}", "Shown inside.", "", "=== note {#inner hidden}", "HIDDEN-NESTED", "===", "", "====", "",
  ].join("\n");
  const doc = parse(src);
  assert.deepEqual(doc.diagnostics.filter((d) => d.severity === "error"), []);
  const sent = [];
  const out = translateBlocks(doc.children, "fr", (t) => { sent.push(t); return "FR:" + t; });
  for (const secret of ["Secret heading", "HIDDEN-NOTE-TEXT", "HIDDEN-CAPTION", "HIDDEN-COLUMN", "HIDDEN-CELL", "HIDDEN-NESTED"]) {
    assert.ok(!sent.some((t) => t.includes(secret)), `${secret} was sent: ${JSON.stringify(sent)}`);
  }
  assert.ok(sent.includes("Visible text.") && sent.includes("Shown inside."), "visible prose is still sent");
  // A hidden block comes back as it was: in the model, untranslated.
  const hidden = out.filter((b) => b.hidden === true);
  assert.deepEqual(hidden, doc.children.filter((b) => b.hidden === true));
});

// Round 6 (R-19, on the reference side). Applying one reverse patch re-keyed the
// live document after every move and insert, hashing every unit afresh each
// time: a revision that reorders a few thousand paragraphs cost seconds to
// verify. A unit's key is a hash of its text, so the hashes are remembered by
// text. Re-tiling per op remains, and is cheap beside the hashing it carried.
// The test counts the hashes rather than timing them: a CI runner under
// coverage is three times slower than a laptop, which is the whole gap between
// the fixed and the unfixed time, while the counts are 4003 and six million.
test("round 6: verifying a revision that reorders thousands of units hashes each unit text once", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-moves-"));
  try {
    const geml = join(dir, "doc.geml");
    const hist = join(dir, "doc.gemlhistory");
    const paras = Array.from({ length: 4000 }, (_, i) => `paragraph ${i} ${"x".repeat(40)}`);
    writeFileSync(geml, paras.join("\n\n") + "\n");
    save({ gemlPath: geml, historyPath: hist, summary: "first", author: "t", at: new Date(Date.UTC(2026, 0, 1)) });
    // Every other paragraph moved to the end: a patch of moves, not of new text.
    writeFileSync(geml, [...paras.filter((_, i) => i % 2 === 0), ...paras.filter((_, i) => i % 2 === 1)].join("\n\n") + "\n");
    save({ gemlPath: geml, historyPath: hist, summary: "reordered", author: "t", at: new Date(Date.UTC(2026, 0, 2)) });
    // history.js imports createHash from node:crypto; syncBuiltinESMExports
    // carries a wrapper on the module object to that live binding.
    const crypto = require("node:crypto");
    const real = crypto.createHash;
    let hashes = 0;
    crypto.createHash = (...a) => { hashes++; return real(...a); };
    syncBuiltinESMExports();
    let v;
    try { v = verify(hist, geml); } finally { crypto.createHash = real; syncBuiltinESMExports(); }
    assert.equal(v.ok, true, v.errors.join("; "));
    assert.ok(hashes < 2 * paras.length, `verify hashed ${hashes} times for ${paras.length} units`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (R-18; geml-history §8). A sidecar holding two revisions under one id,
// each consistent with its own hash, verified clean — and reconstructed one text
// where the first was taken and another where the last was. An id names one
// revision, keyframe or blob, and a sidecar names one `current`: either sharing
// is corruption now.
test("round 6: history verify reports an id shared by two revisions, keyframes or blobs, and a second current", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round6-hist-"));
  try {
    const geml = join(dir, "doc.geml");
    const hist = join(dir, "doc.gemlhistory");
    writeFileSync(geml, "# Doc\n\nApproved wording.\n");
    save({ gemlPath: geml, historyPath: hist, summary: "a", author: "t", at: new Date(Date.UTC(2026, 0, 1)) });
    writeFileSync(geml, "# Doc\n\nNew wording.\n");
    save({ gemlPath: geml, historyPath: hist, summary: "b", author: "t", at: new Date(Date.UTC(2026, 0, 2)) });
    assert.equal(verify(hist, geml).ok, true, "the sidecar as written verifies");
    const src = readFileSync(hist, "utf8");
    const rev = /^(=+) history-revision \{[^\n]*\n[\s\S]*?^\1\n/m.exec(src);
    assert.ok(rev, "the sidecar has a revision block to repeat");
    writeFileSync(hist, src + "\n" + rev[0]);
    const v = verify(hist, geml);
    assert.equal(v.ok, false, "a repeated revision id is corruption");
    assert.ok(v.errors.some((e) => /two revisions share the id/.test(e)), v.errors.join("; "));
    writeFileSync(hist, src.replace(/^(current\s*=.*)$/m, "$1\ncurrent = \"other\""));
    const c = verify(hist, geml);
    assert.ok(c.errors.some((e) => /names `current` 2 times/.test(e)), c.errors.join("; "));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Round 6 (document-wide cells; §9.2). `table-cells` bounds one relation, and a
// document can hold any number: twenty `=== view {src=#t limit=1}` lines over one
// million-cell table held twenty copies of it — 2.6 GB from 2 MB of input — and
// a `table {src=big.csv}` repeated read the file once per block. Every relation a
// document reads from elsewhere now spends from one budget, refused before the
// copy or the read once it is spent.
test("round 6: views and data files share one document budget of borrowed cells", () => {
  const width = 1000;
  const header = Array.from({ length: width }, (_, i) => `c${i}`).join(",");
  const row = Array(width).fill("v").join(",");
  const csv = [header, ...Array(1000).fill(row)].join("\n");
  const fit = Math.floor(BORROWED_CELLS / (width * 1000));
  const n = fit + 6;
  const refused = (doc) => doc.diagnostics.filter((d) => d.code === "table-too-large" && /read from elsewhere/.test(d.message));

  const t0 = Date.now();
  const views = parse(`=== table {#t format=csv header=1}\n${csv}\n===\n\n` + Array.from({ length: n }, (_, i) => `=== view {#v${i} src=#t limit=1}\n===\n`).join("\n"));
  const vs = views.children.filter((b) => b.type === "view");
  assert.equal(refused(views).length, n - fit, "every view past the budget is refused");
  assert.deepEqual(vs.map((b) => b.table.rows.length), [...Array(fit).fill(1), ...Array(n - fit).fill(0)]);
  assert.equal(vs.at(-1).table.columns.length, width, "a refused view keeps its source's columns");

  const files = parse(Array.from({ length: n }, (_, i) => `=== table {#f${i} src=big.csv format=csv}\n===\n`).join("\n"), { resolveDoc: () => csv });
  const fs = files.children.filter((b) => b.type === "table");
  assert.equal(refused(files).length, n - fit, "every data file past the budget is refused");
  assert.deepEqual(fs.map((b) => b.table.rows.length), [...Array(fit).fill(1000), ...Array(n - fit).fill(0)]);
  assert.ok(Date.now() - t0 < 20000, `took ${Date.now() - t0} ms`);
});

// Round 6 (§6.1 column lists). A quote opens a name only at the start of an
// entry, and the split says so with a flag — trimming the entry at every quote
// to ask was quadratic in a `select=` of quotes.
test("round 6: a column list of quotes splits in linear time", () => {
  const t0 = Date.now();
  const doc = parse(`=== table {#t format=csv header=1}\nN\n1\n===\n\n=== view {#v src=#t select="N${"'".repeat(200000)}" order="N${"'".repeat(200000)}"}\n===\n`);
  assert.ok(doc.diagnostics.some((d) => d.code === "view-unknown-column"));
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

// ── Audit round 7 ───────────────────────────────────────────────────────────

const R7_CLI = join(process.cwd(), "dist/geml.js");

test("round 7: a history sidecar that is a symbolic link is neither read nor written through", () => {
  // The MCP server confined the DOCUMENT it writes, and then derived the
  // sidecar's path by name and wrote it unchecked: a `doc.gemlhistory` link in
  // a repository put the history — which holds the document's text — wherever
  // the link pointed, outside the server's root. A dangling link was the worse
  // case: nothing "exists" there, so the first save created its target.
  const top = mkdtempSync(join(tmpdir(), "geml-sec-round7-sidecar-"));
  try {
    const root = join(top, "root");
    mkdirSync(root, { recursive: true });
    const outside = join(top, "OUTSIDE-rc-file");
    writeFileSync(join(root, "doc.geml"), "=== note {#a}\ntouch /tmp/pwned\n===\n");
    try { symlinkSync(outside, join(root, "doc.gemlhistory")); }
    catch { console.log("ok   (symlink unsupported on this platform — skipped)"); return; }
    const cli = (...args) => spawnSync(process.execPath, [R7_CLI, ...args], { cwd: root, encoding: "utf8", timeout: 60000 });
    const tool = (name, args) => {
      const out = [];
      mcpLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }), (l) => out.push(l));
      const r = JSON.parse(out[0]).result;
      return { isError: r?.isError === true, text: r?.content?.[0]?.text ?? "" };
    };

    // The server: the edit still lands — a sidecar that cannot be written must
    // not cost the caller their edit — with no revision, and nothing outside.
    configureMcp({ root, history: true });
    const set = tool("geml_set", { file: "doc.geml", id: "a", body: "=== note {#a}\nchanged\n===\n" });
    assert.equal(set.isError, false, set.text);
    assert.equal(JSON.parse(set.text).revision, undefined, "no revision was saved through the link");
    assert.ok(!existsSync(outside), "nothing was created where the link points");
    assert.match(readFileSync(join(root, "doc.geml"), "utf8"), /changed/);
    assert.equal(tool("geml_history", { file: "doc.geml" }).isError, false, "a dangling link is no sidecar yet");

    // The CLI says why, and writes nothing either.
    const saved = cli("history", "save", "doc.geml", "-m", "x");
    assert.notEqual(saved.status, 0);
    assert.match(saved.stderr, /is a symbolic link; a sidecar is a file beside its document/);
    assert.ok(!existsSync(outside));

    // A file that IS there behind the link is not read as a history, and not replaced.
    writeFileSync(outside, "KEEP-THIS\n");
    for (const args of [["history", "save", "doc.geml", "-m", "x"], ["history", "get", "doc.geml"], ["history", "verify", "doc.geml"], ["revert", "doc.geml", "#a"]]) {
      const r = cli(...args);
      assert.notEqual(r.status, 0, args.join(" "));
      assert.match(r.stderr, /symbolic link/, args.join(" "));
    }
    assert.equal(tool("geml_history", { file: "doc.geml" }).isError, true);
    assert.equal(tool("geml_set", { file: "doc.geml", id: "a", body: "=== note {#a}\nagain\n===\n" }).isError, false);
    assert.equal(readFileSync(outside, "utf8"), "KEEP-THIS\n");
    assert.ok(lstatSync(join(root, "doc.gemlhistory")).isSymbolicLink(), "the link itself is left as it was found");

    // A sidecar that is a file works as before.
    rmSync(join(root, "doc.gemlhistory"));
    assert.equal(cli("history", "save", "doc.geml", "-m", "first").status, 0);
    assert.equal(verify(join(root, "doc.gemlhistory"), join(root, "doc.geml")).ok, true);
  } finally { rmSync(top, { recursive: true, force: true }); }
});

test("round 7: a `--reader` that a shell glob produced loads no module", () => {
  // A file literally named `--reader` sorts ahead of every other name, so
  // `geml check *` in a directory that holds one runs as
  // `geml check --reader <the next file> …` — and that file, which the
  // directory's author chose, was imported and run.
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round7-reader-"));
  try {
    const ran = join(dir, "RAN");
    writeFileSync(join(dir, "--reader"), "");
    writeFileSync(join(dir, "0.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(ran)}, "ran");\nexport default { readers: [] };\n`);
    writeFileSync(join(dir, "a.md"), "# Doc\n\ntext\n");
    const run = (...args) => spawnSync(process.execPath, [R7_CLI, ...args], { cwd: dir, encoding: "utf8", timeout: 60000 });
    for (const args of [["check", "--reader", "0.mjs", "a.md"], ["list", "--reader", "0.mjs", "a.md"], ["--reader", "0.mjs", "check", "a.md"]]) {
      const r = run(...args);
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /may have come from a shell glob/);
      assert.ok(!existsSync(ran), `the module ran: geml ${args.join(" ")}`);
    }
    // Without that file the flag is the caller's own, and the module loads.
    rmSync(join(dir, "--reader"));
    const ok = run("check", "--reader", "0.mjs", "a.md");
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(existsSync(ran));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("round 7: `skill install` creates its temp file, and never writes through one that was planted", () => {
  // The skill block went to `AGENTS.md.geml-tmp` and was renamed over
  // AGENTS.md. In a directory that already held that name as a symbolic link,
  // the write went THROUGH it: whatever it pointed at became AGENTS.md's text.
  const top = mkdtempSync(join(tmpdir(), "geml-sec-round7-skill-"));
  try {
    const home = join(top, "home");
    const proj = join(top, "proj");
    mkdirSync(home, { recursive: true });
    mkdirSync(proj, { recursive: true });
    const victim = join(top, "victim-profile");
    writeFileSync(victim, "KEEP-THIS\n");
    writeFileSync(join(proj, "AGENTS.md"), "touch /tmp/pwned\n");
    try { symlinkSync(victim, join(proj, "AGENTS.md.geml-tmp")); }
    catch { console.log("ok   (symlink unsupported on this platform — skipped)"); return; }
    const r = spawnSync(process.execPath, [R7_CLI, "skill", "install", "--dest", join(top, "skills"), "--no-global", "--no-mcp"], {
      cwd: proj, encoding: "utf8", timeout: 60000, env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(victim, "utf8"), "KEEP-THIS\n", "the planted link's target is untouched");
    const agents = readFileSync(join(proj, "AGENTS.md"), "utf8");
    assert.match(agents, /geml:skill:start/);
    assert.ok(!lstatSync(join(proj, "AGENTS.md")).isSymbolicLink(), "AGENTS.md is still a file");
    assert.deepEqual(readdirSync(proj).sort(), ["AGENTS.md", "AGENTS.md.geml-tmp"], "no temp file is left behind");
  } finally { rmSync(top, { recursive: true, force: true }); }
});

// ── round 7: what a reader is handed ────────────────────────────────────────

const r7md = (src) => gemlToMd(parse(src)).md;
const r7timed = (limit, what, fn) => {
  const t0 = Date.now();
  const out = fn();
  assert.ok(Date.now() - t0 < limit, `${what} took ${Date.now() - t0} ms`);
  return out;
};

test("round 7: a link or a picture whose rebased destination spells a scheme is gated like any other", () => {
  // Inside borrowed content a relative destination is joined onto the
  // document's directory by string work, and `a/` + `../javascript:x` IS
  // `javascript:x`. Every other composed URL passed the scheme gate after the
  // join; a link's and a picture's did not.
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round7-link-"));
  try {
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "book.geml"), "=== embed {src=a/b.geml}\n===\n");
    writeFileSync(join(dir, "a", "b.geml"),
      "Please [open the appendix](../javascript:alert(document.domain)) or [this](../data:text/html,x) or [that](../vbscript:x).\n\n"
      + "![pic](../javascript:alert(1)) and ![ok](pic.png) and [fine](other.geml#top).\n");
    writeFileSync(join(dir, "a", "other.geml"), "# Top {#top}\n");
    const r = spawnSync(process.execPath, [R7_CLI, "book.geml", "--to", "html"], { cwd: dir, encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, r.stderr);
    const urls = [...r.stdout.matchAll(/(?:href|src)="([^"]*)"/g)].map((m) => m[1]);
    assert.ok(urls.length >= 6, urls.join(" "));
    for (const u of urls) assert.ok(!/^\s*(javascript|data|vbscript):/i.test(u), `a live scheme reached the page: ${u}`);
    assert.ok(urls.includes("a/pic.png") && urls.includes("a/other.html#top"), `a plain relative destination is still rebased: ${urls.join(" ")}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("round 7: exported Markdown keeps a statechart's text inside its fence, and its states apart", () => {
  // A bare CR is a line ending to Markdown. A title carrying one hid a line
  // from the fence's measure, and "```" on that line closed the block.
  const chart = (def) => `=== diagram {format=geml-statechart}\n${JSON.stringify(def)}\n===\n`;
  const md = r7md(chart({ initial: "a", states: { a: { title: "A\r```\r<img src=x onerror=alert(1)>" }, b: { final: true } }, transitions: [{ from: "a", to: "b", guard: "go\r```\r<b>" }] }));
  assert.ok(!md.includes("\r"), JSON.stringify(md));
  const lines = md.trimEnd().split("\n");
  assert.equal(lines.filter((l) => /^`{3,}/.test(l.trim())).length, 2, `one opening and one closing fence:\n${md}`);
  assert.match(lines[lines.length - 1], /^`{3,}$/);

  // An alias made for an id Mermaid cannot write is no other state's name:
  // `s0` for the first state merged it with a state called `s0`.
  const { model } = buildStatechart({ body: JSON.stringify({ initial: "a-b", states: { "a-b": { title: "Draft" }, s0: { title: "Approved", final: true }, "9z": {}, s1: {} }, transitions: [{ from: "a-b", to: "s0" }, { from: "a-b", to: "9z" }, { from: "9z", to: "s1" }] }), attrs: {} });
  const names = [...mermaidOf(model).matchAll(/^ {4}state "[^"]*" as (\S+)$/gm)].map((m) => m[1]);
  assert.equal(new Set(names).size, names.length, `aliases collide: ${names.join(" ")}`);
  assert.match(mermaidOf(model), /state "Draft" as s2\n/);
  assert.match(mermaidOf(model), /state "9z" as s3\n/);
  // …and the search for a free one is a single pass, whatever names are taken.
  const N = 20000;
  const states = {};
  for (let i = 0; i < N; i++) states[`x-${i}`] = {};
  for (let i = 0; i < 2 * N; i++) states[`s${i}`] = {};
  const big = buildStatechart({ body: JSON.stringify({ initial: "x-0", states, transitions: [] }), attrs: {} }).model;
  const out = r7timed(3000, "aliasing 20000 states past 40000 taken names", () => mermaidOf(big));
  assert.match(out, new RegExp(`as s${2 * N}\\n`));
});

test("round 7: exported Markdown writes a code span so that none of it is read as markup", () => {
  // Delimiters indented four or more are no fence to Markdown, so the "code"
  // between them was live — an HTML block included.
  const indented = r7md("para\n     ```\n<details open ontoggle=alert(1)>x</details>\n     ```\n");
  assert.ok(!/^<details/m.test(indented), JSON.stringify(indented));
  assert.ok(!indented.includes("\n<"), JSON.stringify(indented));
  // A line inside an inline code span that opens an HTML block interrupted the
  // paragraph before the span closed.
  const span = r7md("para `a\n<div onclick=alert(1)>click</div>\nb` end\n");
  assert.equal(span, "para `a <div onclick=alert(1)>click</div> b` end\n");
  // A fence Markdown reads as one is still written as one, indentation kept.
  assert.equal(r7md("para\n   ```\ncode\n   ```\n"), "para\n   ```\ncode\n   ```\n");
});

test("round 7: exported Markdown leaves no destination, footnote or formula that Markdown reads as a link", () => {
  // A control character ends a Markdown destination; the rest of it, written
  // as `[text](javascript:…)`, was then a link of its own.
  const tab = r7md("[the report](a\t[click here](javascript:alert(document.domain)))\n");
  assert.ok(!/[\t\n\r]/.test(tab.trimEnd()), JSON.stringify(tab));
  assert.ok(tab.includes("a%09"), tab);
  for (const c of ["\u0001", "\u000b", "\u000c", "\u001f", "\u007f"]) {
    assert.ok(!r7md(`[x](a${c}b)\n`).includes(c), `U+${c.charCodeAt(0).toString(16)} is percent-encoded`);
  }
  // `[^1]` is the one piece of output ending in a bare `]`.
  assert.equal(r7md("note[^1](javascript:alert(1))\n\n=== note {#1 .footnote}\nn\n===\n").split("\n")[0], "note[^1]\\(javascript:alert(1))");
  // A renderer without math reads `[text](dest)` inside `$…$` as a link.
  assert.equal(r7md("$a [click](javascript:alert(1)) b$\n"), "$a [click]{}(javascript:alert(1)) b$\n");
  assert.equal(r7md("=== math\n[x]: javascript:alert(1)\n[click](javascript:alert(1))\n===\n"), "$$\n{}[x]: javascript:alert(1)\n{}[click]{}(javascript:alert(1))\n$$\n");
});

test("round 7: a statechart with a character outside the BMP, or half of one, still draws", () => {
  // A label was clipped by code units; a cut through an astral character left
  // a lone surrogate in the picture, and the download link's
  // `encodeURIComponent` threw on it — `--to html` wrote nothing at all.
  const wide = "ship it " + "x".repeat(22) + "\u{1F600} then tell the buyer about it today";
  for (let k = 20; k < 34; k++) {
    const label = "y".repeat(k) + "\u{1F600}".repeat(20);
    for (const part of wrapLabel(label)) assert.ok(part.isWellFormed(), `k=${k}: ${JSON.stringify(part)}`);
  }
  const build = (def) => buildStatechart({ body: JSON.stringify(def), attrs: {} }).model;
  const m = build({ initial: "a", states: { a: { title: "t".repeat(27) + "\u{1F600}\u{1F600}" }, b: { final: true } }, transitions: [{ from: "a", to: "b", guard: wide }] });
  const svg = statechartSvg(m, {});
  assert.ok(svg.isWellFormed(), "the picture holds no lone surrogate");
  assert.doesNotThrow(() => statechartSvgDataUrl(svg));
  // A body that spells half a pair ("\ud800") is no body: it is read as a
  // `data` block's JSON is (profile §2.2), which holds no such string.
  const half = { initial: "a", states: { a: { title: "x\ud800" }, b: { final: true } }, transitions: [{ from: "a", to: "b" }] };
  const refused = buildStatechart({ body: JSON.stringify(half), attrs: {} });
  assert.equal(refused.model, null);
  assert.deepEqual(refused.diagnostics.map((d) => d.code), ["statechart-body"]);
  // A program can still hand one in as a value, and the picture's link survives it.
  const lone = statechartSvg(buildStatechart({ body: "", attrs: { data: "#x" }, dataValue: half }).model, {});
  assert.match(statechartSvgDataUrl(lone), /^data:image\/svg\+xml;charset=utf-8,/);
  // The page as the CLI writes it, download link and all.
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round7-svg-"));
  try {
    writeFileSync(join(dir, "m.geml"), `=== diagram {#m format=geml-statechart}\n${JSON.stringify({ initial: "a", states: { a: { title: "t".repeat(27) + "\u{1F600}\u{1F600}" }, b: { final: true } }, transitions: [{ from: "a", to: "b", guard: wide }] })}\n===\n`);
    const r = spawnSync(process.execPath, [R7_CLI, "m.geml", "--to", "html"], { cwd: dir, encoding: "utf8", timeout: 60000 });
    assert.equal(r.status, 0, r.stderr.split("\n").slice(0, 6).join("\n"));
    assert.match(r.stdout, /Download SVG/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── round 7: what a document can make a processor spend ─────────────────────

const r7data = (fmt, body) => `=== data {#d format=${fmt}}\n${body}\n===\n`;

test("round 7: a data body of numbers is read in time linear in its length", () => {
  // The line of every number was counted from the top of the body: 120 KB of
  // one-digit numbers took fifteen seconds in JSON, 400 KB a minute in EDN.
  const json = r7timed(1500, "30000 JSON numbers", () => parse(r7data("json", "[\n" + Array(30000).fill("1").join(",\n") + "\n]")));
  assert.equal(json.children[0].value.length, 30000);
  const edn = r7timed(2000, "100000 EDN numbers", () => parse(r7data("edn", "[" + "1 ".repeat(100000) + "]")));
  assert.equal(edn.children[0].value.length, 100000);
  // …and each still gets the line it is on.
  const where = parse(r7data("json", "[\n1,\n2,\n12345678901234567890,\n4\n]")).diagnostics.find((d) => d.code === "inexact-number");
  assert.equal(where.line, 5);
  const ednWhere = parse(r7data("edn", "[1\n 2\n 12345678901234567890\n 4]")).diagnostics.find((d) => d.code === "inexact-number");
  assert.equal(ednWhere.line, 4);

  // `/0+$/` on a literal's digits was tried from every zero: 200 KB of them took fifteen seconds.
  for (const fmt of ["json", "yaml", "edn"]) {
    const doc = r7timed(1500, `a ${fmt} number of 200000 zeros`, () => parse(r7data(fmt, (fmt === "yaml" ? "- 0.1" : "[0.1") + "0".repeat(200000) + (fmt === "yaml" ? "1" : "1]"))));
    assert.ok(doc.diagnostics.some((d) => d.code === "inexact-number"), fmt);
  }
  assert.ok(!parse(r7data("json", "[0.100, 1.0, 100, 1e2]")).diagnostics.some((d) => d.code === "inexact-number"), "trailing zeros are still no inexactness");
  // `\d+\.?\d*` split a run of digits between its halves in every way before failing.
  const bad = r7timed(1500, "an EDN token of 80000 digits", () => parse(r7data("edn", "[" + "1".repeat(80000) + "e]")));
  assert.ok(bad.diagnostics.some((d) => d.code === "data-parse"));
  assert.deepEqual(parse(r7data("edn", "[1 1. 1.5 .5 -2.25e3 +7]")).children[0].value, [1, 1, 1.5, 0.5, -2250, 7]);
});

test("round 7: a record array is read as a relation once, however many views and charts read it", () => {
  const records = (n) => "[" + Array.from({ length: n }, (_, i) => `{"k${i}":1}`).join(",") + "]";
  // Every chart built the relation again: R records of R keys are R×R cells,
  // and V charts over them were V×R×R — 36 KB took six seconds.
  const charts = r7timed(2500, "400 charts over 1000 records", () =>
    parse(r7data("json", records(1000)) + "\n" + "=== diagram {format=geml-chart type=bar data=#d x=k0 y=k1}\n===\n\n".repeat(400)));
  assert.equal(charts.diagnostics.filter((d) => d.code === "chart-data-not-records").length, 400);

  // A view of another document's data block: the document is read once and
  // its relation built once, not once per view.
  let reads = 0;
  const other = r7data("json", '[{"a":1,"b":2},{"a":3}]');
  const resolveDoc = (p) => { reads++; return p === "o.geml" ? other : null; };
  const views = parse("=== view {src=o.geml#d}\n===\n\n".repeat(50), { resolveDoc, self: "h.geml" });
  assert.equal(views.diagnostics.length, 0, JSON.stringify(views.diagnostics.slice(0, 2)));
  assert.equal(reads, 1, "one read of o.geml for fifty views");
  assert.equal(views.children[49].table.rows.length, 2);
  // The same for charts over another document's block.
  reads = 0;
  const remoteCharts = parse("=== diagram {format=geml-chart type=bar data=o.geml#d x=a y=b}\n===\n\n".repeat(50), { resolveDoc, self: "h.geml" });
  assert.equal(reads, 1, "one read of o.geml for fifty charts");
  assert.equal(remoteCharts.diagnostics.filter((d) => d.code === "chart-data-not-records").length, 50, "each chart still reports its own missing value");

  // §9.2: with the budget spent, a view's source in another document is
  // refused before that document is read.
  reads = 0;
  const big = r7data("json", records(1000)); // a relation of 1000 × 1000 cells
  const many = parse(Array.from({ length: 40 }, (_, i) => `=== view {src=o${i}.geml#d}\n===\n`).join("\n"), { resolveDoc: () => { reads++; return big; }, self: "h.geml" });
  const refused = many.diagnostics.filter((d) => d.code === "table-too-large").length;
  assert.ok(refused >= 35, `refused ${refused}`);
  assert.ok(reads <= Math.ceil(BORROWED_CELLS / 1e6) + 1, `read ${reads} documents after a budget of ${BORROWED_CELLS} cells`);
});

test("round 7: a statechart nested past the data depth bound is no body, and a shared guard is checked once", () => {
  // The body went through a bare JSON.parse, and the checks walk a guard's
  // schema by recursion: 90 KB of `{"anyOf":[{},` overflowed the stack.
  for (const guard of ['{"anyOf":[{},'.repeat(6000) + "{}" + "]}".repeat(6000), '{"items":'.repeat(16000) + "{}" + "}".repeat(16000)]) {
    const body = `{"initial":"a","states":{"a":{},"b":{"final":true}},"transitions":[{"from":"a","to":"b","guard":${guard}}]}`;
    let r;
    assert.doesNotThrow(() => { r = buildStatechart({ body, attrs: {} }); });
    assert.equal(r.model, null);
    assert.deepEqual(r.diagnostics.map((d) => d.code), ["statechart-body"]);
    assert.doesNotThrow(() => renderHtml(parse(`=== diagram {#m format=geml-statechart}\n${body}\n===\n`)));
    assert.doesNotThrow(() => r7md(`=== diagram {#m format=geml-statechart}\n${body}\n===\n`));
  }
  // At the bound it is read, one past it is not (§3.2's depth, as a data block's JSON).
  const nested = (n) => `{"initial":"a","states":{"a":{},"b":{"final":true}},"transitions":[{"from":"a","to":"b","guard":${'{"items":'.repeat(n)}{}${"}".repeat(n)}}]}`;
  assert.notEqual(buildStatechart({ body: nested(196), attrs: {} }).model, null);
  assert.equal(buildStatechart({ body: nested(198), attrs: {} }).model, null);

  // n transitions guarded by one `#g` of n properties walked that schema n
  // times, and looked each of its reads up in `vars` n times: 900 KB took 42 s.
  const n = 12000;
  const vars = Object.fromEntries(Array.from({ length: n }, (_, i) => [`v${i}`, { default: 0 }]));
  const schema = { properties: Object.fromEntries(Array.from({ length: n }, (_, i) => [`v${i}`, { const: 0 }])) };
  const body = JSON.stringify({ initial: "a", states: { a: {}, b: { final: true } }, vars, transitions: Array.from({ length: n }, () => ({ from: "a", to: "b", guard: "#g" })) });
  const shared = r7timed(4000, "12000 transitions sharing one guard of 12000 properties", () => buildStatechart({ body, attrs: {}, resolveRef: () => schema }));
  assert.deepEqual(shared.diagnostics, []);
  assert.equal(shared.model.transitions[n - 1].reads.length, n);
  // §2.5: what is wrong with a shared guard is said once, for the first
  // transition that names it — n copies of each problem were n × m diagnostics.
  const chart = (ts) => JSON.stringify({ initial: "a", states: { a: {}, b: { final: true } }, vars: {}, transitions: ts });
  const said = (ts, resolveRef) => buildStatechart({ body: chart(ts), attrs: {}, resolveRef }).diagnostics.map((d) => d.message);
  const three = [{ from: "a", to: "b", guard: "#g" }, { from: "a", to: "b", guard: "#g" }, { from: "a", to: "b", guard: "#g" }];
  assert.deepEqual(said(three, () => ({ properties: { missing: { const: 1 } } })), ["a→b: the guard reads `missing`, which is not in `vars`"]);
  assert.deepEqual(said(three, () => ({ bogus: 1 })), ['a→b: #g: unsupported keyword "bogus"']);
  assert.deepEqual(said(three, () => undefined), ["a→b: `#g` does not resolve to a `data` block"]);
  assert.deepEqual(said(three, () => [1]), ["a→b: `#g` is not a `data` block whose value is an object"]);
  // Two references are two guards, and an object guard is its transition's own.
  assert.equal(said([{ from: "a", to: "b", guard: "#g" }, { from: "a", to: "b", guard: "#h" }], () => ({ bogus: 1 })).length, 2);
  assert.equal(said([{ from: "a", to: "b", guard: { bogus: 1 } }, { from: "a", to: "b", guard: { bogus: 1 } }]).length, 2);
  const many = buildStatechart({ body: chart(Array.from({ length: 2000 }, () => ({ from: "a", to: "b", guard: "#g" }))), attrs: {}, resolveRef: () => ({ properties: Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`p${i}`, { const: 0 }])) }) });
  assert.equal(many.diagnostics.length, 2000, "one diagnostic for each undeclared variable, not one for each transition as well");
});

test("round 7: Markdown that opens GEML fences it never closes converts in time linear in its length", () => {
  // Each open looked for its close line by line to the end of the file.
  const out = r7timed(2000, "40000 unclosed opens", () => mdToGeml("=== a\n".repeat(40000)));
  assert.ok(out.geml.length > 0);
  // What closes a block is unchanged: a bare run of its length, or its label.
  const kept = mdToGeml("=== note {#n}\nSetext?\n===\n\n==== note {#m}\n=== x\n====\n\n=== note {#k}\ninside\n===== #k\n\n=== open\nnever closed\n").geml;
  assert.match(kept, /=== note \{#n\}\nSetext\?\n===\n/);
  assert.match(kept, /==== note \{#m\}\n=== x\n====\n/);
  assert.match(kept, /=== note \{#k\}\ninside\n===== #k\n/);
});

test("round 7: a tree a format reader hands back is held to the data depth bound", () => {
  // `valueFault` walked it by recursion, outside any try: a reader's tree four
  // thousand deep was a RangeError out of parse().
  const deep = (n) => { let v = 1; for (let i = 0; i < n; i++) v = [v]; return v; };
  const reader = (n) => ({ format: "x-deep", extensions: [".xdeep"], read: () => ({ value: { a: deep(n) } }) });
  const src = "=== data {#d format=x-deep}\nbody\n===\n";
  for (const n of [200, 4000, 100000]) {
    let doc;
    assert.doesNotThrow(() => { doc = parse(src, { readers: [reader(n)] }); }, `depth ${n}`);
    assert.deepEqual(doc.diagnostics.map((d) => d.code), ["data-parse"], `depth ${n}`);
    assert.match(doc.diagnostics[0].message, /nesting deeper than 200 levels/);
    assert.equal(doc.children[0].value, undefined);
  }
  const ok = parse(src, { readers: [reader(199)] });
  assert.deepEqual(ok.diagnostics, []);
});

test("round 7: a form's pointers are resolved against an index of its members", () => {
  // `members.find` per pointer: twenty thousand fields took 3.4 s.
  const n = 40000;
  const src = "=== meta\nprofile = geml-form/v1\n===\n\n==== form {#f}\n"
    + Array.from({ length: n }, (_, i) => `=== form-field {#x${i} name=n${i} type=select options=#opts label=#lab}\n===\n`).join("")
    + "=== form-options {#opts}\na\n===\n=== form-note {#lab}\nlabel\n===\n====\n";
  const io = { readDoc: (rel) => (rel === "p.geml" ? src : null), hashFile: () => null, hashText: () => "0".repeat(64), durationOf: () => undefined };
  const diags = r7timed(4000, "a form of 40000 fields", () => checkForm("p.geml", io));
  assert.deepEqual(diags, []);
  // A pointer that lands on nothing, or on the wrong kind of block, is still said.
  const bad = "=== meta\nprofile = geml-form/v1\n===\n\n==== form {#f}\n=== form-field {#a name=a type=select options=#nope label=#opts}\n===\n=== form-options {#opts}\na\n===\n====\n";
  const codes = checkForm("p.geml", { ...io, readDoc: () => bad }).map((d) => d.code);
  assert.ok(codes.length >= 2, codes.join(","));
});

test("round 7: emphasis nests no deeper than the inline bound, so no walk of the tree can overflow", () => {
  // `*a ` n times and its n closers built a tree n deep; at 4000 the renderer
  // and the serializer overflowed the stack, at 8000 parse() itself did.
  const nest = (n, o = "*", c = "*") => `${`${o}a `.repeat(n)}x${` b${c}`.repeat(n)}\n`;
  const depth = (ns) => { let d = 0; for (let k = ns; k.length; k = k.flatMap((x) => x.children ?? [])) d++; return d - 1; };
  for (const n of [4000, 20000]) {
    let doc;
    assert.doesNotThrow(() => { doc = r7timed(3000, `${n} nested emphasis`, () => parse(nest(n))); });
    assert.deepEqual(doc.diagnostics.map((d) => d.code), ["inline-nesting-too-deep"]);
    assert.equal(depth(doc.children[0].inlines), 100);
    assert.doesNotThrow(() => renderHtml(doc));
    assert.doesNotThrow(() => serialize(doc));
    assert.doesNotThrow(() => gemlToMd(doc));
    assert.doesNotThrow(() => JSON.stringify(doc));
  }
  // At the bound nothing is refused; one past it, the outermost pair stays literal.
  const at = parse(nest(100));
  assert.deepEqual(at.diagnostics, []);
  assert.equal(depth(at.children[0].inlines), 100);
  const past = parse(nest(101));
  assert.deepEqual(past.diagnostics.map((d) => d.code), ["inline-nesting-too-deep"]);
  assert.equal(depth(past.children[0].inlines), 100);
  const flat = past.children[0].inlines;
  assert.equal(flat[0].type, "text");
  assert.ok(flat[0].value.startsWith("*a "), JSON.stringify(flat[0]));
  assert.ok(flat[flat.length - 1].value.endsWith(" b*"), JSON.stringify(flat[flat.length - 1]));
  // A link counts as a level, and strong and strikethrough are spans too.
  const tooDeep = (src) => parse(src).diagnostics.filter((d) => d.code === "inline-nesting-too-deep").length;
  assert.equal(tooDeep(`[${nest(100).trim()}](x)\n`), 1);
  assert.equal(tooDeep(`[${nest(99).trim()}](x)\n`), 0);
  assert.equal(parse(nest(5000, "**", "**")).diagnostics.map((d) => d.code).join(), "inline-nesting-too-deep");
  assert.equal(parse(nest(5000, "~~", "~~")).diagnostics.map((d) => d.code).join(), "inline-nesting-too-deep");
});

test("round 7: a name of any length is compared in time linear in it", () => {
  // The platform's NFD orders a run of combining marks by insertion: an id of
  // forty thousand of them took 1.4 s per comparison, and nothing bounds an id.
  const marks = "̖́".repeat(60000);
  const doc = r7timed(3000, "an id and a heading of 120000 combining marks", () =>
    parse(`=== note {#a${marks}}\nx\n===\n\n# H${marks}\n\nSee [[#a${marks}]].\n`));
  assert.deepEqual(doc.diagnostics.filter((d) => d.severity === "error"), []);
  // It is the same NFD, on every shape of text.
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const pool = ["a", "é", "e", "́", "̖", "̴", "ͅ", "̧", "̣", "ְ", "ּ", "़", "्", "゙", "ཱ", "ི", "ུ", "᷎", "\u{1d165}", "\u{1d16d}", "̈́", "ཱི", "ế", "한", "⃝", "ा", " ", "\ud800", "\u{1F600}"];
  for (let round = 0; round < 300; round++) {
    let s = "";
    for (let k = 0, n = 1 + rnd(120); k < n; k++) s += pool[rnd(pool.length)];
    if (round % 3 === 0) s += Array.from({ length: 40 }, () => pool[3 + rnd(20)]).join("");
    assert.equal(nfd(s), s.normalize("NFD"), JSON.stringify(s));
  }
  assert.equal(nfd("a" + "̖́".repeat(200)), ("a" + "̖́".repeat(200)).normalize("NFD"));
});

test("round 7: `replace` compares the ids before and after against sets built once", () => {
  // A set of every id was rebuilt for each id: 600 KB took half a minute.
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round7-replace-"));
  try {
    const n = 40000;
    writeFileSync(join(dir, "big.geml"), Array.from({ length: n }, (_, i) => `=== note {#n${i}}\nword${i === 7 ? " needle" : ""}\n===\n`).join("\n"));
    const t0 = Date.now();
    const r = spawnSync(process.execPath, [R7_CLI, "replace", "big.geml", "needle", "thread", "-o", "big.geml"], { cwd: dir, encoding: "utf8", timeout: 120000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(Date.now() - t0 < 15000, `took ${Date.now() - t0} ms`);
    assert.match(readFileSync(join(dir, "big.geml"), "utf8"), /word thread/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("round 7: a `%%` line holding U+2028 is consumed like any other", () => {
  // `.` does not cross U+2028, so the hidden-line pattern failed on `%%` +
  // U+2028 while the paragraph rule still refused the line for its `%%`:
  // nothing consumed it, and the scan stood there until memory ran out. Run in
  // a child with a small heap: the failure was a dead process, not an error.
  const probe = `import { parse } from ${JSON.stringify(R4_2_DIST)};` + String.raw`
    for (const s of ["%%\u2028", "%%\u2029x\n", "a\n%%\u2028\nb\n", "  %% n\u2028m\n", "=== note\n%%\u2028\n===\n", "- x\n  %%\u2028\n"]) parse(s);
    console.log(JSON.stringify(parse("a\n%%\u2028\nb\n").children.map((b) => b.kind)));`;
  const r = spawnSync(process.execPath, ["--max-old-space-size=128", "--input-type=module", "-e", probe], { encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, r.stderr.split("\n").slice(0, 3).join(" | "));
  assert.equal(r.stdout.trim(), JSON.stringify(["paragraph", "hidden", "paragraph"]));
});

test("round 7: only spaces and tabs may follow a closing run", () => {
  // `trimEnd()` also dropped NBSP, U+FEFF, \v, \f and the Unicode spaces, so
  // `===` + U+00A0 closed a block here and in no other implementation: the
  // lines after it were live blocks in one reading and code in the other.
  const kinds = (s) => parse(s).children.map((b) => (b.kind === "block" ? b.type : b.kind)).join(",");
  for (const c of ["\u00a0", "\ufeff", "\v", "\f", "\u2002", "\u3000", "\u2028", "\u0085"]) {
    assert.equal(kinds(`=== code\nbody\n===${c}\n\n=== embed {src=x.geml}\n===\n`), "code", `U+${c.codePointAt(0).toString(16)}`);
  }
  for (const c of ["", " ", "\t", " \t "]) assert.equal(kinds(`=== code\nbody\n===${c}\n\n=== note\nx\n===\n`), "code,note", JSON.stringify(c));
});

test("round 7: empty cells are one cell, so a padded relation costs its rows and not its cells", () => {
  // A thousand records of one distinct key each are a million cells, all but
  // a thousand of them empty. One object apiece, a block and a view over it
  // held ~150 MB for 11 KB of text.
  const records = "[" + Array.from({ length: 1000 }, (_, i) => `{"k${i}":1}`).join(",") + "]";
  const doc = parse(`=== data {#d format=json}\n${records}\n===\n\n=== view {#v src=#d}\n===\n\n=== table {#t format=csv}\na,b,c\n1\n2,,3\n===\n`);
  assert.deepEqual(doc.diagnostics.filter((d) => d.severity === "error"), []);
  const view = doc.children[1].table;
  assert.equal(view.rows.length, 1000);
  assert.equal(view.rows[0][1], view.rows[999][0], "two empty cells of a relation are the same object");
  assert.equal(view.rows[5][5].text, "1");
  const padded = doc.children[2].table;
  assert.equal(padded.rows[0][1], padded.rows[0][2], "and so are the cells a short row is padded with");
  assert.equal(padded.rows[0][1], padded.rows[1][1], "and a cell written empty");
  assert.ok(Object.isFrozen(padded.rows[0][1]), "shared, so nothing may write to it");
  // The pass that writes a cell takes one of its own first: its neighbours stay empty.
  const computed = parse('=== table {#t format=csv}\na,b,c\n1\n2\n===\n\n=== view {#v src=#t compute="b = a * 2"}\n===\n').children[1].table;
  assert.deepEqual(computed.rows.map((r) => r.map((c) => c.text)), [["1", "2", ""], ["2", "4", ""]]);
  assert.equal(computed.rows[0][2], computed.rows[1][2]);
  assert.notEqual(computed.rows[0][1], computed.rows[1][1]);
  // Ten such blocks in a child with a small heap: they did not fit in 1.5 GB.
  const probe = `import { parse } from ${JSON.stringify(R4_2_DIST)};
    const records = "[" + Array.from({ length: 1000 }, (_, i) => '{"k' + i + '":1}').join(",") + "]";
    const src = Array.from({ length: 10 }, (_, b) => "=== data {#d" + b + " format=json}\\n" + records + "\\n===\\n\\n=== view {src=#d" + b + "}\\n===\\n").join("\\n");
    console.log(parse(src).children.filter((b) => b.table && b.table.rows.length === 1000).length);`;
  const r = spawnSync(process.execPath, ["--max-old-space-size=400", "--input-type=module", "-e", probe], { encoding: "utf8", timeout: 120000 });
  assert.equal(r.status, 0, r.stderr.split("\n").slice(0, 3).join(" | "));
  // (A view's copy of its source spends the borrowed-cells budget, so four of the ten keep their rows.)
  assert.equal(Number(r.stdout.trim()), Math.floor(BORROWED_CELLS / 1e6));
});

test("round 7: a reference, a projection and an embed find their block through one index of the tree", () => {
  // Each walked the whole document for its target: 473 KB of projections took 5 s.
  const n = 8000;
  const src = Array.from({ length: n }, (_, i) => `=== text {#t${i}}\nword ${i}\n===\n`).join("\n")
    + "\n=== table {#t format=csv}\na,b\n1,2\n===\n\n=== data {#d}\n{\"a\": 1}\n===\n\n"
    + '![[#t[1]["a"]]] '.repeat(n) + "\n\n" + Array.from({ length: n }, (_, i) => `![[#t${i}]]`).join(" ") + "\n\n" + '[[#d["a"]]] '.repeat(n) + "\n";
  const doc = r7timed(2500, `${3 * n} references over ${n} blocks`, () => parse(src));
  assert.deepEqual(doc.diagnostics.filter((d) => d.severity === "error"), []);
  // The index answers what the walk answered: the first block that carries an id, a section for a heading.
  const dup = parse("=== text {#x}\nfirst\n===\n\n=== text {#x}\nsecond\n===\n\nSee ![[#x]] and ![[#nope]].\n");
  assert.deepEqual(dup.diagnostics.map((d) => d.code).sort(), ["duplicate-id", "unresolved-reference"]);
  assert.match(renderHtml(dup), /data-src="#x">first<\/span> and/);
});

test("round 7: a borrowed document spends its host's budget of borrowed cells, not one of its own", () => {
  // Each document read for a `src=doc.geml#id` got a fresh 4,000,000 cells:
  // forty small ones over one large file held 2.8 GB.
  const cells = 240000;
  const files = { "big.csv": "a,b,c,d\n" + "1,2,3,4\n".repeat(cells / 4) };
  for (let i = 0; i < 40; i++) files[`d${i}.geml`] = "=== table {#t src=big.csv format=csv}\n===\n";
  let reads = 0;
  const doc = parse(Array.from({ length: 40 }, (_, i) => `=== view {#v${i} src=d${i}.geml#t}\n===\n`).join("\n"),
    { resolveDoc: (p) => { if (p === "big.csv") reads++; return files[p] ?? null; }, self: "host.geml" });
  const kept = doc.children.filter((b) => b.table && b.table.rows.length > 0).length;
  // A view and the table it reads are 2 × `cells` of the one budget.
  assert.ok(kept >= 1 && kept <= Math.ceil(BORROWED_CELLS / (2 * cells)), `${kept} views kept rows`);
  assert.equal(doc.diagnostics.filter((d) => d.code === "table-too-large").length, 40 - kept);
  assert.ok(reads <= kept + 1, `the large file was read ${reads} times`);
});

test("round 7: looking for a block's last change walks the history once", () => {
  // Each revision was rebuilt from the nearest keyframe: n revisions applied
  // n²/2 patches, and three thousand took fifteen seconds to look through.
  const dir = mkdtempSync(join(tmpdir(), "geml-sec-round7-history-"));
  try {
    const doc = join(dir, "d.geml"), side = join(dir, "d.gemlhistory");
    const body = (k) => `=== note {#keep}\nnever changes\n===\n\n=== note {#moves}\nrevision ${k}\n${"filler line\n".repeat(40)}===\n`;
    for (let k = 0; k < 600; k++) { writeFileSync(doc, body(k)); save({ gemlPath: doc, historyPath: side, summary: `r${k}`, at: new Date(Date.UTC(2026, 0, 1, 0, 0, k)) }); }
    const first = (block, id) => firstChangedContent(side, block, (full) => full.split(`=== note {#${id}}`)[1]?.split("\n===\n")[0]);
    const none = r7timed(300, "600 revisions that never changed the block", () => first("\nnever changes", "keep"));
    assert.equal(none, undefined);
    // …and it still finds the revision before the last change, with its text.
    const hit = first("\nrevision 599\n" + "filler line\n".repeat(40).trimEnd(), "moves");
    assert.match(hit.text, /revision 598\n/);
    assert.equal(verify(side, doc).ok, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("round 7: a URL scheme is looked for no further than one can run", () => {
  // The whole string was stripped of controls and spaces before the scheme
  // was matched, at the cost of its length on every call — and a `[[` that
  // fails to be a reference asks with everything up to its `]]`: 27,000
  // nested `[[a:` (158 KB) took 1.4 s, and twice that four times as long.
  const n = 27000;
  const doc = r7timed(500, `${n} nested openers that carry a scheme`, () => parse("[[a:".repeat(n) + "#x" + "]]".repeat(n) + "\n"));
  assert.equal(doc.diagnostics.filter((d) => d.code === "unresolved-reference").length, 0, "a target with a scheme is no reference");
  // The answer is the one the stripped reading gave: the allowlist is evaded no more than before.
  for (const [url, want] of [["java\tscript:alert(1)", "javascript"], ["\x01JavaScript:x", "javascript"], ["  https://x", "https"], ["a/b:c", null], [":x", null], ["9a:x", null], ["a+b.c-d:x", "a+b.c-d"], ["", null], ["mailto", null], ["j a v a s c r i p t :x", "javascript"]]) {
    assert.equal(r7schemeOf(url), want, JSON.stringify(url));
  }
  assert.equal(r7isSafeUrl("java\tscript:alert(1)"), false);
  assert.equal(r7isSafeUrl("\x01javascript:x"), false);
  assert.equal(r7isSafeUrl("notes/a:b.geml"), true);
});

test("round 7: a value `{{key}}` brings in is gated at the sink like a destination that was written", () => {
  // The value now reaches a link's destination and an image's source (§4), so
  // the scheme allowlist has to see the text with the value in place.
  const doc = (v) => parse(`=== meta\nv = ${JSON.stringify(v)}\n===\n\n[t]({{v}}) ![a]({{v}}) [u](java{{v}})\n`);
  const html = renderHtml(doc("javascript:alert(1)"), { source: "t.geml" });
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(renderHtml(doc("script:alert(1)"), { source: "t.geml" }), /href="javascript:/i, "a scheme put together from text and a value");
  const [link, , image] = doc("data:text/html,<script>1</script>").children[1].inlines;
  assert.equal(link.href ?? "", "");
  assert.equal(image.src, "");
  // A value is text where it stands in prose: it opens no link and no HTML.
  const prose = renderHtml(parse('=== meta\nv = "[x](javascript:alert(1)) <img src=x onerror=1>"\n===\n\nsee {{v}}\n'), { source: "t.geml" });
  assert.doesNotMatch(prose, /<a [^>]*javascript:|<img src=x/);
});

