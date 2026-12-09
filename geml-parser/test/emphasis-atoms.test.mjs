// GEP-0007: §5.3 phase 2 runs over the WHOLE inline sequence — emphasis pairs
// across phase-1 atoms, which are opaque units whose first/last source
// characters feed the flanking test. The conformance suite pins the projections
// (inline.json); this suite pins the model shapes, the flanking behavior at
// atom boundaries, and the integrations around the change: references inside
// emphasis are still build-checked, serialize/to-md round-trip the new trees,
// and HTML render emits real <em> where the motivating bug printed asterisks.
import { parse, serialize, gemlToMd, renderHtml } from "../dist/geml.js";
import { strict as assert } from "node:assert";

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok", name); }
const errors = (d) => d.diagnostics.filter((x) => x.severity === "error");
const inlines = (src) => parse(src).children[0].inlines;
const types = (ns) => ns.map((n) => n.type).join(" ");

test("em across a link is ONE emph node containing text, link, text", () => {
  const ns = inlines("*a [b](x.geml) c*");
  assert.equal(types(ns), "emph");
  const em = ns[0];
  assert.equal(types(em.children), "text link text");
  assert.equal(em.children[0].value, "a ");
  assert.equal(em.children[1].doc, "x.geml");
  assert.equal(em.children[2].value, " c");
});

test("every atom kind can sit inside emphasis", () => {
  for (const [src, inner] of [
    ["*a `c` b*", "code"],
    ["*a $m$ b*", "math"],
    ["*a ![i](p.png) b*", "image"],
    ["*a [[#t]] b*", "autoref"],
    ["*a ![[#t]] b*", "project"],
    ["*a [^t] b*", "footnote"],
  ]) {
    const em = inlines(src)[0];
    assert.equal(em.type, "emph", src);
    assert.equal(types(em.children), `text ${inner} text`, src);
  }
});

test("flanking at atom boundaries reads the atom's edge characters", () => {
  // `[` opens the link atom, `)` closes it — both punctuation, so:
  assert.equal(types(inlines("*[b](x.geml)*")), "emph"); // start-of-text opener
  const intraword = inlines("a*[b](x.geml)*a"); // letter|punct: no flank
  assert.equal(types(intraword), "text link text");
  assert.equal(intraword[0].value, "a*");
  assert.equal(intraword[2].value, "*a");
  const tail = inlines("*[b](x.geml)*word"); // punct|letter: closer cannot close
  assert.equal(types(tail), "text link text");
  assert.equal(tail[2].value, "*word");
  assert.equal(types(inlines("word *[b](x.geml)* word")), "text emph text");
});

test("emphasis spans a hard break; the break's newline is whitespace to flanking", () => {
  const ns = inlines("*a\\\nb*");
  assert.equal(types(ns), "emph");
  assert.equal(types(ns[0].children), "text break text");
  // the run after a hard break is preceded by the consumed `\n` — whitespace —
  // so it cannot close. (A lone `*` line is not a list item: no marker space.)
  const lit = inlines("*a\\\n*");
  assert.equal(types(lit), "text break text");
  assert.equal(lit[0].value, "*a");
  assert.equal(lit[2].value, "*");
});

test("escaped delimiters are content on both sides of a pairing", () => {
  const a = inlines("*foo\\*bar*");
  assert.equal(types(a), "emph");
  // the escape atom folds into ONE canonical text child, not three fragments
  assert.deepEqual(a[0].children, [{ type: "text", value: "foo*bar" }]);
  const b = inlines("\\**foo*");
  assert.equal(types(b), "text emph");
  assert.equal(b[0].value, "*");
  const c = inlines("*foo\\**");
  assert.deepEqual(c, [{ type: "emph", children: [{ type: "text", value: "foo*" }] }]);
});

test("a reference inside emphasis is still resolved; a broken one still fails", () => {
  const ok = parse("# T {#t}\n\n*see [x](#t) and [[#t]]*");
  assert.equal(errors(ok).length, 0);
  const bad = parse("*see [x](#nope)*");
  assert.ok(bad.diagnostics.some((d) => d.code === "unresolved-reference"),
    "moving the atom into emph children must not lose the build check");
});

test("emphasis inside a link label pairs inside the label only", () => {
  const em = inlines("*foo [bar *baz* qux](x.geml) end*")[0];
  assert.equal(em.type, "emph");
  const link = em.children[1];
  assert.equal(link.type, "link");
  assert.equal(types(link.children), "text emph text");
});

test("strong and em nest across atoms; rule of three intact", () => {
  const tri = inlines("***a `b` c***");
  assert.equal(types(tri), "emph");
  assert.equal(types(tri[0].children), "strong");
  const ns = inlines("**bold [b](x.geml) *and em***");
  assert.equal(types(ns), "strong");
  assert.equal(types(ns[0].children), "text link text emph");
  const deep = inlines("*a **b [c](x.geml) d** e*")[0];
  assert.equal(types(deep.children), "text strong text");
  assert.equal(types(deep.children[1].children), "text link text");
});

test("strikethrough crosses atoms; a lone tilde still does not delimit", () => {
  assert.equal(types(inlines("~~a `b` c~~")), "strike");
  assert.equal(types(inlines("~a `b` c~")), "text code text");
});

test("adjacent atoms with no text between them wrap as one span", () => {
  // `*`a`$b$*`, not `*`a``b`*`: under §5.3(1) the latter is ONE code span
  // (a run of exactly one backtick closes it, and `` `` `` is not one).
  const em = inlines("*`a`$b$*")[0];
  assert.equal(em.type, "emph");
  assert.equal(types(em.children), "code math");
  assert.equal(types(inlines("*`a``b`*")[0].children), "code", "a longer run inside a span is content");
  assert.equal(types(inlines("**![a](i.png)**")[0].children), "image");
});

test("delimiters INSIDE an atom never pair outward", () => {
  const em = inlines("*a `x*y` b*")[0];
  assert.equal(em.type, "emph");
  assert.equal(em.children[1].value, "x*y");
  // image alt text is raw label content — its stars are not delimiters
  const withAlt = inlines("*an ![*x*](i.png) here*")[0];
  assert.equal(types(withAlt.children), "text image text");
  assert.equal(withAlt.children[1].alt, "*x*");
});

test("serialize(parse) round-trips emphasis-wrapped atoms to the same model", () => {
  for (const src of [
    "*a [b](x.geml) c*", "**a `b` c**", "~~a $x$ b~~", "*[b](x.geml)*",
    "a*[b](x.geml)*a", "*foo\\*bar*", "*a\\\nb*", "***a `b` c***",
    "*foo [bar *baz* qux](x.geml) end*",
  ]) {
    const first = parse(src).children[0].inlines;
    const again = parse(serialize(parse(src))).children[0].inlines;
    assert.deepEqual(again, first, src);
  }
});

test("gemlToMd keeps emphasis wrapping atoms", () => {
  const { md } = gemlToMd(parse("*a [b](x.geml) c*"));
  assert.match(md, /\*a \[b\]\(x\.geml\) c\*/);
});

test("HTML render emits <em> around the <a> (the GEP-0007 motivating bug)", () => {
  const html = renderHtml(parse("*[English](x.geml) | 中文*"));
  assert.match(html, /<em><a [^>]*>English<\/a> \| 中文<\/em>/);
  // Read the content paragraph directly — the page's CSS/JS live in <style>/
  // <script>, never inside a <p>, so this needs no tag-stripping to avoid a
  // stray `*` in a CSS selector counting against us.
  const para = html.match(/<p>[\s\S]*?<\/p>/)?.[0] ?? "";
  assert.ok(para.length > 0 && !para.includes("*"), "no literal asterisks leak into the paragraph");
});

// What the conformance projection cannot show: a table cell's inline nodes, a
// link's attribute object, and the plain text a block keeps beside its nodes.

test("a `\\` closing a table cell's text or a heading's is a backslash: only a line of prose ends in a hard break", () => {
  // Read as a break, a cell `C:\dir\` lost its last character in every rendering.
  const cell = parse("=== table {format=csv}\npath,n\nC:\\dir\\,1\n===\n").children[0].table.rows[0][0];
  assert.deepEqual(cell.inlines, [{ type: "text", value: "C:\\dir\\" }]);
  assert.match(renderHtml(parse("=== table\n| a |\n|---|\n| C:\\dir\\ |\n===\n"), { source: "t.geml" }), /C:\\dir\\</);
  assert.deepEqual(parse("# Head\\ \n").children[0].inlines, [{ type: "text", value: "Head\\" }]);
  // …while the last line of a paragraph and of a list item is a line end.
  assert.deepEqual(parse("done\\").children[0].inlines, [{ type: "text", value: "done" }, { type: "break" }]);
  assert.deepEqual(parse("- done\\\n").children[0].items[0].inlines, [{ type: "text", value: "done" }, { type: "break" }]);
  // It is written back as the `\` that ends the line, with no blank line after it.
  assert.equal(serialize(parse("one\\\n\n- a\\\n- b\n")), "one\\\n\n- a\\\n- b\n");
});

test("a value `{{key}}` was replaced by is text and nothing else, wherever it stands", () => {
  const doc = (v, body) => parse(`=== meta\nv = ${JSON.stringify(v)}\nk = "a"\n===\n\n=== note {#a}\nx\n===\n\n${body}\n`);
  // No character of it is markup, and it closes nothing.
  assert.deepEqual(doc("*b* [t](#a) `c`", "x {{v}} y").children[2].inlines, [{ type: "text", value: "x *b* [t](#a) `c` y" }]);
  const [link] = doc("a]b", "[{{v}}](#a)").children[2].inlines;
  assert.equal(link.type, "link");
  assert.deepEqual(link.children, [{ type: "text", value: "a]b" }]);
  // The block's own `text` reads with the value in place, as before.
  assert.equal(doc("*b*", "x {{v}} y").children[2].text, "x *b* y");
  assert.equal(doc("V", "## H {{v}}").children[2].text, "H V");
  assert.equal(doc("V", "- [x] {{v}}").children[2].items[0].text, "V");
  // A destination, a target, an alt and an id carry it; a link's attribute object does not.
  const ns = doc("img", '[d](https://e.test/{{v}}/){title="{{v}}"} ![{{v}} alt]({{v}}.png) [[#{{k}}]] [^{{k}}]').children[2].inlines.filter((n) => n.type !== "text");
  assert.equal(ns[0].href, "https://e.test/img/");
  assert.equal(ns[0].attrs.title, "{{v}}");
  assert.equal(ns[1].alt, "img alt");
  assert.equal(ns[1].src, "img.png");
  assert.equal(ns[2].anchor, "a");
  assert.equal(ns[3].ref, "a");
  // A value that spells a URL scheme is still gated at the sink.
  const [bad] = doc("javascript:alert(1)", "[t]({{v}})").children[2].inlines;
  assert.equal(bad.href ?? "", "", "an unsafe scheme reached the model");
  assert.doesNotMatch(renderHtml(doc("javascript:alert(1)", "[t]({{v}}) ![a]({{v}})"), { source: "t.geml" }), /javascript:/);
  // Many marks in one text, each read once: no rescanning from each of them.
  const many = doc("#a", "[[{{v}}]] ".repeat(4000));
  assert.equal(many.children[2].inlines.filter((n) => n.type === "autoref").length, 4000);
  assert.deepEqual(errors(many), []);
});

test("a footnote's id is what stands before the first `]` on its line, and the model keeps it as written", () => {
  const ns = parse("=== note {#a}\nx\n===\n\n[^a] [^ my note ] [^]\n").children[1].inlines;
  assert.deepEqual(ns.filter((n) => n.type === "footnote").map((n) => n.ref), ["a", "my note"]);
  assert.equal(ns[ns.length - 1].value, " [^]");
  assert.deepEqual(parse("[^my note]\n").diagnostics.map((d) => d.code), ["unresolved-footnote"]);
  assert.equal(serialize(parse("=== note {#a}\nx\n===\n\n[^my note] [^a]\n")), "=== note {#a}\nx\n===\n\n[^my note] [^a]\n");
});

console.log(`\nemphasis-atoms: ${passed} test(s) passed.`);
