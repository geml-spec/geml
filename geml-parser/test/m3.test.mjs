// M3 conformance checks: tables (§6) and diagram renderer registry (§7).
// Run with `npm test` (after `npm run build`).
import { parse, addressedUnits } from "../dist/geml.js";
import { strict as assert } from "node:assert";

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok", name); }

// GEP-0012: derivation lives on `view`, so a fixture that derives is a facts
// table plus a view over it — the LAST relation is the one under test, and a
// plain table fixture still resolves to itself.
const table = (src) => {
  const relations = parse(src).children.filter((b) => b.table);
  return relations[relations.length - 1].table;
};
const errors = (d) => d.diagnostics.filter((x) => x.severity === "error");

test("visual form: header, alignment, numeric cells (§6a)", () => {
  const t = table("=== table {caption=\"c\"}\n| Plan | N |\n|------|--:|\n| Org | 1 |\n| Adoc | 2 |\n===");
  assert.deepEqual(t.columns, ["Plan", "N"]);
  assert.equal(t.header, true);
  assert.equal(t.align[1], "right");
  assert.equal(t.caption, "c");
  assert.equal(t.rows.length, 2);
  assert.equal(t.rows[0][1].value, 1);
});

test("data form: csv + per-row compute (§6b)", () => {
  const t = table("=== table {#facts format=csv}\nName, M, R\nOrg, 1, 30\nAdoc, 2, 30\n===\n\n=== view {#v src=#facts compute=\"Sub = M * R\"}\n===");
  assert.deepEqual(t.columns, ["Name", "M", "R", "Sub"]);
  assert.equal(t.rows[0][3].text, "30");
  assert.equal(t.rows[1][3].value, 60);
  assert.equal(t.rows[1][3].computed, true);
});

test("compute by column letter and aggregate (§6)", () => {
  const t = table("=== table {#facts format=csv}\nName, V\na, 10\nb, 20\n===\n\n=== view {#v src=#facts compute=\"T = sum(B)\"}\n===");
  assert.equal(t.rows[0][2].value, 30);
  assert.equal(t.rows[1][2].value, 30);
});

test("compute precedence and parentheses", () => {
  const t = table("=== table {#facts format=csv}\nA, B\n1, 2\n===\n\n=== view {#v src=#facts compute=\"X = (A + B) * 2\"}\n===");
  assert.equal(t.rows[0][2].value, 6);
});

test("compute over unknown column is an error", () => {
  const d = parse("=== table {#facts format=csv}\nA\n1\n===\n\n=== view {#v src=#facts compute=\"X = nope * 2\"}\n===");
  assert.ok(errors(d).some((e) => /unknown column/.test(e.message)));
});



test("headerless visual form uses letter columns", () => {
  const t = table("=== table\n| a | b |\n| c | d |\n===");
  assert.deepEqual(t.columns, ["A", "B"]);
  assert.equal(t.header, false);
});

test("compute: ;-separated formulas, [printf] format, ref to earlier column (§6)", () => {
  const t = table("=== table {#facts format=csv}\nSeg, Q1, Q2\nA, 1.25, 2.25\n===\n\n=== view {#v src=#facts compute=\"FY [%.1f] = Q1 + Q2; Half [%.0f] = FY / 2\"}\n===");
  assert.deepEqual(t.columns, ["Seg", "Q1", "Q2", "FY", "Half"]);
  assert.equal(t.rows[0][3].value, 3.5);
  assert.equal(t.rows[0][3].text, "3.5");
  assert.equal(t.rows[0][4].text, "2"); // 1.75 -> %.0f
});

test("compute: quoted column name with spaces (§6)", () => {
  const t = table("=== table {#facts format=csv}\nUnit Price, Qty\n3, 4\n===\n\n=== view {#v src=#facts compute=\"Tot = 'Unit Price' * Qty\"}\n===");
  assert.equal(t.rows[0][2].value, 12);
});

test("compute: default rendering drops float noise (§6)", () => {
  const t = table("=== table {#facts format=csv}\nA, B\n0.1, 0.2\n===\n\n=== view {#v src=#facts compute=\"S = A + B\"}\n===");
  assert.equal(t.rows[0][2].text, "0.3");
});

test("format: %% renders a literal percent (§6)", () => {
  const t = table("=== table {#facts format=csv}\nQ1\n12.34\n===\n\n=== view {#v src=#facts compute=\"P [%.1f%%] = Q1\"}\n===");
  assert.equal(t.rows[0][1].text, "12.3%");
});

test("summary: label + aggregate + arithmetic over aggregates (§6)", () => {
  const t = table("=== table {#facts format=csv}\nSeg, Q1, Q2\nA, 1, 2\nB, 3, 4\n===\n\n=== view {#v src=#facts compute=\"FY = Q1 + Q2\" summary=\"Seg = 'Total'; Q1 = sum(Q1); FY = sum(FY) - sum(Q1)\"}\n===");
  assert.equal(t.summary[0].text, "Total");
  assert.equal(t.summary[1].value, 4);  // sum(Q1)=1+3
  assert.equal(t.summary[3].value, 6);  // sum(FY)=3+7 minus sum(Q1)=4 -> 6
});

test("summary: a bare (non-aggregated) column reference is an error (§6)", () => {
  const d = parse("=== table {#facts format=csv}\nSeg, Q1, Q2\nA, 1, 2\n===\n\n=== view {#v src=#facts compute=\"FY = Q1 + Q2\" summary=\"FY = FY\"}\n===");
  assert.ok(errors(d).some((e) => /aggregate/.test(e.message)));
});

test("delim=: a data body splits on the named character, not the format's (§6)", () => {
  // A European CSV: `;` separates, and everything downstream of the split — the
  // header row, numeric cells, compute, summary — behaves as it does for `,`.
  const t = table('=== table {#facts format=csv delim=";"}\nSeg;Q1;Q2\nA;1;2\nB;3;4\n===\n\n=== view {#v src=#facts compute="FY = Q1 + Q2" summary="FY = sum(FY)"}\n===');
  assert.deepEqual(t.columns, ["Seg", "Q1", "Q2", "FY"]);
  assert.deepEqual(t.rows.map((r) => r[0].text), ["A", "B"]);
  assert.equal(t.rows[0][2].value, 2);
  assert.equal(t.rows[1][3].value, 7);
  assert.equal(t.summary[3].value, 10);
});

test("delim=: overrides tsv's tab too, and no delim keeps the natural one (§6)", () => {
  const over = table('=== table {format=tsv delim=";"}\nSeg;Q1\nA;1\n===');
  assert.deepEqual(over.columns, ["Seg", "Q1"]);
  const natural = table("=== table {format=tsv}\nSeg\tQ1\nA\t1\n===");
  assert.deepEqual(natural.columns, ["Seg", "Q1"]);
});

test('delim="|" splits on pipes without the visual form\'s stripping (§6)', () => {
  // The data form splits on the delimiter and nothing else: the outer pipes of
  // `| a |` are cells of their own. Only the visual form (§6a) strips them.
  const t = table('=== table {format=csv delim="|"}\nSeg|Q1\nA|1\n===');
  assert.deepEqual(t.columns, ["Seg", "Q1"]);
  assert.deepEqual(t.rows[0].map((c) => c.text), ["A", "1"]);
  const outer = table('=== table {format=csv delim="|"}\n| Seg |\n| A |\n===');
  assert.deepEqual(outer.columns, ["", "Seg", ""]);
});

test("delim= that is not exactly one character is an error, natural one used (§6)", () => {
  for (const bad of [";;", "\\t", ""]) {
    const d = parse(`=== table {format=csv delim="${bad}"}\nA,B\n1,2\n===`);
    assert.ok(
      errors(d).some((e) => e.code === "bad-table-delimiter" && /exactly one character/.test(e.message)),
      `delim="${bad}" must be a bad-table-delimiter error`,
    );
    // The table still parses, on the format's own delimiter.
    assert.deepEqual(d.children[0].table.columns, ["A", "B"], `delim="${bad}" did not fall back to \`,\``);
  }
  // `format=tsv` says so in its own terms.
  const tsv = parse('=== table {format=tsv delim=";;"}\nA\tB\n===');
  assert.ok(errors(tsv).some((e) => e.code === "bad-table-delimiter" && /a tab instead/.test(e.message)));
});

test("delim= on a table with no data format is an ignored-table-delimiter warning (§6)", () => {
  // `delim` refines the data form; it does not select it. The body is a visual
  // grid, and the warning is what tells the author `format=csv` is missing.
  const d = parse('=== table {delim=";"}\nSeg;Q1\n===');
  assert.equal(errors(d).length, 0);
  assert.ok(d.diagnostics.some((x) => x.severity === "warning" && x.code === "ignored-table-delimiter"));
  assert.deepEqual(d.children[0].table.columns, ["A"]);
});

test("a visual cell holds a pipe written `\\|`, code spans included; every other pipe separates (§6(a))", () => {
  const d = parse("=== table {#t}\n| A | B |\n|---|---|\n| `x \\| y` | a \\| b |\n| c | d \\|\n===");
  assert.deepEqual(d.diagnostics, []);
  assert.deepEqual(d.children[0].table.rows.map((r) => r.map((c) => c.text)), [["`x | y`", "a | b"], ["c", "d |"]]);
  assert.deepEqual(d.children[0].table.rows[0][0].inlines, [{ type: "code", value: "x | y" }]);
});

test("display format: only the five forms §6 lists convert, and a precision past 100 is held (§6)", () => {
  const col = (compute) => {
    const d = parse(`=== table {#t format=csv header=1}\nN\n1\n12345\n===\n\n=== view {#v src=#t compute="${compute}"}\n===\n`);
    assert.deepEqual(d.diagnostics, [], compute);
    return d.children[1].table.rows.map((r) => r[1].text);
  };
  for (const f of ["%.2E", "%.2G", "%.2F", "%f", "%e", "%g", "%.2d", "%s"]) {
    assert.deepEqual(col(`X [${f} n] = N / 3`), [`${f} n`, `${f} n`], `${f} is not one of the five, so it stays text`);
  }
  assert.deepEqual(col("X [%5d] = N / 3"), ["0", "4115"], "a width before %d is ignored");
  assert.deepEqual(col("X [%.0g] = N * 25"), ["3e+01", "3e+05"], "a precision of 0 keeps one significant digit");
  const long = col("X [%.200f] = N / 3; Y [%.200g] = N / 3; Z [%.200e] = N / 3");
  assert.equal(long[0].split(".")[1].length, 100, "toFixed takes at most 100 digits; a longer precision is held there, never thrown");
});

test("a whitespace-only cell is empty, and a long whitespace run trims in linear time (§6)", () => {
  const d = parse("=== table {format=csv header=1}\nA,B\n   ,x\n===");
  assert.deepEqual(d.children[0].table.rows[0].map((c) => c.text), ["", "x"]);
  const run = " ".repeat(200_000);
  const t0 = Date.now();
  parse(`=== table {format=csv header=1}\nA,B\n${run}x${run}y${run},z\n===`);
  assert.ok(Date.now() - t0 < 3000, "trimming a cell must not backtrack over its inner whitespace");
});

test("a row wider or narrower than the table is cut or padded, and says so (§6)", () => {
  const d = parse("=== table {format=csv header=1}\nA, B\n1, 2, 3, 4\n5\n6, 7\n===");
  assert.deepEqual(d.children[0].table.rows.map((r) => r.map((c) => c.text)), [["1", "2"], ["5", ""], ["6", "7"]]);
  assert.deepEqual(d.diagnostics.map((x) => [x.code, x.severity, x.message]), [
    ["ragged-table-row", "warning", "table body row 1 has 4 cells for 2 columns; the extra 2 cells are dropped"],
    ["ragged-table-row", "warning", "table body row 2 has 1 cell for 2 columns; the missing cell is empty"],
  ]);
  const one = parse("=== table {format=csv header=1}\nA\n1, 2\n===");
  assert.match(one.diagnostics[0].message, /2 cells for 1 column; the extra cell is dropped$/);
});

test("delim= is a registered attribute on table and diagram (no unknown-attribute)", () => {
  for (const src of [
    '=== table {format=csv delim=";"}\nA;B\n===',
    '=== diagram {format=geml-chart data="d.csv" delim=";" type=bar x=A y=B}\n===',
  ]) {
    assert.equal(
      parse(src).diagnostics.filter((x) => x.code === "unknown-attribute").length, 0,
      `\`delim\` warned as unknown in: ${src}`,
    );
  }
});

test("unknown diagram format warns, known one is clean (§7)", () => {
  assert.ok(parse("=== diagram {format=bogus}\nx\n===").diagnostics.some((x) => x.severity === "warning"));
  assert.equal(parse("=== diagram {format=mermaid}\ngraph LR\n===").diagnostics.length, 0);
});

test("table src= with no resolver is not read: no model, and a warning that says so (§3.3, §6)", () => {
  // As a remote source: whether the file holds a table depends on the run, so
  // the block has no model — not an empty one — and what reads it defers.
  const d = parse('=== table {#fy format=csv src="data/fy.csv"}\n===\n\nSee [[#fy[1]["a"]]].\n');
  assert.equal(d.children[0].table, undefined);
  assert.deepEqual(d.diagnostics.map((x) => x.code), ["unchecked-cross-document-reference"]);
  // With a resolver it is read, and the model names its source.
  const t = parse('=== table {#fy format=csv src="data/fy.csv"}\n===', { resolveDoc: () => "a,b\n1,2\n" }).children[0].table;
  assert.equal(t.src, "data/fy.csv");
  assert.deepEqual(t.columns, ["a", "b"]);
});

test("table with both src and an inline body is an error (§6)", () => {
  const d = parse('=== table {#fy format=csv src="f.csv"}\nA, B\n1, 2\n===');
  assert.ok(errors(d).some((e) => /both `src` and an inline body/.test(e.message)));
});

test("geml-chart over a table whose data did not arrive defers to render time (§6)", () => {
  // No document resolver here, so `f.csv` cannot be loaded and the model stays
  // empty. The chart must defer rather than report column errors against nothing.
  // The condition is whether the data is present — a resolvable local source IS
  // loaded at build time and its chart builds then (see table-src.test.mjs).
  const d = parse('=== table {#fy format=csv src="f.csv"}\n===\n\n=== diagram {#c format=geml-chart data=#fy type=bar x=Segment y=FY}\n===\n');
  assert.equal(errors(d).length, 0);
  const chart = d.children.find((b) => b.type === "diagram");
  assert.equal(chart.chart, undefined);
});

console.log(`\n${passed} test(s) passed.`);

// --- a table that borrows its rows through `src=#id` (§6) ----------------
// It inherits the source's TUPLES and the columns the source computes, never
// the source's `summary=` row, and it applies its own formulas. Sharing the
// source's finished model did all three wrongly, and silently: the borrowing
// table's `compute=`/`summary=` parsed, `check` was clean, and the render
// dropped them.

// GEP-0012: borrowing a block's output is a `view`'s, so the chain is now
// facts -> #src (derives) -> #view (borrows and derives again). The three
// properties under test are unchanged, and they are the reason the chain has
// three links: tuples and computed columns cross, the report row does not, and
// each link's own formulas run over what it received.
const borrowDoc = [
  "=== table {#facts format=csv header=1}",
  "Seg, Q1, Q2",
  "Cloud, 8, 10",
  "Edge, 3, 4",
  "===",
  "",
  '=== view {#src src=#facts compute="FY [%.1f] = Q1 + Q2" summary="Seg = \'Total\'; FY [%.1f] = sum(FY)"}',
  "===",
  "",
  '=== view {#view src=#src compute="Half [%.1f] = Q1 + Q2"}',
  "===",
].join("\n");

test("a borrowing table inherits the source's computed columns", () => {
  const doc = parse(borrowDoc);
  const view = doc.children[2].table;
  assert.deepEqual(view.columns.slice(0, 4), ["Seg", "Q1", "Q2", "FY"], "the source's FY came across");
  assert.equal(view.rows.length, 2);
  assert.equal(view.rows[0][3].text, "18.0", "and with the source's values");
});

test("a borrowing table does NOT inherit the source's summary row", () => {
  const doc = parse(borrowDoc);
  assert.ok(doc.children[1].table.summary, "the source has its own foot row");
  assert.equal(doc.children[2].table.summary, undefined, "an aggregate is not a tuple: it stays behind");
  assert.equal(doc.children[2].table.rows.length, 2, "and it did not arrive as a row either");
});

test("a borrowing table applies its OWN compute, and leaves the source alone", () => {
  const doc = parse(borrowDoc);
  const src = doc.children[1].table;
  const view = doc.children[2].table;
  assert.ok(view.columns.includes("Half"), "its own formula ran");
  assert.equal(view.rows[0][view.columns.indexOf("Half")].text, "18.0");
  assert.equal(view.rows[1][view.columns.indexOf("Half")].text, "7.0");
  assert.ok(!src.columns.includes("Half"), "the source's model did not move");
  assert.equal(src.rows[0].length, src.columns.length, "nor did its rows grow a cell");
});

test("a borrowing table's own summary aggregates the rows it borrowed", () => {
  const doc = parse([
    '=== table {#s2 format=csv header=1}',
    "Seg, N",
    "Cloud, 8",
    "Edge, 3",
    "===",
    "",
    '=== view {#v2 src=#s2 summary="Seg = \'Total\'; N = sum(N)"}',
    "===",
  ].join("\n"));
  const v = doc.children[1].table;
  assert.ok(v.summary, "its own foot row exists");
  assert.equal(v.summary[1].text, "11");
  assert.equal(errors(doc).length, 0);
});

// --- fence-like-line: a would-be open fence that silently became prose ---

test("bare (unbraced) attributes on a fence-like line warn instead of passing silently", () => {
  const { diagnostics } = parse('=== text {#a}\nhi\n===\n\n=== embed src=#a\n===\n');
  const w = diagnostics.filter((d) => d.code === "fence-like-line");
  assert.equal(w.length, 1, "one warning for the unbraced embed line");
  assert.equal(w[0].severity, "warning");
  assert.equal(w[0].line, 5);
  assert.match(w[0].message, /embed/);
  assert.match(w[0].message, /braced/);
});

test("fence-like-line does not fire inside a raw body, nor on a folded fence line", () => {
  const raw = parse('==== code {#ex}\n=== embed src=#a\n====\n');
  assert.equal(raw.diagnostics.filter((d) => d.code === "fence-like-line").length, 0, "raw body is verbatim");
  const folded = parse('=== table {#t format=csv header=1 \\n caption="x"}\nA,B\n1,2\n===\n');
  assert.equal(folded.diagnostics.filter((d) => d.code === "fence-like-line").length, 0, "a \-folded fence line is a fence");
});

test("fence-like-line: an unregistered type name alone is not enough (needs attribute evidence)", () => {
  const art = parse("=== decorative divider ===\n\ntext\n");
  assert.equal(art.diagnostics.filter((d) => d.code === "fence-like-line").length, 0, "unknown word: no warning");
  const known = parse("=== note this is not braced\n\ntext\n");
  assert.equal(known.diagnostics.filter((d) => d.code === "fence-like-line").length, 1, "known type: warned");
});

// --- C-01: attribute-line continuation via a trailing `\` -------------------
// A fence or heading line ending in `\` folds the following line(s) into one
// logical head before parsing (dist/geml.js scanBlocks, the folded-head arm).

test("a fence head ending in \\ folds the next line into its attributes (C-01)", () => {
  const d = parse('=== note {#a \\\ncaption="Hello"}\nbody\n===\n');
  assert.equal(errors(d).length, 0, JSON.stringify(d.diagnostics));
  assert.equal(d.children[0].id, "a");
  assert.equal(d.children[0].attrs.caption, "Hello");
});

test("C-01 folding continues over several \\-terminated lines, then stops", () => {
  const d = parse('=== note {#a \\\ncaption="x" \\\n.cls}\nbody\n===\n');
  assert.equal(errors(d).length, 0);
  assert.equal(d.children[0].attrs.caption, "x");
  assert.deepEqual(d.children[0].classes, ["cls"]);
});

// C-01 has to hold for the ADDRESSING scan as well, not just the parse.
// It did not: `parse` folded and `collectSpans` did not, so the spec's own §6
// example checked clean while `geml get '#fy25'` answered "no block with id".
// A block the parser sees and the addresser cannot reach is the two halves of
// the format disagreeing about what the document contains.
const addressed = (src) => addressedUnits(src).map((a) => a.unit);

test("C-01: parse and addressedUnits agree — a folded fence is still addressable", () => {
  const src = '=== meta\ntitle = "x"\n===\n\n=== table {#fy25 format=csv \\\n           header=1}\na,b\n1,2\n===\n';
  assert.equal(parse(src).children[1].type, "table", "parser sees a table");
  const u = addressed(src).find((x) => x.id === "fy25");
  assert.notEqual(u, undefined, "the addresser must see it too");
  assert.equal(u.kind, "block");
  assert.equal(u.type, "table");
});

test("C-01: a folded fence's span covers the whole block, opening lines included", () => {
  const src = '=== table {#t format=csv \\\n           header=1}\na,b\n1,2\n===\n';
  const u = addressed(src).find((x) => x.id === "t");
  // 0-based [start, end): the 2-line head, 2 body rows, the close fence.
  assert.deepEqual([u.span.start, u.span.end], [0, 5]);
});

test("C-01: a folded fence inside a section is skipped whole, so the section still ends right", () => {
  // Without folding, sectionEnd starts scanning INSIDE the head and can read a
  // stray line as a boundary or a close.
  const src = '# One {#one}\n\n=== table {#t format=csv \\\n           header=1}\na\n1\n===\n\n# Two {#two}\n\ntail\n';
  const one = addressed(src).find((x) => x.id === "one");
  const two = addressed(src).find((x) => x.id === "two");
  assert.notEqual(two, undefined, "the second heading must still be found");
  assert.equal(one.span.end, two.span.start, "#one must end exactly where #two begins");
});

test("C-01: a folded `=== meta` head is still read as meta (profile vocabulary depends on it)", () => {
  const src = '=== meta \\\n   {}\nprofile = "geml-style/v1"\n===\n\n=== style-rule {#r match="table"}\n===\n';
  const d = parse(src);
  assert.equal(d.diagnostics.filter((x) => x.severity === "warning" && x.code === "unknown-block-type").length, 0,
    JSON.stringify(d.diagnostics));
});

test("a heading line ending in \\ folds too, so its attributes may wrap (C-01)", () => {
  const d = parse("# Title \\\n{#tid}\n\npara\n");
  assert.equal(errors(d).length, 0);
  assert.equal(d.children[0].id, "tid");
  assert.equal(d.children[0].text, "Title");
});

// --- glued fences: the whitespace after the `=` run is optional -------------
//
// §3's grammar is `=== <type> <attrs>?` and never required whitespace between
// the run and the type; the parser demanded it anyway, so `===note {#a}` became
// prose and `===#n1` stopped closing. Both spellings are the same language now.
// Keeping a literal fence-like line is `\===` (§9's block escape), which is what
// the space was wrongly standing in for — and unlike the space it works for
// every spelling.

test("a glued OPEN fence parses exactly like its spaced twin", () => {
  for (const src of ["===note {#a}\nbody\n===\n", "=== note {#a}\nbody\n===\n",
                     "===note{#a}\nbody\n===\n", "=== note{#a}\nbody\n===\n"]) {
    const d = parse(src);
    assert.deepEqual(d.diagnostics, [], src);
    assert.equal(d.children[0].kind, "block", src);
    assert.equal(d.children[0].type, "note", src);
    assert.equal(d.children[0].id, "a", src);
  }
});

test("a glued LABELED CLOSE closes its block", () => {
  const d = parse("=== note {#n1}\nbody\n===#n1\n");
  assert.deepEqual(d.diagnostics, []);
  assert.equal(errors(d).filter((x) => x.code === "unterminated-block").length, 0);
});

test("a glued fence nests inside a flow body, as the spaced one always did", () => {
  const d = parse("==== text {#outer}\nbefore\n===note {#inner}\nnested\n===\nafter\n====\n");
  assert.deepEqual(d.diagnostics, []);
  assert.equal(d.children[0].id, "outer");
});

test("`\\===` still keeps a fence-like line literal, glued or spaced", () => {
  for (const line of ["\\===note {#inner}", "\\=== note {#inner}"]) {
    const d = parse(`==== text {#outer}\nbefore\n${line}\nafter\n====\n`);
    assert.deepEqual(d.diagnostics, [], line);
    assert.equal(d.children.length, 1, line);        // nothing nested out of it
  }
});

test("a `=` run glued to something that cannot start a type name is still prose", () => {
  // A type name starts with a letter (§3). `===9foo` is no more a fence than
  // `=== 9foo` is, and neither is diagnosed — the two spellings agree.
  for (const src of ["# T {#t}\n\n===9foo\n", "# T {#t}\n\n=== 9foo\n",
                     "# T {#t}\n\n===> next step\n"]) {
    assert.deepEqual(parse(src).diagnostics, [], src);
    assert.equal(parse(src).children.filter((c) => c.kind !== "heading").length, 1, src);
  }
});

// --- heading-attrs-trailing-text: an attribute object that is not last -------

test("text after a heading's attribute object warns and names both ids", () => {
  const d = parse("# Title {#top}aaa\n");
  const w = d.diagnostics.filter((x) => x.code === "heading-attrs-trailing-text");
  assert.equal(w.length, 1, JSON.stringify(d.diagnostics));
  assert.equal(w[0].severity, "warning");
  assert.equal(w[0].line, 1);
  assert.match(w[0].message, /#top/);            // the id the author wrote
  assert.match(w[0].message, /#title-topaaa/);   // the id the heading really has
  assert.equal(d.children[0].id, "title-topaaa");
});

test("heading-attrs-trailing-text: spaced trailing text counts, and a non-id object is reported too", () => {
  const spaced = parse("## Sec {#s} and more\n");
  assert.equal(spaced.diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 1);
  const kv = parse("## Sec {hidden=true} trailing\n");
  const w = kv.diagnostics.filter((x) => x.code === "heading-attrs-trailing-text");
  assert.equal(w.length, 1);
  assert.match(w[0].message, /dropped/);
});

test("heading-attrs-trailing-text does not fire on prose braces or a well-formed heading", () => {
  for (const src of [
    "# The {{key}} interpolation\n",   // interpolation, not an attribute object
    "## Set {a, b} notation\n",        // prose braces
    "## The {} case\n",                // empty group
    "## Title {#sec}\n",               // the correct shape
    "## Plain title\n",
    "# Title \\n{#tid}\n",            // C-01: folded, so the object IS last
  ]) {
    assert.equal(parse(src).diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 0, src);
  }
});

test("heading-attrs-trailing-text does not fire on an object QUOTED in a code span", () => {
  // A real repo doc: docs/design/specs/2026-07-30-block-transclusion-design.md
  const quoted = "# Block embed — `=== embed {src=doc.geml#id}` renders the block in place\n";
  assert.equal(parse(quoted).diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 0);
  assert.equal(parse("## Math $\{#a}$ trailing\n").diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 0);
  // An UNQUOTED object after a code span is still the real mistake.
  const real = parse("# `embed` {#top}aaa\n");
  assert.equal(real.diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 1);
});

test("heading-attrs-trailing-text still fires when the math or code span is ELSEWHERE on the line", () => {
  // The atom scan has to walk PAST an atom that does not contain the object.
  assert.equal(parse("## $x^2$ Sec {#s}aaa\n").diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 1);
  assert.equal(parse("## Sec {#s}aaa $x^2$\n").diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length, 1);
});

test("heading-attrs-trailing-text: the atom scan survives escapes and unclosed runs", () => {
  const fires = (src) => parse(src).diagnostics.filter((x) => x.code === "heading-attrs-trailing-text").length;
  const BS = String.fromCharCode(92);   // one literal backslash, no source escapes
  assert.equal(fires(`## Sec ${BS}$x {#s}aaa\n`), 1, "an escaped char opens nothing");
  assert.equal(fires("## `unclosed {#s}aaa\n"), 1, "an unclosed code run is literal, not an atom");
  assert.equal(fires("## $unclosed {#s}aaa\n"), 1, "an unclosed math run likewise");
  assert.equal(fires("## Sec } trailing\n"), 0, "a `}` with no `{` before it is not an object");
});

test("heading-attrs-trailing-text clips a long object quoted back at the author", () => {
  const long = "#" + "s".repeat(60);
  const w = parse(`## Sec {${long}}aaa\n`).diagnostics.filter((x) => x.code === "heading-attrs-trailing-text");
  assert.equal(w.length, 1);
  assert.match(w[0].message, /…/, "the quoted object is clipped");
  assert.ok(w[0].message.length < 400, "the message stays readable in a terminal");
});

// --- A: an object the line ends with `}` but never pairs up ------------------
// `# T {#top}aaa}` defeated the first version of this check: it looked at the
// LAST `}`, which here pairs with nothing, so the object that lost the id (one
// `}` to the left) went unseen and `check` was green with two ids gone.

test("heading-attrs-trailing-text fires when a stray `}` ends the line", () => {
  const fires = (src) => parse(src).diagnostics.filter((x) => x.code === "heading-attrs-trailing-text");
  for (const src of ["## T {#a}x}\n", "## T {#a}}\n", "## T {#a}x}}\n"]) {
    const w = fires(src);
    assert.equal(w.length, 1, src + " -> " + JSON.stringify(parse(src).diagnostics));
    assert.match(w[0].message, /#a/, "names the id the author wrote");
  }
  assert.equal(fires("## T {#a}{#b}\n").length, 0, "two objects: the LAST one is the attributes (§4), nothing lost silently");
});

test("heading-attrs-unclosed fires on an object with no closing brace", () => {
  const w = parse("## T {#a\n").diagnostics.filter((x) => x.code === "heading-attrs-unclosed");
  assert.equal(w.length, 1);
  assert.equal(w[0].severity, "warning");
  assert.match(w[0].message, /#a/);
  assert.match(w[0].message, /#t-a/, "names the derived id it fell back to");
  for (const quiet of ["## Set { for x in y\n", "## T #a}\n", "## T {a\n", "## Title {#sec}\n"]) {
    assert.equal(parse(quiet).diagnostics.filter((x) => x.code === "heading-attrs-unclosed").length, 0, quiet);
  }
});

// --- B: an UNREGISTERED type name with attribute evidence -------------------
// `=== aaa}` used to be completely silent while `=== note}` warned, and
// `=== aaa` (no brace) warns as unknown-block-type — so one stray `}` bought
// total silence for the whole line.

test("fence-like-line fires on an unregistered type name carrying attribute evidence", () => {
  for (const line of ["=== aaa}", "=== aaa {", "=== aaa {#a}x", "=== aaa src=#a"]) {
    const d = parse("# T {#t}\n\n" + line + "\nbody\n===\n");
    const w = d.diagnostics.filter((x) => x.code === "fence-like-line");
    assert.equal(w.length, 1, line + " -> " + JSON.stringify(d.diagnostics));
    assert.equal(w[0].line, 3);
  }
});

test("fence-like-line stays quiet on `=` art, which carries no attribute evidence", () => {
  for (const line of ["=== decorative divider ===", "===== 表格 =====", "=== two words here"]) {
    const d = parse("# T {#t}\n\n" + line + "\nbody\n===\n");
    assert.equal(d.diagnostics.filter((x) => x.code === "fence-like-line").length, 0, line);
  }
});

// --- fence-like-line: the cause decides the message ------------------------
// `=== code {` is a habit, not a slip (brace opened, meant to close later), and
// "attributes must be braced" told its author to do what they had just done.

test("fence-like-line names the cause: unclosed object, trailing text, stray `}`, no braces", () => {
  const msg = (line) => {
    const w = parse("# T {#t}\n\n" + line + "\nbody\n===\n").diagnostics.filter((x) => x.code === "fence-like-line");
    assert.equal(w.length, 1, line);
    return w[0].message;
  };
  for (const line of ["=== code {", "=== code {lang=js", "=== note {#a"]) {
    assert.match(msg(line), /never closed by/, line);
    assert.match(msg(line), /fold the object/, line + " points at the `\` continuation");
  }
  assert.match(msg("=== aaa {#a}x"), /text follows its attribute object/);
  assert.match(msg("=== aaa}"), /pairs with no/);
  assert.match(msg("=== embed src=#a"), /attributes must be braced/);
});

// --- 成对的 ``` 遮住栅栏扫描（区内一切仍是散文，不是新的块类型） ---------

const ids = (d) => d.children.filter((b) => b.id).map((b) => b.id);
const tick = "`".repeat(3);

test("成对的 ``` 之间，栅栏行不开块 —— 区内维持散文", () => {
  const d = parse(`=== meta\ntitle = "t"\n===\n\n${tick}\n==== field {#legal-name label="x"}\n====\n${tick}\n`);
  assert.equal(ids(d).includes("legal-name"), false, "示例块不该活过来：" + JSON.stringify(ids(d)));
  assert.equal(d.diagnostics.filter((x) => x.severity === "error").length, 0);
});

test("落单的 ``` 什么都不遮 —— 一个孤立反引号不该吞掉后面整篇", () => {
  const d = parse(`${tick}\n\n=== note {#a}\nhi\n===\n\n=== note {#b}\nho\n===\n`);
  assert.deepEqual(ids(d), ["a", "b"], "未配对时保持今天的行为");
});

test("遮蔽是按层算的：flow 体内的一对 ``` 只遮它自己那一段", () => {
  const d = parse(`==== note {#outer}\n${tick}\n=== note {#inner}\nx\n===\n${tick}\n====\n\n=== note {#after}\ny\n===\n`);
  const all = ids(d).concat(d.children.flatMap((b) => (b.children ?? []).map((c) => c.id)).filter(Boolean));
  assert.equal(all.includes("inner"), false, "被遮住的内层不该成块：" + JSON.stringify(all));
  assert.equal(all.includes("outer") && all.includes("after"), true, JSON.stringify(all));
});

test("原始体里的 ``` 不参与配对 —— code 的正文照旧逐字保留", () => {
  const d = parse(`==== code {#ex}\n${tick}\n====\n\n=== note {#a}\nhi\n===\n`);
  assert.deepEqual(ids(d), ["ex", "a"], "code 体内的反引号不该遮住后面的块");
});

test("地址层和模型层看到同一份东西 —— 被遮的块不该还寻得到址", () => {
  const src = `=== meta\ntitle = "t"\n===\n\n${tick}\n==== field {#legal-name label="x"}\n====\n${tick}\n`;
  const d = parse(src);
  const units = addressedUnits(src).map((u) => u.unit.id).filter(Boolean);
  assert.equal(ids(d).includes("legal-name"), false, "模型");
  assert.equal(units.includes("legal-name"), false, "地址层：" + JSON.stringify(units));
  // 没被遮的照旧两边都在
  const live = `=== note {#a}\nhi\n===\n`;
  assert.equal(ids(parse(live)).includes("a") && addressedUnits(live).some((u) => u.unit.id === "a"), true);
});

test("a shielded `#` line does not end a section: a shell comment inside ``` stays inside its heading's span", () => {
  // lines: 0 heading, 1 blank, 2 ```bash, 3 # comment, 4 command, 5 ```, 6 blank, 7 next heading.
  const src = `## Quick {#quick}\n\n${tick}bash\n# Build / watch\npnpm build\n${tick}\n\n## Glossary {#glossary}\nx\n`;
  const span = (id) => addressedUnits(src).find((u) => u.unit.id === id).unit.span;
  assert.deepEqual(span("quick"), { start: 0, end: 7 }, "the section runs to the next real heading");
  // the last section runs to the end of the source, its trailing empty line included.
  assert.deepEqual(span("glossary"), { start: 7, end: 10 });
  // the shielded line is not a heading either, so no unit starts there.
  assert.equal(addressedUnits(src).some((u) => u.unit.kind === "heading" && u.unit.span.start === 3), false);
});

test("a shielded fence line inside a section is not skipped as a block, so it cannot carry the section past its end", () => {
  // the `===` inside the ``` pair never opens a block, so its missing close cannot swallow `## Next`.
  const src = `## A {#a}\n\n${tick}\n=== note {#example}\n${tick}\n\n## Next {#next}\ny\n`;
  const span = (id) => addressedUnits(src).find((u) => u.unit.id === id).unit.span;
  assert.deepEqual(span("a"), { start: 0, end: 6 });
  assert.deepEqual(span("next"), { start: 6, end: 9 });
});

test("a fence-like line inside a ``` pair is literal on purpose: neither fall-through warning fires", () => {
  // §3.1: a fence-like line is kept literal by the `\` escape OR by a matched
  // ``` pair. The escape was always quiet; the shield told the author of this
  // correct example that "attributes must be braced". With and without a blank
  // line inside the pair, and for an open fence and a labeled close alike.
  const falls = (src) => parse(src).diagnostics.filter((d) => d.code === "fence-like-line" || d.code === "stray-labeled-fence");
  assert.deepEqual(falls(`# T\n\n${tick}geml\n=== note {#x}\nline\n===\n${tick}\n`), []);
  assert.deepEqual(falls(`# T\n\n${tick}geml\nintro\n\n=== note {#x}\nline\n=== #x\n${tick}\n`), []);
  assert.deepEqual(falls(`# T\n\n\\=== note {#x}\nline\n`), [], "the escape, for comparison");
});

test("outside a shield both fall-through warnings still fire", () => {
  const codes = (src) => parse(src).diagnostics.map((d) => d.code);
  assert.ok(codes(`# T\n\n=== note #x\nline\n`).includes("fence-like-line"));
  assert.ok(codes(`# T\n\n=== #x\n`).includes("stray-labeled-fence"));
  // and an UNPAIRED ``` shields nothing, so it does not silence them either
  assert.ok(codes(`# T\n\n${tick}\n=== note #x\nline\n`).includes("fence-like-line"));
});

test("§3.1: a shielded region stays flow text, so after a blank line its references are checked", () => {
  // Pinned on purpose. The shield keeps an example from becoming a DEFINITION;
  // it does not make the region code — GEML has one code block, `=== code`. A
  // pair with no blank line is one paragraph, and ```…``` is one code span in
  // it, so nothing inside is a reference. A blank line ends the paragraph (§5),
  // and what follows is ordinary flow text. Showing GEML as code is `=== code`
  // with a longer fence. Changing this is a change to §3.1, not a fix.
  const refs = (src) => parse(src).diagnostics.filter((d) => d.code === "unresolved-reference").length;
  assert.equal(refs(`# T\n\n${tick}\nsee [[#nope]]\n${tick}\n`), 0, "one paragraph: inside the code span");
  assert.equal(refs(`# T\n\n${tick}\nfirst\n\nafter a blank [[#nope]]\n${tick}\n`), 1, "two paragraphs: flow text");
  assert.equal(refs(`# T\n\n==== code\nfirst\n\nafter a blank [[#nope]]\n====\n`), 0, "the way to show it as code");
});

