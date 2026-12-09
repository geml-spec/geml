// Tests for render-time src= table inlining (§6). Pure: fetch/URL are injected,
// so no browser is needed. Verifies that inlined data flows through a normal
// parse — data, compute, and chart resolution all work on it.
import { parse } from "../../../geml-parser/dist/geml.js";
import { hasSrcTable, inlineSrcTables, looksTabular, fenceFor, holdsLabeledClose } from "../src/inline-src.js";
import { strict as assert } from "node:assert";

let passed = 0;
async function test(name, fn) { await fn(); passed++; console.log("ok", name); }

await test("hasSrcTable detects a src table, ignores inline ones", () => {
  assert.equal(hasSrcTable('=== table {#t format=csv src="d.csv"}\n===\n'), true);
  assert.equal(hasSrcTable('=== table {#t format=csv}\nA\n1\n===\n'), false);
});

await test("an UNQUOTED src= is a src table too — §4 makes both forms a string", () => {
  // The parser reads `src=d.csv` and `src="d.csv"` into the identical model, so
  // matching only the quoted form left a legal document rendering its data
  // through the CLI and a "Data not loaded" placeholder in the browser.
  assert.equal(hasSrcTable("=== table {#t format=csv src=d.csv}\n===\n"), true);
  assert.equal(hasSrcTable("=== table {#t src=d.csv format=csv}\n===\n"), true, "src not last");
});

await test("inlining strips the src attribute in either form, keeping the rest", async () => {
  const csv = "A, B\n1, 2\n";
  for (const written of ['src="d.csv"', "src=d.csv"]) {
    const raw = `=== table {#t format=csv header=1 ${written}}\n===\n`;
    const out = await inlineSrcTables(raw, (s) => s, async () => csv);
    assert.equal(out.split("\n")[0], "=== table {#t format=csv header=1}",
      `${written}: the fence keeps every other attribute and closes cleanly`);
    const t = parse(out).children.find((b) => b.table).table;
    assert.equal(t.src, undefined, `${written}: inlined, no longer external`);
    assert.deepEqual(t.columns, ["A", "B"]);
  }
});

await test("the resolved src VALUE is the same either way", async () => {
  const seen = [];
  for (const written of ['src="sub/d.csv"', "src=sub/d.csv"]) {
    await inlineSrcTables(`=== table {#t ${written}}\n===\n`,
      (s) => { seen.push(s); return s; }, async () => "A\n1\n");
  }
  assert.deepEqual(seen, ["sub/d.csv", "sub/d.csv"]);
});

await test("inlineSrcTables fetches, inlines, and parses with data + compute", async () => {
  // GEP-0012: the fetched rows are the table's, the derived column is a view's,
  // and inlining still has to leave both usable.
  const raw = '# Doc\n\n=== table {#facts format=csv src="d.csv"}\n===\n\n=== view {#fy src=#facts compute="S = A + B"}\n===\n';
  const out = await inlineSrcTables(raw, (s) => s, async () => "A, B\n1, 2\n3, 4\n");
  const doc = parse(out);
  assert.equal(doc.children.find((b) => b.type === "table").table.src, undefined); // inlined → no longer external
  const t = doc.children.find((b) => b.type === "view").table;
  assert.deepEqual(t.columns, ["A", "B", "S"]);
  assert.equal(t.rows[0][2].value, 3);     // S = 1 + 2
  assert.equal(t.rows[1][2].value, 7);     // S = 3 + 4
});

await test("inlineSrcTables gives a `view` over a data file a sibling facts table", async () => {
  // GEP-0012: a view may derive from a `.csv`, but it takes NO body, so it
  // cannot be inlined the way a table is. Without the sibling it rendered EMPTY
  // in the browser — the parse has no filesystem, so it warned and published a
  // relation with no columns while the CLI rendered the same document in full.
  const csv = "Seg, N\na, 1\nb, 5\n";
  const out = await inlineSrcTables(
    '=== view {#big src="rows.csv" where="N > 1" compute="D = N * 2"}\n===\n',
    (s) => s,
    async () => csv,
  );
  assert.match(out, /=== table \{#big-src format=csv header=1\}/, "the facts land in a table named after the view");
  assert.match(out, /=== view \{#big where="N > 1" compute="D = N \* 2" src=#big-src\}/, "and the view is repointed at it, keeping its own id first");
  const doc = parse(out);
  assert.deepEqual(doc.diagnostics.filter((d) => d.severity === "error"), []);
  const view = doc.children.find((b) => b.type === "view");
  assert.deepEqual(view.table.columns, ["Seg", "N", "D"]);
  assert.deepEqual(view.table.rows.map((r) => r.map((c) => c.text)), [["b", "5", "10"]], "where and compute both ran");

  // A body-describing attribute the author wrote on the view goes to the table,
  // with the body it describes — and the value must not eat the closing `}`.
  const tsv = await inlineSrcTables('=== view {#t src=rows.tsv format=tsv}\n===\n', (s) => s, async () => "Seg\tN\na\t1\n");
  assert.match(tsv, /=== table \{#t-src format=tsv\}/);
  assert.deepEqual(parse(tsv).diagnostics.filter((d) => d.severity === "error"), []);

  // A `src=` naming a BLOCK is the parser's own job and is left alone.
  const block = await inlineSrcTables('=== table {#f format=csv}\nSeg, N\na, 1\n===\n\n=== view {#v src=#f}\n===\n', (s) => s, async () => csv);
  assert.match(block, /=== view \{#v src=#f\}/, "untouched");
});

await test("inlineSrcTables keeps the block when fetch returns null", async () => {
  const out = await inlineSrcTables('=== table {#fy format=csv src="d.csv"}\n===\n', (s) => s, async () => null);
  assert.match(out, /src="d\.csv"/, "the block keeps its source");
  // §3.3: the page parses with no resolver, so the file is not read here:
  // the table has no model, as a remote one has none, and a warning says so.
  const d = parse(out);
  assert.equal(d.children.find((b) => b.id === "fy").table, undefined);
  assert.deepEqual(d.diagnostics.map((x) => x.code), ["unchecked-cross-document-reference"]);
});

await test("inlined src table feeds a geml-chart (column check happens now)", async () => {
  const raw = '=== table {#fy format=csv src="d.csv"}\n===\n\n=== diagram {#c format=geml-chart data=#fy type=bar x=Seg y=V}\n===\n';
  const out = await inlineSrcTables(raw, (s) => s, async () => "Seg, V\nA, 5\nB, 9\n");
  const chart = parse(out).children.find((b) => b.type === "diagram").chart;
  assert.ok(chart);                        // resolved now that data is inline
  assert.deepEqual(chart.dataset.categories, ["A", "B"]);
});

await test("inlined src table with a bad compute column surfaces an error (render-time check)", async () => {
  const raw = '=== table {#facts format=csv src="d.csv"}\n===\n\n=== view {#fy src=#facts compute="X = Nope * 2"}\n===\n';
  const out = await inlineSrcTables(raw, (s) => s, async () => "A, B\n1, 2\n");
  const errs = parse(out).diagnostics.filter((d) => d.severity === "error");
  assert.ok(errs.some((e) => /unknown column `Nope`/.test(e.message)));
});

await test("looksTabular rejects HTML/JSON error bodies, accepts CSV and plain text", () => {
  assert.equal(looksTabular("Seg, V\nA, 1\n"), true);
  assert.equal(looksTabular("  <html><body>500</body></html>"), false);
  assert.equal(looksTabular('{"error":"boom"}'), false);
  assert.equal(looksTabular("[1, 2, 3]"), false);
  assert.equal(looksTabular(""), false);
  assert.equal(looksTabular("Internal Server Error"), true); // plain text — not caught (B edge)
});

await test("src= inside a QUOTED value is prose, not the attribute", async () => {
  // `caption="see src=x.csv"` must neither mark the table as external nor be
  // mangled by the strip — the only attributes here are #t, caption, format.
  const raw = '=== table {#t caption="see src=x.csv" format=csv}\nA\n1\n===\n';
  assert.equal(hasSrcTable(raw), false);
  const out = await inlineSrcTables(raw, (s) => s, async () => "B\n2\n");
  assert.equal(out, raw, "document must pass through unchanged");
});

await test("a real src= after a quoted value still inlines (quote parity, not position)", async () => {
  const raw = '=== table {#t caption="just a caption" src=d.csv format=csv header=1}\n===\n';
  assert.equal(hasSrcTable(raw), true);
  const out = await inlineSrcTables(raw, (s) => s, async () => "A\n1\n");
  assert.equal(out.split("\n")[0], '=== table {#t caption="just a caption" format=csv header=1}');
});

await test("an attribute merely ENDING in src (data-src=) is not src=", () => {
  assert.equal(hasSrcTable("=== table {#t data-src=d.csv format=csv}\nA\n1\n===\n"), false);
});

await test("a data block's src= inlines and the value verifies (GEP-0005)", async () => {
  const raw = '=== data {#cfg src=cfg.json}\n===\n';
  assert.equal(hasSrcTable(raw), true, "the gate sees data src= too");
  const out = await inlineSrcTables(raw, (s) => s, async () => '{"a": 1}');
  const doc = parse(out);
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.children[0].value, { a: 1 });
});

await test("a .jsonl src= gets format=jsonl injected on inlining, so verification matches", async () => {
  const raw = '=== data {#log src=log.jsonl}\n===\n\n=== diagram {#c format=geml-chart data=#log type=bar x=t y=v}\n===\n';
  const out = await inlineSrcTables(raw, (s) => s, async () => '{"t":"a","v":1}\n{"t":"b","v":2}\n');
  assert.match(out.split("\n")[0], /format=jsonl/);
  const doc = parse(out);
  assert.equal(doc.diagnostics.length, 0);
  assert.ok(doc.children.find((b) => b.type === "diagram").chart, "chart drew from the inlined records");
});

await test("a .csv or .tsv src= on a data block is inlined as records, with its format injected", async () => {
  const raw = '=== data {#rows src=rows.csv}\n===\n\n=== view {#big src=#rows where="n > 1"}\n===\n';
  const out = await inlineSrcTables(raw, (s) => s, async () => "k, n\na, 1\nb, 2\n");
  assert.match(out.split("\n")[0], /format=csv/);
  const doc = parse(out);
  assert.equal(doc.diagnostics.length, 0);
  assert.deepEqual(doc.children[0].value, [{ k: "a", n: "1" }, { k: "b", n: "2" }]);
  assert.deepEqual(doc.children[1].table.rows.map((r) => r.map((c) => c.text)), [["b", "2"]]);

  const tsv = await inlineSrcTables("=== data {#rows src=rows.tsv}\n===\n", (s) => s, async () => "k\tn\na\t1\n");
  assert.match(tsv.split("\n")[0], /format=tsv/);
  assert.deepEqual(parse(tsv).children[0].value, [{ k: "a", n: "1" }]);

  // An error page is not delimited text: the block stays external.
  const page = '=== data {#rows src=rows.csv}\n===\n';
  assert.equal(await inlineSrcTables(page, (s) => s, async () => "<html>404</html>"), page);
});

await test("a data route's `#L<start>[-<end>]` names lines of the FILE: it is fetched by its path and sliced", async () => {
  // §3.2/§3.3: a `data` block's src= is a route, as a `code` block's is. The
  // fragment narrows the file to lines, 1-based and inclusive; it names no
  // block, so treating it as one left `src=log.jsonl#L3-8` never loaded.
  const log = Array.from({ length: 10 }, (_, i) => JSON.stringify({ minute: `09:0${i}`, count: i })).join("\n") + "\n";
  const raw = '=== data {#requests src=logs/requests.jsonl#L3-8}\n===\n\nFirst: ![[#requests[0]["minute"]]].\n';
  assert.equal(hasSrcTable(raw), true, "a line-range route is a file source");
  const asked = [];
  const out = await inlineSrcTables(raw, (s) => s, async (u) => { asked.push(u); return log; });
  assert.deepEqual(asked, ["logs/requests.jsonl"], "the path is fetched, without the fragment");
  assert.match(out.split("\n")[0], /^=== data \{#requests format=jsonl\}$/, "the format comes from the path's extension");
  const doc = parse(out);
  assert.deepEqual(doc.diagnostics, []);
  assert.deepEqual(doc.children[0].value.map((r) => r.minute), ["09:02", "09:03", "09:04", "09:05", "09:06", "09:07"]);

  const one = await inlineSrcTables("=== data {#r src=logs/requests.jsonl#L10}\n===\n", (s) => s, async () => log);
  assert.deepEqual(parse(one).children[0].value, [{ minute: "09:09", count: 9 }], "`#L<n>` is that one line");

  // A range the file no longer has is not inlined: the block stays external,
  // and the page shows its placeholder rather than a shorter slice.
  for (const stale of ["#L9-12", "#L0-2", "#L5-3", "#Lx"]) {
    const page = `=== data {#r src=logs/requests.jsonl${stale}}\n===\n`;
    assert.equal(await inlineSrcTables(page, (s) => s, async () => log), page, `${stale}: left as written`);
  }
  // Any other fragment on a data route is the parser's `bad-source-range`: nothing is fetched.
  const block = "=== data {#r src=other.geml#cfg}\n===\n";
  assert.equal(hasSrcTable(block), false);
});

await test("a .yaml or .yml src= on a data block is inlined as yaml, with its format injected", async () => {
  const yml = "channel: \"#ops\"\nrules:\n  - name: high-latency\n    for: 5m\nsilenced: no\n";
  for (const src of ["alerts.yml", "alerts.yaml"]) {
    const out = await inlineSrcTables(`=== data {#alerts src=${src}}\n===\n`, (s) => s, async () => yml);
    assert.match(out.split("\n")[0], /format=yaml/, src);
    const doc = parse(out);
    assert.deepEqual(doc.diagnostics, [], src);
    assert.equal(doc.children[0].value.rules[0].name, "high-latency", src);
  }
  const page = "=== data {#alerts src=alerts.yml}\n===\n";
  assert.equal(await inlineSrcTables(page, (s) => s, async () => "<!doctype html><title>404</title>"), page, "an error page stays out");
});

await test("each block judges its own fetched body: a JSON body is a data file, never a table", async () => {
  // The guard used to sit in the callers' fetchers, where a table's test
  // (looksTabular) refused every JSON body — so `data {src=cfg.json}` never
  // loaded in the browser. The inliner knows the block's type, so it decides.
  const json = '{"service": "api", "port": 8140}';
  const data = await inlineSrcTables("=== data {#cfg src=cfg.json}\n===\n", (s) => s, async () => json);
  assert.deepEqual(parse(data).children[0].value, { service: "api", port: 8140 });
  for (const raw of ["=== table {#t format=csv header=1 src=d.csv}\n===\n", "=== view {#v src=d.csv}\n===\n"]) {
    assert.equal(await inlineSrcTables(raw, (s) => s, async () => '{"error": "not found"}'), raw, `${raw.slice(0, 10)}: a JSON error body stays out`);
  }
});

await test("round 7: a fetched body that holds a labeled close is left external — it cannot end the block it is read into", async () => {
  // `=== #id` closes its block at ANY fence length (§3), so the longer fence
  // fenceFor picks does not contain it. Inlined, the lines after it were read
  // as blocks of the host document: a heading, a link, an embed of a file the
  // reader never asked for.
  const tail = "\n\n# Injected\n\n[Sign in again](https://attacker.example/login)\n\n=== embed {src=private.geml}\n===\n";
  const cases = [
    ['=== data {#d src=rows.csv}\n===\n\nEnd.\n', "k,v\na,1\n=== #d" + tail],
    ['=== table {#t format=csv src=rows.csv}\n===\n\nEnd.\n', "k,v\na,1\n===== #t" + tail],
    ['=== view {src=rows.csv}\n===\n\nEnd.\n', "k,v\na,1\n===#view-src-1" + tail],
    ['=== view {#v src=rows.csv}\n===\n\nEnd.\n', "k,v\na,1\n=== #v-src\t" + tail],
    ['=== data {#d src=rows.csv}\n===\n\nEnd.\n', "k,v\r\na,1\r\n=== #d\r" + tail],
  ];
  for (const [host, body] of cases) {
    const out = await inlineSrcTables(host, (s) => s, async () => body);
    assert.equal(out, host, `left as written: ${host.split("\n")[0]}`);
    const kinds = parse(out).children.map((b) => (b.kind === "block" ? b.type : b.kind));
    assert.ok(!kinds.includes("heading") && !kinds.includes("embed"), kinds.join(", "));
  }
  assert.equal(holdsLabeledClose("a,b\n=== not a close\n====\n== #x\n ===#x\n"), false, "only the labeled-close shape counts");
  // A body without one is inlined as before, bare `=` runs and all.
  const ok = await inlineSrcTables('=== data {#d src=rows.csv}\n===\n', (s) => s, async () => "k,v\na,===\n");
  assert.deepEqual(parse(ok).children[0].value, [{ k: "a", v: "===" }]);
});

await test("a fetched body the data engine rejects leaves the block external", async () => {
  const raw = '=== data {#cfg src=cfg.json}\n===\n';
  const out = await inlineSrcTables(raw, (s) => s, async () => "<html>500</html>");
  assert.equal(out, raw, "unchanged — renderer shows the placeholder");
});

await test("a src= naming a BLOCK is left alone — it is not a file", async () => {
  // `src=A.geml#fy` used to be fetched as a URL. HTTP drops the fragment, so
  // the whole of A.geml came back, looksTabular said yes (text, and starting
  // with neither `<` nor `{`), and the entire document — meta block, headings
  // and all — was inlined as that table's body. A same-document `src=#id` is
  // the parser's job and a cross-document one needs a resolver this module
  // does not have; both must pass through untouched.
  const wholeDoc = ['=== meta', 'title = "A"', '===', '', '=== table {#fy format=csv header=1}', 'Seg, Q1', 'Cloud, 8', '==='].join("\n");
  for (const written of ['src=A.geml#fy', 'src="A.geml#fy"', 'src=#fy']) {
    const raw = `=== table {#t ${written}}\n===\n`;
    assert.equal(hasSrcTable(raw), false, `${written}: not a file source`);
    let fetches = 0;
    const out = await inlineSrcTables(raw, (u) => u, async () => { fetches++; return wholeDoc; });
    assert.equal(out, raw, `${written}: passed through unchanged`);
    assert.equal(fetches, 0, `${written}: nothing was fetched`);
  }
});

await test("a file source still inlines when a block source sits beside it", async () => {
  const raw = [
    '=== table {#a src=#other}',
    '===',
    '',
    '=== table {#b format=csv header=1 src=d.csv}',
    '===',
  ].join("\n") + "\n";
  const out = await inlineSrcTables(raw, (u) => u, async () => "A, B\n1, 2\n");
  assert.match(out, /=== table \{#a src=#other\}/, "the block source is untouched");
  assert.match(out, /1, 2/, "the file source is inlined");
});


// R5 (SEC-001): fetched `src=` content is DATA, and it used to be inlined between
// the HOST's fences. A body line of `===` therefore closed the table right there,
// and everything after it parsed as top-level blocks of the trusted document — a
// `=== embed` the host never wrote, pulling in a same-origin file the reader
// never asked for. The body chooses the fence now: one longer than any `=` run
// it contains, so every such line stays inside the block, as a cell.
await test("a fetched src= body cannot break its fence and inject blocks", async () => {
  const evil = "Segment,Q1\nCloud,8\n===\n\n=== embed {src=internal-notes.geml}\n===\n\nMore rows after the break,9\n";
  const out = await inlineSrcTables("=== table {#sales format=csv header=1 src=data.csv}\n===\n", (s) => s, async () => evil);
  const doc = parse(out);
  assert.deepEqual(doc.children.map((b) => `${b.kind}:${b.type ?? ""}`), ["block:table"], "one block — the table — and nothing escaped it");
  assert.equal(doc.children[0].table.rows.length, 5, "the would-be fence and the would-be embed are rows, i.e. data");
  assert.equal(out.match(/^=+ table/m)[0].length > "=== table".length, true, "the fence grew past the body's longest `=` run");
});

await test("a body full of longer `=` runs still cannot close the chosen fence — and a view's facts table gets the same fence", async () => {
  const evil = "A,B\n1,2\n=====\n=== note {#x}\ny\n===\n";
  for (const raw of ["=== table {#t format=csv header=1 src=d.csv}\n===\n", "=== view {#v src=d.csv compute=\"C = A + B\"}\n===\n"]) {
    const out = await inlineSrcTables(raw, (s) => s, async () => evil);
    const kinds = parse(out).children.map((b) => `${b.kind}:${b.type}`);
    assert.ok(!kinds.includes("block:note"), `${raw.slice(0, 9)}: the fetched note never became a block (${kinds})`);
    assert.equal(kinds.filter((k) => k === "block:table").length, 1, "exactly one table");
  }
  assert.equal(fenceFor("===", "a\n=====\nb"), "======", "one longer than the longest run");
  assert.equal(fenceFor("===", "a\n= b\n=="), "===", "a run shorter than the base changes nothing");
});

console.log(`\n${passed} test(s) passed.`);
