// The `data` block (GEP-0005): format engines and their diagnostics, the
// schema= reference check, chart binding over record arrays (local and
// cross-document), the table/data boundary, canonical serialization, the
// HTML preview (head for json, TAIL for jsonl), md export, and the
// blind-append property. Conformance pins the projection; this suite pins
// everything diagnostics-shaped, which the projection cannot see.
import { spawnSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse, readerProblems, renderHtml, serialize } from "../dist/geml.js";
import { gemlToMd } from "../dist/to-md.js";
import { isIndexKey, memberNames, noteKeys, sortedJson, valueFault, writtenKeys } from "../dist/ijson.js";
import { delimitedFormatOf, delimitedLines, delimitedRecords, naturalDelimiter, readDelimited } from "../dist/table.js";

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok", name); }

const errs = (doc) => doc.diagnostics.filter((d) => d.severity === "error");
const warns = (doc) => doc.diagnostics.filter((d) => d.severity === "warning");

test("json is the default format; the parsed value lands on the block", () => {
  const doc = parse('=== data {#c}\n{"a": [1, 2], "b": {"c": true}}\n===\n');
  assert.equal(doc.diagnostics.length, 0);
  const b = doc.children.find((x) => x.kind === "block" && x.type === "data");
  assert.deepEqual(b.value, { a: [1, 2], b: { c: true } });
});

test("a malformed json body is data-parse, naming the body line", () => {
  const doc = parse('# T\n\n=== data {#bad}\n{\n  "a": 1,,\n}\n===\n');
  const e = errs(doc);
  assert.equal(e.length, 1);
  assert.equal(e[0].code, "data-parse");
  // open fence is doc line 3; the bad token sits on body line 2 -> doc line 5
  assert.equal(e[0].line, 5);
});

test("data-parse names the line a body stops parsing on, whatever the engine's message says", () => {
  // V8 gives no position for an unexpected token or an early end: those used
  // to fall back to the fence line. The open fence here is doc line 3.
  const at = (body, fmt = "") => errs(parse(`# T\n\n=== data {#d${fmt}}\n${body}\n===\n`)).map((e) => [e.code, e.line]);
  assert.deepEqual(at("not json"), [["data-parse", 4]]);
  assert.deepEqual(at('{\n"a":'), [["data-parse", 5]]);
  assert.deepEqual(at("[1,\n 2,\n x]"), [["data-parse", 6]]);
  assert.deepEqual(at('["a\\q"]'), [["data-parse", 4]]);
  // jsonl: every line that is not one JSON value, each on its own line.
  assert.deepEqual(at('{"a":1}\nnot json\n\nnor this', " format=jsonl"), [["data-parse", 5], ["data-parse", 7]]);
  // A source FILE's faults are the block's: counted from the block, a file's
  // line pointed into this document at whatever followed it.
  const files = { "r.jsonl": '{"a":1}\nbad\nworse\n' };
  const ext = parse("# T\n\n=== data {#d src=r.jsonl}\n===\n\nAfter.\n", { resolveDoc: (p) => files[p] ?? null, docExists: (p) => p in files });
  assert.deepEqual(errs(ext).map((e) => [e.code, e.line]), [["data-parse", 3], ["data-parse", 3]]);
});

test("every way a json body breaks names the line it breaks on", () => {
  // The scan behind the line, path by path; the Rust crate asserts the same table.
  const at = (body) => errs(parse(`# T\n\n=== data {#d}\n${body}\n===\n`)).map((e) => e.line);
  const table = [
    ['"unterminated', 4], ['"tab\there"', 4], ['["\\u12x4"]', 4], ['["\\u00e9", "\\n",\n "\\x"]', 5],
    ["-", 4], ["-x", 4], ["01", 4], ["1.", 4], ["1.x", 4], ["1e", 4], ["1e+", 4], ["1E-2 3", 4], ["[0.5e3, -1,\n 1.0x]", 5],
    ["{1: 2}", 4], ['{"a" 1}', 4], ['{"a": 1 "b": 2}', 4], ['{"a": 1,\n}', 5], ["{}\n{}", 5], ["[]\n]", 5],
    ["[true, false, null,\n nul]", 5], ["[\n\n", 6], ['{"a": [1, {"b": tru}]}', 4], ["[".repeat(201), 4],
  ];
  for (const [body, line] of table) assert.deepEqual(at(body), [line], JSON.stringify(body));
});

test("valid json outside I-JSON's limits is data-parse, naming the line of the offending token (§3.2)", () => {
  // open fence is doc line 3; the second "a" sits on body line 3 -> doc line 6
  const dup = errs(parse('# T\n\n=== data {#d}\n{\n  "a": 1,\n  "a": 2\n}\n===\n'));
  assert.deepEqual(dup.map((e) => [e.code, e.line]), [["data-parse", 6]]);
  assert.match(dup[0].message, /"a" occurs twice/);
  const lone = errs(parse('=== data {#d}\n["ok",\n "\\udc00"]\n===\n'));
  assert.deepEqual(lone.map((e) => [e.code, e.line]), [["data-parse", 3]]);
  assert.match(lone[0].message, /lone surrogate/);
  const big = errs(parse('=== data {#d}\n{"n": -1e999}\n===\n'));
  assert.match(big[0].message, /-1e999 is past the range/);
  const jl = errs(parse('=== data {#l format=jsonl}\n{"a": 1}\n{"a": 1, "a": 1}\n===\n'));
  assert.deepEqual(jl.map((e) => [e.code, e.line]), [["data-parse", 3]]);
  assert.match(jl[0].message, /body line 2/);
});

test("the value domain's limits hold for every engine: yaml and edn (§3.2)", () => {
  for (const src of [
    "=== data {#y format=yaml}\na: 1\na: 2\n===\n",
    '=== data {#y format=yaml}\nv: "\\ud800"\n===\n',
    '=== data {#y format=yaml}\n"\\ud800": 1\n===\n',
    '=== data {#e format=edn}\n{:s "\\ud800"}\n===\n',
  ]) {
    const d = parse(src);
    assert.deepEqual(d.diagnostics.map((x) => x.code), ["data-parse"], src);
    assert.equal(d.children[0].value, undefined, `${src} carries no value`);
  }
  const ok = parse("=== data {#y format=yaml}\nx:\n  a: 1\ny:\n  a: 2\n===\n");
  assert.deepEqual(ok.diagnostics, [], "one key in two different maps is no repetition");
});

test("valueFault: a tree another engine built is checked for what that engine cannot refuse", () => {
  assert.equal(valueFault({ a: [1, "x", null, true, { b: 2 }] }), null);
  assert.match(valueFault([Infinity]), /no finite value/);
});

test("jsonl: per-line values, blank lines ignored, per-line failure named", () => {
  const ok = parse('=== data {#l format=jsonl}\n{"n":1}\n\n{"n":2}\n===\n');
  assert.equal(ok.diagnostics.length, 0);
  assert.deepEqual(ok.children[0].value, [{ n: 1 }, { n: 2 }]);

  const bad = parse('=== data {#l format=jsonl}\n{"n":1}\nnot json\n===\n');
  const e = errs(bad);
  assert.equal(e.length, 1);
  assert.equal(e[0].code, "data-parse");
  assert.match(e[0].message, /line 2/);
  assert.equal(e[0].line, 3); // open fence line 1 + body line 2
  assert.equal(bad.children[0].value, undefined, "a failed jsonl body carries no value");
});

test("a reserved format with no engine here warns, keeps the body and carries no value", () => {
  for (const [fmt, code] of [["toml", "data-format-no-engine"], ["hocon", "unknown-data-format"]]) {
    const doc = parse(`=== data {#d format=${fmt}}\nkey: value\n===\n`);
    assert.equal(errs(doc).length, 0, fmt);
    const w = warns(doc);
    assert.equal(w.length, 1, fmt);
    assert.equal(w[0].code, code, fmt);
    assert.equal(doc.children[0].value, undefined, fmt);
    assert.deepEqual(doc.children[0].raw, ["key: value"], fmt);
  }
  // `yaml` is reserved by the same sentence, and this processor HAS an engine
  // for it: reserving the name is the spec's business, having the engine is the
  // processor's. The subset it reads is pinned in yaml.test.mjs.
  const y = parse("=== data {#d format=yaml}\nkey: value\n===\n");
  assert.equal(y.diagnostics.length, 0, "yaml parses here");
  assert.deepEqual(y.children[0].value, { key: "value" });
});

test("schema= is reference-checked: #id and doc.geml[#id] pass shape, junk is bad-data-schema", () => {
  const good = parse('=== data {#s}\n{"x": 1}\n===\n\n=== data {#c schema=#s}\n{"x": 2}\n===\n');
  assert.equal(good.diagnostics.length, 0);

  const dangling = parse('=== data {#c schema=#nope}\n{}\n===\n');
  assert.ok(errs(dangling).some((d) => d.code === "unresolved-reference"), "a dangling schema id rots loudly");

  const junk = parse('=== data {#c schema=schema.json}\n{}\n===\n');
  assert.ok(errs(junk).some((d) => d.code === "bad-data-schema"), "a non-geml path is refused");
});

test("chart over a local record-array data block resolves; misshapes are chart-data-not-records", () => {
  const ok = parse('=== data {#log format=jsonl}\n{"t":"a","v":1}\n{"t":"b","v":2}\n===\n\n=== diagram {#c format=geml-chart data=#log type=bar x=t y=v}\n===\n');
  assert.equal(ok.diagnostics.length, 0);
  assert.ok(ok.children.find((b) => b.type === "diagram").chart, "chart model built");

  const notRecords = parse('=== data {#o}\n{"a":1}\n===\n\n=== diagram {format=geml-chart data=#o type=bar x=k y=v}\n===\n');
  assert.ok(errs(notRecords).some((d) => d.code === "chart-data-not-records" && /record array/.test(d.message)));

  const nonScalar = parse('=== data {#l format=jsonl}\n{"x":1,"y":{"n":2}}\n===\n\n=== diagram {format=geml-chart data=#l type=bar x=x y=y}\n===\n');
  assert.ok(errs(nonScalar).some((d) => d.code === "chart-data-not-records" && /record 1/.test(d.message)));
});

test("cross-document: a chart may target a remote data block; a table src= may NOT", () => {
  const remote = '=== data {#log format=jsonl}\n{"t":"a","v":1}\n===\n';
  const resolveDoc = (p) => (p === "b.geml" ? remote : null);
  const chart = parse('=== diagram {format=geml-chart data=b.geml#log type=bar x=t y=v}\n===\n', { resolveDoc });
  assert.equal(chart.diagnostics.length, 0);

  // GEP-0012: a block target belongs to `view`, and a table pointed at one says
  // so.
  const tableSrc = parse('=== table {#t src=b.geml#log}\n===\n', { resolveDoc });
  assert.ok(errs(tableSrc).some((d) => d.code === "table-source-is-block"),
    "a table borrows a data FILE; a block's output is a view's business");
  // §6.1: a record array is a relation, so a view derives from it there too.
  const viewSrc = parse('=== view {#v src=b.geml#log}\n===\n', { resolveDoc });
  assert.equal(viewSrc.diagnostics.length, 0);
  assert.deepEqual(viewSrc.children[0].table.columns, ["t", "v"]);
  assert.deepEqual(viewSrc.children[0].table.rows.map((r) => r.map((c) => c.text)), [["a", "1"]]);
  // A value tree that is no record array still publishes no relation.
  const treeDoc = (p) => (p === "b.geml" ? '=== data {#cfg}\n{"a": 1}\n===\n' : null);
  const viewTree = parse('=== view {#v src=b.geml#cfg}\n===\n', { resolveDoc: treeDoc });
  assert.ok(errs(viewTree).some((d) => d.code === "view-source-not-a-relation"),
    "the column algebra a view implies has no meaning over a tree that is no record array");
});

test("duplicate data ids: the first definition wins for chart binding (matching tables)", () => {
  const doc = parse('=== data {#d format=jsonl}\n{"x":"a","y":1}\n===\n\n=== data {#d format=jsonl}\n{"x":"z","y":9}\n===\n\n=== diagram {format=geml-chart data=#d type=bar x=x y=y}\n===\n');
  assert.ok(errs(doc).some((d) => d.code === "duplicate-id"));
  const chart = doc.children.find((b) => b.type === "diagram").chart;
  assert.ok(chart, "chart still binds to the surviving (first) definition");
});

test("serialize canonicalizes json (2-space) and jsonl (compact per line), idempotently", () => {
  const doc = parse('=== data {#c}\n{"b":1,   "a":[1,2]}\n===\n\n=== data {#l format=jsonl}\n{ "n" : 1 }\n\n{"n":2}\n===\n');
  const once = serialize(doc);
  assert.match(once, /  "b": 1/, "pretty json");
  assert.match(once, /\n\{"n":1\}\n\{"n":2\}\n/, "compact jsonl, blank line dropped");
  assert.equal(serialize(parse(once)), once, "canonical form is a fixed point");
});

test("an engine-less body is byte-preserved by serialize (the open line is canonical)", () => {
  const out = serialize(parse("=== data {#y format=toml}\nkey =   'value'   # spacing kept\n===\n"));
  assert.match(out, /\nkey =   'value'   # spacing kept\n/, "body bytes untouched");
  assert.ok(warns(parse(out)).some((d) => d.code === "data-format-no-engine"),
    "round-trips as the same reserved-format block");
});

test("html: json opens from the head, jsonl opens on the TAIL, and NEITHER loses a line", () => {
  const lines = [];
  for (let i = 0; i < 30; i++) lines.push(JSON.stringify({ n: i }));
  const doc = parse(`=== data {#log format=jsonl}\n${lines.join("\n")}\n===\n`);
  const html = renderHtml(doc, { tableRows: 10 });
  assert.match(html, /\{"n":29\}/, "the newest line is the one that is open");
  assert.match(html, /\{"n":0\}/, "and the oldest is still in the page — folded, not dropped");
  assert.match(html, /<details class="data-more"><summary>20 earlier lines of 30<\/summary>/,
    "a log folds its earlier lines ABOVE the open tail");
  assert.ok(html.indexOf('<details class="data-more">') < html.indexOf('{"n":29}'), "fold precedes the open tail");

  const jdoc = parse(`=== data {#big}\n[\n${lines.join(",\n")}\n]\n===\n`);
  const jhtml = renderHtml(jdoc, { tableRows: 10 });
  assert.match(jhtml, /<details class="data-more"><summary>22 more lines of 32<\/summary>/, "json folds below");
  assert.match(jhtml, /\{"n":29\}/, "the last record of a json value is in the page");
  assert.ok(jhtml.indexOf('{"n":0}') < jhtml.indexOf('<details class="data-more">'), "json reads from the top");
});

test("a hidden data block renders nothing but still feeds a chart", () => {
  const doc = parse('=== data {#src hidden format=jsonl}\n{"t":"a","v":1}\n===\n\n=== diagram {format=geml-chart data=#src type=bar x=t y=v}\n===\n');
  assert.equal(doc.diagnostics.length, 0);
  const html = renderHtml(doc);
  assert.doesNotMatch(html, /data-src/, "hidden: no preview figure");
  assert.match(html, /<svg/, "the chart drew from it");
});

test("md export projects a data block as a fenced code block in its format", () => {
  const { md } = gemlToMd(parse('=== data {#l format=jsonl}\n{"a":1}\n===\n'));
  assert.match(md, /```jsonl\n\{"a":1\}\n```/);
});

test("blind append: a complete data block concatenated at EOF is a valid continuation", () => {
  const base = '# Log {#top}\n\n=== data {#r-1 format=jsonl}\n{"n":1}\n===\n';
  const appended = base + '\n=== data {#r-2 format=jsonl}\n{"n":2}\n===\n';
  const doc = parse(appended);
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.ids.filter((i) => i.startsWith("r-")), ["r-1", "r-2"]);
});

test("a torn append degrades to one unterminated-block error, body kept (jsonl analogue of a lost last line)", () => {
  const torn = '=== data {#r-1 format=jsonl}\n{"n":1}\n===\n\n=== data {#r-2 format=jsonl}\n{"n":2}\n';
  const doc = parse(torn);
  const e = errs(doc);
  assert.ok(e.some((d) => d.code === "unterminated-block"));
  assert.deepEqual(doc.children.find((b) => b.id === "r-2").value, [{ n: 2 }], "the tail's data still parsed");
});

test("src= loads external json/jsonl at build; format= wins over the extension", () => {
  const files = {
    "cfg.json": '{"a": 1}',
    "log.jsonl": '{"t":"a","v":1}\n{"t":"b","v":2}\n',
    "odd.json": '{"n":1}\n{"n":2}\n', // jsonl content behind a .json name
  };
  const resolveDoc = (p) => files[p] ?? null;
  const doc = parse('=== data {#c src=cfg.json}\n===\n\n=== data {#l src=log.jsonl}\n===\n\n=== data {#o src=odd.json format=jsonl}\n===\n\n=== diagram {#ch format=geml-chart data=#l type=bar x=t y=v}\n===\n', { resolveDoc });
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.children[0].value, { a: 1 });
  assert.deepEqual(doc.children[1].value, [{ t: "a", v: 1 }, { t: "b", v: 2 }]);
  assert.deepEqual(doc.children[2].value, [{ n: 1 }, { n: 2 }], "explicit format beat the .json extension");
  assert.ok(doc.children[3].chart, "chart binds to the src-loaded records");
});

test("src= loads a `.yaml`/`.yml` file too — the shape most config on disk has", () => {
  // `src=` exists so the file stays the source of truth and the document is
  // its verified, addressable view. Admitting the format but not the file it
  // normally lives in would have left the engine reachable only by pasting a
  // config INTO the document, which is the fork `src=` avoids.
  const files = {
    "cfg.yaml": "service: geml\nports:\n  - 8080\n  - 9090\n",
    "hosts.yml": "- a\n- b\n",
    "flow.yaml": "a: [1, 2]\n",                 // outside the subset
    "notes.json": "service: geml\n",             // yaml content behind a .json name
  };
  const resolveDoc = (p) => files[p] ?? null;
  const doc = parse("=== data {#c src=cfg.yaml}\n===\n\n=== data {#h src=hosts.yml}\n===\n", { resolveDoc });
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.children[0].value, { service: "geml", ports: [8080, 9090] }, "the extension named the format");
  assert.deepEqual(doc.children[1].value, ["a", "b"]);

  const outside = parse("=== data {#f src=flow.yaml}\n===\n", { resolveDoc });
  assert.ok(errs(outside).some((d) => d.code === "data-parse" && /flow collection/.test(d.message)),
    "a construct outside the subset fails the build rather than being guessed at");

  const wrongExt = parse("=== data {#n src=notes.json}\n===\n", { resolveDoc });
  assert.ok(errs(wrongExt).some((d) => d.code === "data-parse" && /valid JSON/.test(d.message)),
    "the extension decides, not the bytes — declared, never sniffed");
  assert.deepEqual(parse("=== data {#n src=notes.json format=yaml}\n===\n", { resolveDoc }).children[0].value,
    { service: "geml" }, "and an explicit format= still wins over it");
});

test("src= discipline: XOR with body, extension gate, unresolvable, bad scheme, no resolver", () => {
  const both = parse('=== data {#x src=cfg.json}\n{"inline": true}\n===\n');
  assert.ok(errs(both).some((d) => d.code === "data-src-and-body"));
  assert.deepEqual(both.children[0].value, { inline: true }, "the body wins");

  // §3.2: an extension nothing claims is never opened — whatever format= says —
  // and the block has no value tree in this run: a warning, not an error.
  const opened = [];
  for (const src of ["secrets.env", "secrets.env format=json", "noext"]) {
    const ext = parse(`=== data {#x src=${src}}\n===\n\nIt reads [[#x["k"]]].\n`, { resolveDoc: (p) => { opened.push(p); return '{"k": 1}'; } });
    assert.equal(errs(ext).length, 0, `${src}: no error, and the coordinate into it defers`);
    assert.ok(warns(ext).some((d) => d.code === "data-format-no-engine"), `${src}: says why it has no value tree`);
    assert.equal(ext.children[0].value, undefined, src);
  }
  assert.deepEqual(opened, [], "the loader cannot be pointed at a non-data file");

  const missing = parse('=== data {#x src=gone.json}\n===\n', { resolveDoc: () => null });
  assert.ok(errs(missing).some((d) => d.code === "unresolvable-data-source"));

  const scheme = parse('=== data {#x src=ftp://h/d.json}\n===\n');
  assert.ok(errs(scheme).some((d) => d.code === "unresolvable-data-source" && /scheme/.test(d.message)));

  const unchecked = parse('=== data {#x src=d.json}\n===\n');
  assert.equal(errs(unchecked).length, 0);
  assert.ok(warns(unchecked).some((d) => d.code === "unchecked-cross-document-reference"));
});

test("a src= file this run did not read (no resolver) defers what addresses it, as a remote one does", () => {
  // The browser viewer parses with no resolver: a coordinate, an inline
  // projection, a view or a chart over a data file it has not inlined must
  // defer, not fail as if the block's body had failed to parse.
  for (const src of ["alerts.yml", "logs/requests.jsonl#L3-8", "revenue.tsv", "cfg.json"]) {
    const doc = parse(`=== data {#x src=${src}}\n===\n\nIt reads [[#x[0]["k"]]] and ![[#x[0]["k"]]].\n\n`
      + "=== view {#v src=#x}\n===\n\n=== diagram {format=geml-chart data=#x type=bar x=k y=n}\n===\n");
    assert.deepEqual(errs(doc), [], `${src}: nothing that addresses the block is an error`);
    assert.ok(warns(doc).some((d) => d.code === "unchecked-cross-document-reference"), `${src}: the source is said to be unchecked`);
  }
});

test("an http(s) src defers: no error, the chart over it defers, the renderer shows a placeholder", () => {
  const doc = parse('=== data {#h src=https://x.example/d.jsonl}\n===\n\n=== diagram {format=geml-chart data=#h type=bar x=t y=v}\n===\n');
  assert.equal(doc.diagnostics.length, 0);
  assert.match(renderHtml(doc), /external data .*loaded at render time/);
});

test("serialize never inlines src= content; a chart may name a local jsonl directly", () => {
  const resolveDoc = (p) => (p === "log.jsonl" ? '{"t":"a","v":1}\n' : null);
  const doc = parse('=== data {#l src=log.jsonl}\n===\n', { resolveDoc });
  assert.match(serialize(doc), /=== data \{#l src="?log\.jsonl"?\}\n===\n/, "the file stays the source of truth");

  const sugar = parse('=== diagram {#c format=geml-chart data=log.jsonl type=bar x=t y=v}\n===\n', { resolveDoc });
  assert.equal(sugar.diagnostics.length, 0);
  assert.ok(sugar.children[0].chart, "data=log.jsonl desugars like data=rows.csv");
});

test("a stray size= on a bar chart over records is the table-source behaviour: a warning, not an error", () => {
  const doc = parse('=== data {#l format=jsonl}\n{"t":"a","v":1}\n===\n\n=== diagram {format=geml-chart data=#l type=bar x=t y=v size=missing}\n===\n');
  assert.equal(errs(doc).length, 0, "no chart-data-not-records for a channel the type never reads");
  assert.ok(warns(doc).some((d) => d.code === "chart-unused-channel"));
  assert.ok(doc.children.find((b) => b.type === "diagram").chart);
});

test("CLI: get --json returns the node with value; --to geml canonicalizes in place of the raw body", () => {
  const dir = mkdtempSync(join(tmpdir(), "geml-data-"));
  const file = join(dir, "d.geml");
  try {
    writeFileSync(file, '=== data {#cfg}\n{"b":1,"a":2}\n===\n');
    const get = spawnSync(process.execPath, ["dist/geml.js", "get", file, "#cfg", "--json"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(get.status, 0, get.stderr);
    assert.deepEqual(JSON.parse(get.stdout).value, { b: 1, a: 2 });
    const to = spawnSync(process.execPath, ["dist/geml.js", file, "--to", "geml"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(to.status, 0, to.stderr);
    assert.match(to.stdout, /"b": 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// geml-chart over a FILE data source (dist/geml.js resolveCharts, the
// hash-less `data=` arm): every diagnostic route plus both format engines.
// ---------------------------------------------------------------------------

test("chart data=<file.jsonl>: unchecked without a resolver, charted with one", () => {
  const src = "=== diagram {format=geml-chart data=log.jsonl type=bar x=t y=v}\n===";
  const blind = parse(src);
  assert.deepEqual(blind.diagnostics.map((d) => d.code), ["unchecked-cross-document-reference"]);
  const rd = (p) => (p === "log.jsonl" ? '{"t":"a","v":1}\n{"t":"b","v":2}' : null);
  const seen = parse(src, { resolveDoc: rd });
  assert.deepEqual(seen.diagnostics, []);
  assert.deepEqual(seen.children[0].chart.dataset.categories, ["a", "b"]);
});

test("chart data=<file.json>: a json record array charts like a jsonl one", () => {
  const d = parse("=== diagram {format=geml-chart data=vals.json type=bar x=t y=v}\n===",
    { resolveDoc: (p) => (p === "vals.json" ? '[{"t":"a","v":1}]' : null) });
  assert.deepEqual(d.diagnostics, []);
  assert.deepEqual(d.children[0].chart.dataset.numbers.v, [1]);
});

test("chart data=<file>: unresolvable, unparseable, and non-record sources each say so", () => {
  const gone = parse("=== diagram {format=geml-chart data=gone.jsonl type=bar x=t y=v}\n===",
    { resolveDoc: () => null });
  assert.deepEqual(gone.diagnostics.map((d) => d.code), ["unresolvable-data-source"]);
  const bad = parse("=== diagram {format=geml-chart data=log.jsonl type=bar x=t y=v}\n===",
    { resolveDoc: () => "not json" });
  assert.deepEqual(bad.diagnostics.map((d) => d.code), ["data-parse"]);
  const nonrec = parse("=== diagram {format=geml-chart data=log.jsonl type=bar x=t y=v}\n===",
    { resolveDoc: () => "[1,2]" });
  assert.deepEqual(nonrec.diagnostics.map((d) => d.code), ["chart-data-not-records"]);
});

test("chart: a row with an EMPTY y cell contributes no data point — skipped, not an error", () => {
  const d = parse("=== table {#t format=csv header=1}\nx,v\na,1\nb,\nc,2\n===\n\n=== diagram {format=geml-chart data=#t type=bar x=x y=v}\n===");
  assert.deepEqual(d.diagnostics, []);
  assert.deepEqual(d.children[1].chart.dataset.categories, ["a", "c"], "the empty row is absent");
  assert.deepEqual(d.children[1].chart.dataset.numbers.v, [1, 2]);
});

test("chart: an empty series cell labels its point with the empty string", () => {
  const d = parse("=== table {#t format=csv header=1}\nx,v,g\na,1,\n===\n\n=== diagram {format=geml-chart data=#t type=bar x=x y=v series=g}\n===");
  assert.deepEqual(d.diagnostics, []);
  assert.deepEqual(d.children[1].chart.dataset.seriesOf, [""]);
});

test("chart data=<https url>: a remote json source needs a named data block to defer on", () => {
  const d = parse("=== diagram {format=geml-chart data=https://x.com/y.json type=bar x=t y=v}\n===");
  assert.deepEqual(d.diagnostics.map((x) => x.code), ["bad-data-source"]);
});

test("schema= may name another document, with or without a fragment (§3.2)", () => {
  for (const s of ["other.geml", "other.geml#shape"]) {
    const d = parse(`=== data {format=json schema=${s}}\n1\n===`);
    assert.deepEqual(d.diagnostics.map((x) => x.code), ["unchecked-cross-document-reference"],
      `schema=${s} is a cross-doc reference, checked when a resolver exists`);
  }
});

// ── csv / tsv (§3.2), and a record array as a relation (§6.1) ───────────────

test("csv: a duplicate header and each row of another width are data-parse, each on its own line", () => {
  const dup = parse('# T\n\n=== data {#d format=csv}\na,b,a\n1,2,3\n===\n');
  assert.deepEqual(errs(dup).map((d) => [d.code, d.line]), [["data-parse", 4]]);
  assert.match(errs(dup)[0].message, /names the column "a" twice/);
  assert.equal(dup.children.find((b) => b.type === "data").value, undefined);

  const ragged = parse('=== data {#d format=csv}\na,b\n1\n\n1,2\n1,2,3\n===\n');
  assert.deepEqual(errs(ragged).map((d) => [d.code, d.line]), [["data-parse", 3], ["data-parse", 6]]);
  assert.match(errs(ragged)[1].message, /row 3 has 3 cells for a header of 2/);
});

test("csv: a header cell is an own key whatever it spells — `__proto__` replaces no prototype", () => {
  const doc = parse('=== data {#d format=csv}\n__proto__,toString\nx,y\n===\n');
  assert.equal(doc.diagnostics.length, 0);
  const [record] = doc.children[0].value;
  assert.equal(Object.getPrototypeOf(record), Object.prototype);
  assert.deepEqual(Object.keys(record), ["__proto__", "toString"]);
  assert.equal(Object.getOwnPropertyDescriptor(record, "__proto__").value, "x");
});

test("csv: a chart reads a csv data block, and a number written as a string in any format", () => {
  const csv = parse('=== data {#d format=csv}\nm, n\na, 12\nb, 7.5\n===\n\n=== diagram {#c format=geml-chart data=#d type=bar x=m y=n}\n===\n');
  assert.equal(csv.diagnostics.length, 0);
  assert.deepEqual(csv.children[1].chart.dataset.numbers, { n: [12, 7.5] });

  const json = parse('=== data {#d format=jsonl}\n{"m":"a","n":"12"}\n{"m":"b","n":7.5}\n===\n\n=== diagram {#c format=geml-chart data=#d type=bar x=m y=n}\n===\n');
  assert.equal(json.diagnostics.length, 0);
  assert.deepEqual(json.children[1].chart.dataset.numbers, { n: [12, 7.5] });

  // A string that spells no number is still what it was: not a value to plot.
  const word = parse('=== data {#d format=csv}\nm, n\na, twelve\n===\n\n=== diagram {format=geml-chart data=#d type=bar x=m y=n}\n===\n');
  assert.deepEqual(errs(word).map((d) => d.code), ["chart-non-numeric-value"]);
});

test("a record array past table-cells is refused before a cell is built — for a chart and for a view", () => {
  // 1001 records of one distinct key each: 1001 × 1001 cells from a few kilobytes.
  const lines = Array.from({ length: 1001 }, (_, i) => `{"k${i}":1}`).join("\n");
  const src = `=== data {#d format=jsonl}\n${lines}\n===\n\n`;
  const t0 = Date.now();
  const chart = parse(`${src}=== diagram {format=geml-chart data=#d type=bar x=k0 y=k1}\n===\n`);
  assert.deepEqual(errs(chart).map((d) => d.code), ["table-too-large"]);
  const view = parse(`${src}=== view {#v src=#d}\n===\n`);
  assert.deepEqual(errs(view).map((d) => d.code), ["table-too-large"]);
  assert.equal(view.children[1].table.rows.length, 0);
  assert.equal(view.children[1].table.columns.length, 1001);
  assert.ok(Date.now() - t0 < 5000, "neither builds the million cells it refuses");
});

test("a column a record lacks is empty for a chart's projection too, never an inherited member", () => {
  const doc = parse('=== data {#d}\n[{"x":"a","y":1},{"x":"b","y":2,"constructor":3}]\n===\n\n=== diagram {format=geml-chart data=#d type=bar x=x y=constructor}\n===\n');
  assert.ok(errs(doc).some((d) => d.code === "chart-data-not-records" && /`constructor` is missing or non-scalar in record 1/.test(d.message)));
});

test("csv: a src= file is read by its extension; the page and the Markdown show it as delimited text", () => {
  const files = { "rows.csv": "Segment, 2024, 2023\nCloud, 5, 4\nEdge, 7, 9\n" };
  const opts = { resolveDoc: (p) => files[p] ?? null, docExists: (p) => p in files };
  const doc = parse("=== data {#d src=rows.csv#L1-2}\n===\n\n=== data {#e src=rows.csv format=csv}\n===\n", opts);
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.children[0].value, [{ Segment: "Cloud", 2024: "5", 2023: "4" }]);
  const html = renderHtml(doc);
  // The header's order, not the order a JS object lists index-like keys in.
  assert.match(html, /<pre class="data-src" data-format="csv">Segment,2024,2023\nCloud,5,4<\/pre>/);
  assert.match(gemlToMd(doc).md, /```csv\nSegment,2024,2023\nCloud,5,4\nEdge,7,9\n```/);
});

test("csv: a body is byte-preserved by a reformat, as every format but json and jsonl is", () => {
  const src = '=== data {#d format="csv"}\n a ,  b\n\n1,   2\n===\n';
  assert.equal(serialize(parse(src)), src);
});

test("csv and tsv are registry names: a run-supplied reader may claim neither name nor extension", () => {
  const read = () => ({ value: 1 });
  assert.match(readerProblems([{ format: "csv", extensions: [".x"], read }]).join("\n"), /`csv` takes a name the data format registry defines/);
  assert.match(readerProblems([{ format: "mine", extensions: [".tsv"], read }]).join("\n"), /`\.tsv`, which a built-in format reads/);
});

test("delimited text has one reader: a table and a data block take the same cells from the same bytes", () => {
  // Blank lines, padding, a quoted comma, a trailing delimiter: whatever a
  // table's data body reads, a data block reads cell for cell.
  for (const [fmt, body] of [["csv", ' id , note \n\n a, "x, y \n b,\n'], ["tsv", "id\tnote\n a \tx, y\n\nb\t\n"]]) {
    const grid = readDelimited(body.split("\n"), naturalDelimiter(fmt), true);
    const table = parse(`=== table {#t format=${fmt}}\n${body}===\n`).children[0].table;
    assert.deepEqual(table.columns, grid.columns, fmt);
    assert.deepEqual(table.rows.map((r) => r.map((c) => c.text)), grid.cells.map((r) => [...r, ...Array(grid.columns.length).fill("")].slice(0, grid.columns.length)), fmt);
    const data = parse(`=== data {#d format=${fmt}}\n${body}===\n`).children[0];
    const rows = grid.cells.filter((r) => r.length === grid.columns.length);
    if (rows.length === grid.cells.length) assert.deepEqual(data.value.map((r) => grid.columns.map((c) => r[c])), rows, fmt);
    else assert.equal(data.value, undefined, `${fmt}: a row of another width is no value, where the table pads it`);
  }
  assert.equal(naturalDelimiter("csv"), ",");
  assert.equal(naturalDelimiter("tsv"), "\t");
  assert.deepEqual([delimitedFormatOf("a.TSV"), delimitedFormatOf("a.csv"), delimitedFormatOf("a.txt"), delimitedFormatOf("a")], ["tsv", "csv", "csv", "csv"]);
  // The reader's two shapes: a header row, or spreadsheet letters as wide as the widest row.
  assert.deepEqual(readDelimited(["a,b", "1,2"], ",", true), { columns: ["a", "b"], align: [], header: true, cells: [["1", "2"]], lines: [1], headerLine: 0 });
  assert.deepEqual(readDelimited(["", "1,2,3", "4"], ",", false), { columns: ["A", "B", "C"], align: [], header: false, cells: [["1", "2", "3"], ["4"]], lines: [1, 2] });
  assert.deepEqual(readDelimited([" ", ""], ",", true), { columns: [], align: [], header: false, cells: [], lines: [] });
});

test("delimitedRecords: records or every fault, on the body line each stands on", () => {
  assert.deepEqual(delimitedRecords(["k,v", "", "a,1"], "csv"), { records: [{ k: "a", v: "1" }] });
  assert.deepEqual(delimitedRecords([], "tsv"), { records: [] });
  assert.deepEqual(delimitedRecords(["k\tv"], "tsv"), { records: [] });
  const bad = delimitedRecords(["", "k,k,k", "1,2,3", "1", "", "1,2"], "csv");
  assert.deepEqual(bad.faults.map((f) => f.line), [1, 3, 5]);
  assert.match(bad.faults[0].message, /names the column "k" twice/);
  assert.match(bad.faults[1].message, /row 2 has 1 cell for a header of 3/);
  assert.match(bad.faults[2].message, /row 3 has 2 cells for a header of 3/);
});

test("delimitedLines writes a csv value back, and says what is not one", () => {
  assert.deepEqual(delimitedLines([{ a: "1", b: "x" }, { a: "2", b: "" }], "csv"), ["a,b", "1,x", "2,"]);
  assert.deepEqual(delimitedLines([{ a: "1", b: "x" }], "tsv"), ["a\tb", "1\tx"]);
  // A record that lacks a key of the first one's has an empty field there.
  assert.deepEqual(delimitedLines([{ a: "1", b: "x" }, { a: "2" }], "csv"), ["a,b", "1,x", "2,"]);
  assert.deepEqual(delimitedLines([], "csv"), []);
  for (const not of [{ a: 1 }, "text", null, [1, 2], [null], [["a"]]]) assert.equal(delimitedLines(not, "csv"), null, JSON.stringify(not));
});

test("a record's keys are read in written order through escapes and nesting", () => {
  // A key with an escaped quote, a string value holding `{`, `"` and `:`, and
  // a nested map whose own index-like keys are not the record's.
  const src = '=== data {#d}\n[{"a\\"b": "{\\"9\\": 1}", "10": {"0": 1, "x": [{"7": 1}]}, "9": 3}, {"9": 4, "1": 5}]\n===\n\n=== view {#v src=#d}\n===\n';
  const doc = parse(src);
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.children[1].table.columns, ['a"b', "10", "9", "1"]);
  assert.deepEqual(doc.children[1].table.rows.map((r) => r.map((c) => c.text)), [['{"9": 1}', '{"0":1,"x":[{"7":1}]}', "3", ""], ["", "", "4", "5"]]);
  assert.deepEqual(memberNames('{"z": {"a": 1}, "0": [{"b": 2}]}', 0), [["z", "0"]]);
  assert.deepEqual(memberNames('[{"z": 1}, 2, [{"q": 1}], {"0": {"k": 1}}]', 1), [["z"], ["0"]]);
  assert.deepEqual(memberNames("[1, 2]", 1), []);
  // yaml records keep their written order too.
  const y = parse("=== data {#d format=yaml}\n- name: a\n  2024: 5\n  2023: 4\n===\n\n=== view {#v src=#d}\n===\n");
  assert.deepEqual(y.children[1].table.columns, ["name", "2024", "2023"]);
  // Only a map that holds an index-like key needs its order noted.
  const plain = { b: 1, a: 2 };
  noteKeys(plain, ["b", "a"]);
  assert.deepEqual(writtenKeys(plain), ["b", "a"]);
  assert.equal(isIndexKey("2024") && isIndexKey("0") && !isIndexKey("007") && !isIndexKey("1e3") && !isIndexKey(""), true);
  assert.equal(sortedJson({ b: [1, { z: null, a: "x" }], a: true }), '{"a":true,"b":[1,{"a":"x","z":null}]}');
});

test("a view over a data block in another document: a relation, a deferral, or no relation", () => {
  const files = {
    "ok.geml": '=== data {#d format=csv}\nk, n\na, 1\n===\n',
    "bad.geml": '=== data {#d}\n{not json\n===\n',
    "raw.geml": '=== data {#d format=toml}\na = 1\n===\n',
    "wide.geml": `=== data {#d format=jsonl}\n${Array.from({ length: 1001 }, (_, i) => `{"k${i}":1}`).join("\n")}\n===\n`,
  };
  const resolveDoc = (p) => files[p] ?? null;
  const view = (doc) => parse(`=== view {#v src=${doc}#d}\n===\n`, { resolveDoc });
  assert.deepEqual(view("ok.geml").children[0].table.rows.map((r) => r.map((c) => c.text)), [["a", "1"]]);
  assert.deepEqual(errs(view("bad.geml")).map((d) => d.code), ["view-source-not-a-relation"]);
  const raw = view("raw.geml");
  assert.equal(raw.diagnostics.length, 0);
  assert.equal(raw.children[0].table, undefined, "no value tree there: the view defers here");
  assert.deepEqual(errs(view("wide.geml")).map((d) => d.code), ["view-source-not-a-relation"]);
});

test("a chart over a record array: another document's, an unknown type, a missing one", () => {
  const resolveDoc = (p) => (p === "b.geml" ? '=== data {#m}\n{"a": 1}\n===\n\n=== data {#r format=csv}\nx, y\na, 2\n===\n' : null);
  const chart = (attrs) => parse(`=== diagram {format=geml-chart ${attrs}}\n===\n`, { resolveDoc });
  assert.deepEqual(errs(chart("data=b.geml#m type=bar x=x y=y")).map((d) => d.code), ["chart-data-not-records"]);
  assert.equal(chart("data=b.geml#r type=bar x=x y=y").diagnostics.length, 0);
  // No type, or one the chart does not know: x and y are what is checked, and the chart says the rest.
  assert.ok(errs(chart("data=b.geml#r x=x y=y")).every((d) => d.code !== "chart-data-not-records"));
  assert.ok(errs(chart("data=b.geml#r type=radar x=x y=nope")).some((d) => d.code === "chart-data-not-records"));
});

test("the page shows a csv or tsv data block as delimited text, whatever its source", () => {
  const files = { "rows.tsv": "k\tn\na\t1\n", "head.csv": "k, n\n" };
  const opts = { resolveDoc: (p) => files[p] ?? null, docExists: (p) => p in files };
  const doc = parse('=== data {#t src=rows.tsv}\n===\n\n=== data {#h src=head.csv}\n===\n\n=== data {#i format=csv}\nk, n\na, 1\n===\n\n=== data {#r src="https://example.com/feed"}\n===\n', opts);
  assert.equal(doc.diagnostics.length, 0);
  const html = renderHtml(doc);
  assert.match(html, /<figure id="t"><pre class="data-src" data-format="tsv">k\tn\na\t1<\/pre>/);
  assert.match(html, /<figure id="h"><pre class="data-src" data-format="csv"><\/pre>/, "a file with only a header has no record to show");
  assert.match(html, /<figure id="i"><pre class="data-src" data-format="csv">k, n\na, 1<\/pre>/, "an inline body is shown as written");
  assert.match(html, /<figure id="r"><p class="table-note">external data/);
  const { md } = gemlToMd(doc);
  assert.match(md, /```json\n\[\n  \{\n    "k": "a"/, "with no format= written, the Markdown export names the value's own serialization");
  const declared = parse("=== data {#t src=rows.tsv format=tsv}\n===\n\n=== data {#h src=head.csv format=csv}\n===\n", opts);
  assert.match(gemlToMd(declared).md, /```tsv\nk\tn\na\t1\n```[\s\S]*```csv\n```/);
  // The other line-shaped format beside them: a jsonl file goes back one compact value per line.
  const log = parse("=== data {#l src=log.jsonl format=jsonl}\n===\n", { resolveDoc: (p) => (p === "log.jsonl" ? '{"a": 1}\n{"a": 2}\n' : null) });
  assert.match(gemlToMd(log).md, /```jsonl\n\{"a":1\}\n\{"a":2\}\n```/);
});

console.log(`\n${passed} test(s) passed.`);
