// GEP 0011: coordinates — the addresses that reach INSIDE a block. A table's
// rows, cells and columns, the reserved `[summary]` row, and a `data` block's
// value tree.
//
// Two layers are pinned here, because they fail differently: the selector's
// lexis (which decides what IS a coordinate, without touching a document) and
// the projection (which decides what a coordinate ANSWERS, from the model).
// The CLI cases at the end are the contract a reader actually pastes.
import { spawnSync } from "node:child_process";
import { writeFileSync, readFileSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { parse } from "../dist/geml.js";
import { parseSelector, parseCoordPath } from "../dist/selector.js";
import { tableDelimiter } from "../dist/table.js";
import { inlineProjection, planCoordWrite, projectCoord } from "../dist/coord.js";

let passed = 0;
function test(name, fn) { fn(); passed++; console.log("ok", name); }

function run(args) {
  const r = spawnSync(process.execPath, ["dist/geml.js", ...args], { encoding: "utf8", timeout: 60_000 });
  return { code: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}
const dir = mkdtempSync(join(tmpdir(), "geml-coord-"));
const write = (name, s) => { const f = join(dir, name); writeFileSync(f, s); return f; };

const sel = (s) => parseSelector(s, () => undefined);
const block = (src, i = 0) => parse(src).children[i];

// GEP-0012 moved derivation off `table`, so the relation these coordinates
// address is a `view`: the facts are the source, `#fy` computes and reports over
// them. Every address in this suite is unchanged — a coordinate reads a model,
// and a view has one — which is the point worth pinning here.
const FY = [
  "=== table {#facts format=csv header=1}",
  "Segment, Q1, Q2",
  "Cloud, 8, 10",
  "Edge, 3, 4",
  "===",
  "",
  '=== view {#fy src=#facts compute="FY [%.1f] = Q1 + Q2" summary="Segment = \'Total\'; FY [%.1f] = sum(FY)"}',
  "===",
].join("\n");
/** The derived relation `#fy`, which is the second block of `FY`. */
const fy = () => block(FY, 1);

const INTAKE = [
  "=== data {#intake format=json}",
  '{"sections": [{"title": "Account", "fields": ["email", "plan"]}], "version": "1.2.0"}',
  "===",
].join("\n");

// --- the selector's lexis ---------------------------------------------------

test("the three token species are told apart by lexis alone", () => {
  assert.deepEqual(parseCoordPath('[2]["Q1"]'), [{ kind: "index", n: 2 }, { kind: "key", name: "Q1" }]);
  assert.deepEqual(parseCoordPath("[summary]"), [{ kind: "word", name: "summary" }]);
  assert.deepEqual(parseCoordPath('["a b"]'), [{ kind: "key", name: "a b" }], "a quoted key may hold a space");
  assert.deepEqual(parseCoordPath("[ 2 ]"), [{ kind: "index", n: 2 }], "whitespace inside a step is allowed");
});

test("a coordinate selector splits into a base and a path", () => {
  const s = sel('#fy[2]["Q1"]');
  assert.equal(s.form, "coord");
  assert.equal(s.base, "#fy");
  assert.equal(s.path.length, 2);
  assert.equal(sel("#meta[\"version\"]").base, "#meta");
});

test("what is not a coordinate falls through to the id form, never to an error", () => {
  // `[` cannot occur in a conforming id (§4), so a tail that does not lex as a
  // path was never addressing a unit inside a block: the id path reports it,
  // with the message every missing id has always produced.
  for (const s of ["#fy[", "#fy[]", "#fy[2", '#fy["a]', "#fy[2]x", "#fy[-1]"]) {
    assert.equal(sel(s).form, "id", s);
  }
  assert.equal(parseCoordPath("[2]junk"), null);
  assert.equal(sel("#fy").form, "id");
  assert.equal(sel("L27").form, "line", "a position is still a position");
});

// --- projecting onto a table ------------------------------------------------

test("a row is 1-based over BODY rows, and carries the computed columns", () => {
  const r = projectCoord(fy(), parseCoordPath("[1]"));
  assert.equal(r.ok, true);
  // A view has no body, so its row rejoins in the VISUAL form: there is no
  // delimiter of its own to quote, and inheriting the source's would pretend the
  // view holds bytes. A table's own row still rejoins the way it was written —
  // the two cases below this one pin that.
  assert.equal(r.text, "| Cloud | 8 | 10 | 18.0 |", "a derived row has no body form to quote");
  assert.equal(r.json.length, 4);
  assert.equal(r.json[3].value, 18);
});

test("a cell answers its text, a column answers every body cell", () => {
  assert.equal(projectCoord(fy(), parseCoordPath('[2]["Q1"]')).text, "3");
  assert.equal(projectCoord(fy(), parseCoordPath('["FY"]')).text, "18.0\n7.0");
  assert.equal(projectCoord(fy(), parseCoordPath('["FY"]')).json.length, 2);
});

test("[summary] is the reserved row name, and it is stable", () => {
  assert.equal(projectCoord(fy(), parseCoordPath('[summary]["FY"]')).text, "25.0");
  const noSummary = block('=== table {#t format=csv header=1}\nA, B\n1, 2\n===');
  const r = projectCoord(noSummary, parseCoordPath("[summary]"));
  assert.equal(r.ok, false);
  assert.match(r.why, /no `summary=` foot row/);
});

test("a header-less table's letters ARE its column names — one namespace", () => {
  const b = block("=== table {#t format=csv header=0}\nCloud, 8\nEdge, 3\n===");
  assert.equal(projectCoord(b, parseCoordPath('[1]["A"]')).text, "Cloud");
  assert.equal(projectCoord(b, parseCoordPath('[2]["B"]')).text, "3");
});

test("a visual grid rejoins as a visual row, a tsv body on tabs", () => {
  const vis = block("=== table {#v}\n| Plan | N |\n|------|--:|\n| Org | 1 |\n===");
  assert.equal(projectCoord(vis, parseCoordPath("[1]")).text, "| Org | 1 |");
  const tsv = block("=== table {#t format=tsv header=1}\nA\tB\n1\t2\n===");
  assert.equal(projectCoord(tsv, parseCoordPath("[1]")).text, "1\t2");
});

test("every table refusal says which part of the coordinate has no answer", () => {
  const cases = [
    ["[0]", /starts at 1/],
    ["[9]", /2 body rows/],
    ['["Nope"]', /no column `Nope`/],
    ["[bogus]", /only reserved row name/],
    ['["FY"]["x"]', /a column takes no further step/],
    ['[1]["Q1"]["x"]', /a cell takes no further step/],
    ["[1][2]", /a step names a column/],
  ];
  for (const [path, re] of cases) {
    const r = projectCoord(fy(), parseCoordPath(path));
    assert.equal(r.ok, false, path);
    assert.match(r.why, re, path);
  }
});

// --- projecting onto a value tree -------------------------------------------

test("a value tree walks by key and by index, and a string leaf stays raw", () => {
  const b = block(INTAKE);
  assert.equal(projectCoord(b, parseCoordPath('["version"]')).text, "1.2.0");
  assert.equal(projectCoord(b, parseCoordPath('["sections"][0]["fields"][1]')).text, "plan");
  const map = projectCoord(b, parseCoordPath('["sections"][0]'));
  assert.equal(map.text, '{"title":"Account","fields":["email","plan"]}');
  assert.equal(map.json.title, "Account");
});

test("a value tree refuses the wrong species, and says what it stepped into", () => {
  const b = block(INTAKE);
  for (const [path, re] of [
    ["[0]", /names a position, but what it steps into is a map/],
    ['["sections"]["x"]', /names a key, but what it steps into is a sequence/],
    ['["nope"]', /no key `nope` at the root/],
    ['["sections"][7]', /out of range: that sequence has 1 element/],
    ["[summary]", /no reserved names/],
  ]) {
    const r = projectCoord(b, parseCoordPath(path));
    assert.equal(r.ok, false, path);
    assert.match(r.why, re, path);
  }
});

test("a block with nothing addressable inside says so", () => {
  const r = projectCoord(block('=== code {#c lang=sh}\nls\n==='), parseCoordPath("[1]"));
  assert.equal(r.ok, false);
  assert.match(r.why, /carries no addressable units/);
});

// --- the CLI contract -------------------------------------------------------

const DOC = `=== meta\ntitle = "T"\n===\n\n${FY}\n\n${INTAKE}\n`;

test("geml get answers a coordinate, and --json answers the model node", () => {
  const f = write("d.geml", DOC);
  assert.equal(run(["get", f, '#fy[2]["Q1"]']).out, "3\n");
  assert.equal(run(["get", f, '#intake["version"]']).out, "1.2.0\n");
  const j = JSON.parse(run(["get", f, '#fy[1]["FY"]', "--json"]).out);
  assert.deepEqual(j, { text: "18.0", value: 18 });
});

test("a coordinate onto a missing block is still the missing-id error", () => {
  const f = write("d2.geml", DOC);
  const r = run(["get", f, '#nope[1]["Q1"]']);
  assert.equal(r.code, 1);
  assert.match(r.err, /no block with id `nope`/);
});

test("a refused coordinate exits 1 and quotes the address the reader wrote", () => {
  const f = write("d3.geml", DOC);
  const r = run(["get", f, "#fy[9]"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /`#fy\[9\]`: this table has 2 body rows/);
});

test("--head and --view are usage errors on a coordinate, not silent no-ops", () => {
  const f = write("d4.geml", DOC);
  for (const flag of ["--head", "--body", "--intro"]) {
    const r = run(["get", f, "#fy[1]", flag]);
    assert.equal(r.code, 2, flag);
    assert.match(r.err, /names part of a BLOCK/, flag);
  }
  const v = run(["get", f, "#fy[1]", "--view"]);
  assert.equal(v.code, 2);
  assert.match(v.err, /--view reads THROUGH an embed/);
});

test("a command that takes a BLOCK address refuses a coordinate outright", () => {
  // `set` understands one (below); every other command acts on a block's SPAN,
  // and resolving the base and carrying on would have meant operating on the
  // whole table while the reader had named one cell of it. Refused in
  // selectUnits, so no call site can forget.
  const f = write("d5.geml", DOC);
  const r = spawnSync(
    process.execPath,
    ["dist/geml.js", "replace", f, "Cloud", "Nimbus", "--within", "#fy[1]"],
    { encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(r.status, 2, "a usage error, not a wider edit");
  assert.match(r.stderr, /addresses a unit INSIDE a block/);
  assert.match(r.stderr, /write `#fy` for the whole block/);
  assert.equal(readFileSync(f, "utf8"), DOC, "and the document is untouched");
});

// --- writing (GEP 0011) -----------------------------------------------------

// GEP-0012: a table holds facts, so `#fy` is where the bytes are and `#derived`
// is the relation computed over them. The write cases below need both: a cell of
// a real body is writable, a computed column is not, and a view has no bytes at
// all.
const WDOC = [
  "=== table {#fy format=csv header=1}",
  "Segment, Q1, Q2",
  "Cloud, 8, 10",
  "Edge, 3, 4",
  "===",
  "",
  '=== view {#derived src=#fy compute="FY [%.1f] = Q1 + Q2"}',
  "===",
  "",
  "=== table {#v}",
  "| Plan | N |",
  "|------|--:|",
  "| Org | 1 |",
  "===",
  "",
  "=== data {#cfg format=json}",
  '{"version": "1.2.0", "retries": 1}',
  "===",
  "",
  "trailing prose that must not move.",
  "",
].join("\n");

function setCoord(name, selector, value) {
  const f = write(name, WDOC);
  const r = spawnSync(
    process.execPath,
    ["dist/geml.js", "set", f, selector, "-o", f],
    { input: value, encoding: "utf8", timeout: 60_000 },
  );
  return { code: r.status ?? 1, err: r.stderr ?? "", text: readFileSync(f, "utf8") };
}

test("a cell write changes one field and keeps the row's own spacing", () => {
  const r = setCoord("w1.geml", '#fy[2]["Q1"]', "9");
  assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^Edge, 9, 4$/m, "the delimiter's spacing survives");
  assert.match(r.text, /^Cloud, 8, 10$/m, "the row above is untouched");
  assert.match(r.text, /trailing prose that must not move\./, "and so is the rest of the document");
});

test("a visual grid's cell write rebuilds that row and no other line", () => {
  const r = setCoord("w2.geml", '#v[1]["Plan"]', "Framework");
  assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^\| Framework \| 1 \|$/m);
  assert.match(r.text, /^\|------\|--:\|$/m, "the separator row is left alone");
});

test("a cell write keeps the field's own padding — exactly what the reader trims (§6)", () => {
  // A no-break space is White_Space, so it is padding and stays; U+FEFF is not,
  // so it is the old value's first character and goes with it.
  const body = ["A,B", " x ,1", "﻿y,2"];
  const block = parse(`=== table {#t format=csv header=1}\n${body.join("\n")}\n===\n`).children[0];
  const one = planCoordWrite(block, parseCoordPath('[1]["A"]'), "q", body);
  assert.equal(one.body[1], " q ,1");
  const two = planCoordWrite(block, parseCoordPath('[2]["A"]'), "q", body);
  assert.equal(two.body[2], "q,2");
});

test("a pipe written into a visual grid goes back as `\\|`, and reads back as the value (§6(a))", () => {
  const r = setCoord("w2p.geml", '#v[1]["Plan"]', "Basic | Pro");
  assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^\| Basic \\\| Pro \| 1 \|$/m);
  const cell = parse(r.text).children.find((b) => b.id === "v").table.rows[0][0];
  assert.equal(cell.text, "Basic | Pro");
});

test("a whole row may be written as one line", () => {
  const r = setCoord("w3.geml", "#fy[1]", "Cloud, 80, 100");
  assert.equal(r.code, 0, r.err);
  assert.match(r.text, /^Cloud, 80, 100$/m);
  assert.match(r.text, /^Edge, 3, 4$/m);
});

test("a value-tree write re-serializes the body, and reads JSON as JSON", () => {
  const str = setCoord("w4.geml", '#cfg["version"]', "1.3.0");
  assert.equal(str.code, 0, str.err);
  assert.match(str.text, /"version": "1\.3\.0"/, "not valid JSON, so a string");
  const num = setCoord("w5.geml", '#cfg["retries"]', "5");
  assert.match(num.text, /"retries": 5/, "valid JSON, so a number");
  const made = setCoord("w6.geml", '#cfg["added"]', "true");
  assert.match(made.text, /"added": true/, "a key that did not exist is created");
});

test("every write refusal exits 1 and leaves the document byte-identical", () => {
  const cases = [
    // GEP-0012: a computed column and a borrowed relation are both a view's
    // now, and a view has no bytes at all — the refusal says which way out
    // there is. A table borrowing a DATA FILE still says "they arrive through
    // `src=`"; that shape lives in table-src.test.mjs.
    ['#derived[1]["FY"]', "X", /no body rows to write — edit the source relation/],
    ['#derived[1]["Q1"]', "X", /no body rows to write — edit the source relation/],
    ['#fy[1]["Segment"]', "a, b", /contains `,`, the delimiter/],
    ['#fy[summary]["Q1"]', "X", /declared in `summary=`/],
    ['#fy["Q1"]', "X", /a column is one unit per row/],
    ['#fy[9]["Q1"]', "X", /2 body rows/],
    ["#fy[1]", "one\ntwo", /a row is one line/],
  ];
  cases.forEach(([selector, value, re], i) => {
    const r = setCoord(`r${i}.geml`, selector, value);
    assert.equal(r.code, 1, `${selector}: ${r.err}`);
    assert.match(r.err, re, selector);
    assert.equal(r.text, WDOC, `${selector}: nothing was written`);
  });
});

test("--body and a coordinate are mutually exclusive, as a usage error", () => {
  const f = write("w7.geml", WDOC);
  const r = spawnSync(
    process.execPath,
    ["dist/geml.js", "set", f, "#fy[1]", "--body", "-o", f],
    { input: "X\n", encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(r.status, 2);
  assert.match(r.stderr, /names part of a BLOCK/);
  assert.equal(readFileSync(f, "utf8"), WDOC);
});

// --- `#meta`, the merged namespace (GEP 0011) -------------------------------

const MDOC = [
  "=== meta",
  'title = "First"',
  'version = "1.2.0"',
  "===",
  "",
  "# H {#h}",
  "",
  "x",
  "",
  "=== meta",
  'version = "9.9.9"',
  'owner = "ops"',
  "===",
  "",
].join("\n");

function cli(args, input) {
  const r = spawnSync(process.execPath, ["dist/geml.js", ...args], { input, encoding: "utf8", timeout: 60_000 });
  return { code: r.status ?? 1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

test("#meta reads the merged view, first definition winning (§4)", () => {
  const f = write("m1.geml", MDOC);
  assert.equal(cli(["get", f, '#meta["version"]']).out, "1.2.0\n", "the later definition is ignored");
  assert.equal(cli(["get", f, '#meta["owner"]']).out, "ops\n", "a key only the second block defines still resolves");
  const view = JSON.parse(cli(["get", f, "#meta", "--json"]).out);
  assert.deepEqual(view, { title: "First", version: "1.2.0", owner: "ops" });
  assert.match(cli(["get", f, "#meta"]).out, /^title = "First"$/m, "and bare #meta answers the view, not bytes");
});

test("a write lands on the definition in force, and a new key on the first block", () => {
  const v = write("m2.geml", MDOC);
  assert.equal(cli(["set", v, '#meta["version"]', "-o", v], "2.0.0").code, 0);
  const after = readFileSync(v, "utf8");
  assert.match(after, /title = "First"\r?\nversion = "2\.0\.0"/, "the first block owned it");
  assert.match(after, /version = "9\.9\.9"/, "the shadowed definition is left as the author wrote it");

  const o = write("m3.geml", MDOC);
  cli(["set", o, '#meta["owner"]', "-o", o], "sre");
  assert.match(readFileSync(o, "utf8"), /owner = "sre"/);
  assert.match(readFileSync(o, "utf8"), /title = "First"/, "the first block is untouched");

  const n = write("m4.geml", MDOC);
  cli(["set", n, '#meta["draft"]', "-o", n], "true");
  const created = readFileSync(n, "utf8");
  assert.match(created, /version = "1\.2\.0"\r?\ndraft = true/, "created in the first block, and true is a boolean");
});

test("`{#meta}` is an error only where it could disagree with the view", () => {
  const two = write("m5.geml", '=== meta {#meta}\ntitle = "A"\n===\n\n=== meta\nx = 1\n===\n\n# H {#h}\n\ny\n');
  const r = cli(["check", two]);
  assert.equal(r.code, 1);
  assert.match(r.err + r.out, /`#meta` is reserved/);

  const one = write("m6.geml", '=== meta {#meta}\ntitle = "A"\n===\n\n# H {#h}\n\ny\n');
  assert.equal(cli(["check", one]).code, 0, "one meta block: the id and the view mean the same thing");
});

test("the reserved id is reserved against EVERY block type, not just `meta`", () => {
  // §4 reserves the id, and the collision is between that id and the merged
  // view — so whatever type carries it collides. Only `meta` blocks were being
  // looked at, which let a `note` (or a heading) take the id in silence.
  for (const [name, body] of [
    ["m7.geml", '=== meta\na = "1"\n===\n\n=== meta\nb = "2"\n===\n\n=== note {#meta}\nmine\n===\n'],
    ["m8.geml", '=== meta\na = "1"\n===\n\n=== meta\nb = "2"\n===\n\n# H {#meta}\n\ny\n'],
  ]) {
    const r = cli(["check", write(name, body)]);
    assert.equal(r.code, 1, `${name} should be refused: ${r.out}${r.err}`);
    assert.match(r.err + r.out, /`#meta` is reserved/);
  }
  // And still legal with a single `meta` block, where the two agree.
  const ok = write("m9.geml", '=== meta\na = "1"\n===\n\n=== note {#meta}\nmine\n===\n');
  assert.equal(cli(["check", ok]).code, 0, "one meta block: no disagreement to report");
});

test("a meta coordinate takes one quoted key and nothing deeper", () => {
  const f = write("m7.geml", MDOC);
  const r = cli(["set", f, '#meta["a"]["b"]', "-o", f], "X");
  assert.equal(r.code, 1);
  assert.match(r.err, /one quoted key, and nothing deeper/);
  assert.equal(readFileSync(f, "utf8"), MDOC);
});

// --- references (GEP 0011) --------------------------------------------------

const VARS = ['=== meta', 'title = "Vars"', "===", "", "=== data {#vars format=json}", '{"version": "1.2.0"}', "===", ""].join("\n");
const RDOC = [
  "=== meta",
  'title = "Doc"',
  "===",
  "",
  "=== table {#fy format=csv header=1}",
  "Segment, Q1",
  "Cloud, 8",
  "===",
  "",
  "# H {#h}",
  "",
  'Q1 is [[#fy[1]["Q1"]]], the version is [[vars.geml#vars["version"]]], the title',
  'is [[#meta["title"]]], and projected: ![[#fy[1]["Q1"]]].',
  "",
].join("\n");

test("a coordinate reference is checked, and resolves across documents", () => {
  write("vars.geml", VARS);
  const f = write("ref.geml", RDOC);
  const r = cli(["check", "--root", dir, f]);
  assert.equal(r.code, 0, r.err + r.out);
});

test("a coordinate a reference cannot reach is a build error naming the reason", () => {
  write("vars.geml", VARS);
  for (const [anchor, re] of [
    ['#fy[9]["Q1"]', /1 body row/],
    ['#fy[1]["Nope"]', /no column `Nope`/],
    ['#nope[1]["Q1"]', /unresolved reference `#nope`/],
    ['vars.geml#vars["missing"]', /no key `missing`/],
  ]) {
    const f = write("bad.geml", RDOC.replace('#fy[1]["Q1"]]], the version', `${anchor}]], the version`));
    const r = cli(["check", "--root", dir, f]);
    assert.equal(r.code, 1, anchor);
    assert.match(r.err + r.out, re, anchor);
  }
});

// A borrowed document is loaded by a SCAN, and a scan leaves every `src=` block
// empty. So a `view` — whose whole content comes from `src=` — carried zero
// columns across a document boundary, and the numbers most worth referencing
// were the ones a reference could not reach. The same file checked clean on its
// own, which is the part that made it hard to see.
const DERIVED = [
  "=== meta",
  'title = "Derived"',
  'version = "9.9.9"',
  "===",
  "",
  "=== table {#facts format=csv header=1}",
  "Segment, Q1, Q2",
  "Cloud, 8, 10",
  "Edge, 2, 3",
  "===",
  "",
  '=== view {#fy src=#facts compute="H1 [%.0f] = Q1 + Q2" summary="Segment = \'Total\'; H1 [%.0f] = sum(H1)"}',
  "===",
  "",
].join("\n");

test("a coordinate reaches a view in ANOTHER document, and its reported row", () => {
  write("derived.geml", DERIVED);
  const f = write("usesview.geml", [
    "=== meta", 'title = "Host"', "===", "",
    "# H {#h}", "",
    'Cloud H1 is [[derived.geml#fy[1]["H1"]]] and the total is [[derived.geml#fy[summary]["H1"]]].',
    "",
  ].join("\n"));
  const r = cli(["check", "--root", dir, f]);
  assert.equal(r.code, 0, r.err + r.out);
  const md = cli([f, "--to", "md", "--root", dir]).out;
  assert.match(md, /Cloud H1 is \[18\]/, "8 + 10, computed in the borrowed document");
  assert.match(md, /total is \[23\]/, "and its summary row, not a row of its own");
});

// GEP 0011 spells `A.geml#meta["version"]` beside `#meta["version"]`, but the
// reserved id was resolved only in the same-document branch: across a boundary
// the loader looked for a BLOCK whose id is `meta` and found none.
test("`#meta` is addressable across documents, as the GEP writes it", () => {
  write("derived.geml", DERIVED);
  const f = write("usesmeta.geml", [
    "=== meta", 'title = "Host"', "===", "",
    "# H {#h}", "",
    'That document is version [[derived.geml#meta["version"]]].',
    "",
  ].join("\n"));
  assert.equal(cli(["check", "--root", dir, f]).code, 0);
  assert.match(cli([f, "--to", "md", "--root", dir]).out, /version 9\.9\.9/,
    "a merged view has no anchor, so it renders as text — the same as at home");

  const bad = write("badmeta.geml", [
    "=== meta", 'title = "Host"', "===", "", "# H {#h}", "",
    'Missing: [[derived.geml#meta["nope"]]].', "",
  ].join("\n"));
  const r = cli(["check", "--root", dir, bad]);
  assert.equal(r.code, 1);
  assert.match(r.err + r.out, /no key `nope`/, "and a missing key still fails the build");
});

test("cross-document `#meta` on a document that has none, and on one that declares the id", () => {
  // No meta block at all: the merged view is empty, so there is nothing to
  // address and the reference is unresolved rather than silently blank.
  write("nometa.geml", "# T {#t}\n\nJust prose.\n");
  const a = write("hostnometa.geml", [
    "=== meta", 'title = "Host"', "===", "", "# H {#h}", "",
    'Version: [[nometa.geml#meta["version"]]].', "",
  ].join("\n"));
  const ra = cli(["check", "--root", dir, a]);
  assert.equal(ra.code, 1);
  assert.match(ra.err + ra.out, /unresolved reference `nometa\.geml#meta`/);

  // A document may still DECLARE `{#meta}` on its single meta block: §4 says the
  // two readings agree there, and the declared block is what the id names.
  write("ownmeta.geml", ['=== meta {#meta}', 'version = "7.0.0"', "===", "", "# T {#t}", "", "Prose.", ""].join("\n"));
  const b = write("hostownmeta.geml", [
    "=== meta", 'title = "Host"', "===", "", "# H {#h}", "",
    'Version: [[ownmeta.geml#meta["version"]]].', "",
  ].join("\n"));
  assert.equal(cli(["check", "--root", dir, b]).code, 0);
  assert.match(cli([b, "--to", "md", "--root", dir]).out, /Version: \[7\.0\.0\]/,
    "a declared block IS an anchor, so the value links to it");
});

test("a coordinate reference says its value and links to the block holding it", () => {
  write("vars.geml", VARS);
  const f = write("ref2.geml", RDOC);
  const md = cli([f, "--to", "md", "--root", dir]).out;
  assert.match(md, /Q1 is \[8\]\(#fy\)/, "the value is the link text, the block is the target");
  assert.match(md, /\[1\.2\.0\]\(vars\.geml#vars\)/, "across documents too");
  assert.match(md, /the title\nis Doc,/, "`#meta` is a merged view with no anchor, so it renders as text");
  assert.match(md, /projected: 8\./, "an inline projection is the value alone");
});

test("the resolved value and base reach the model, for every renderer to read", () => {
  write("vars.geml", VARS);
  const f = write("ref3.geml", RDOC);
  const doc = JSON.parse(cli([f, "--to", "json", "--root", dir]).out);
  const found = [];
  (function walk(n) {
    if (!n || typeof n !== "object") return;
    if (n.type === "autoref" || n.type === "project") found.push(n);
    for (const k of Object.keys(n)) walk(n[k]);
  })(doc);
  const cell = found.find((n) => n.anchor === 'fy[1]["Q1"]' && n.type === "autoref");
  assert.equal(cell.value, "8");
  assert.equal(cell.base, "fy");
  const meta = found.find((n) => n.anchor === 'meta["title"]');
  assert.equal(meta.value, "Doc");
  assert.equal(meta.base, undefined, "no block, so nothing to link to");
});

// --- the write paths a first pass left uncovered -----------------------------
// Found by reading coverage rather than by reading the code: every one of these
// is a branch a reader could reach and no test did.

test("a sequence element is written by position, and out of range is refused", () => {
  const doc = '=== data {#cfg format=json}\n{"tags": ["doc", "spec"]}\n===\n\n# H {#h}\n\nx\n';
  const f = write("s1.geml", doc);
  const ok = cli(["set", f, '#cfg["tags"][1]', "-o", f], "guide");
  assert.equal(ok.code, 0, ok.err);
  assert.match(readFileSync(f, "utf8"), /"tags": \[\s*"doc",\s*"guide"\s*\]/);

  const g = write("s2.geml", doc);
  const bad = cli(["set", g, '#cfg["tags"][7]', "-o", g], "x");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /out of range: that sequence has 2 elements/);
  assert.match(bad.err, /`\[2\]` appends one, and `set` writes no further/);
  assert.equal(readFileSync(g, "utf8"), doc);
});

test("a `jsonl` body is written back one compact record per line", () => {
  const f = write("s3.geml", '=== data {#log format=jsonl}\n{"n":1}\n{"n":2}\n===\n\n# H {#h}\n\nx\n');
  const r = cli(["set", f, "#log[1][\"n\"]", "-o", f], "9");
  assert.equal(r.code, 0, r.err);
  const body = readFileSync(f, "utf8");
  assert.match(body, /^\{"n":1\}$/m, "the record it did not touch keeps its shape");
  assert.match(body, /^\{"n":9\}$/m, "and the one it did is still one line");
});

test("a `meta` block with an id of its own is written by key, like `#meta`", () => {
  const doc = '=== meta {#m}\ntitle = "A"\n===\n\n# H {#h}\n\nx\n';
  const f = write("s4.geml", doc);
  const r = cli(["set", f, '#m["title"]', "-o", f], "B");
  assert.equal(r.code, 0, r.err);
  assert.match(readFileSync(f, "utf8"), /title = "B"/);

  const g = write("s5.geml", doc);
  const deep = cli(["set", g, '#m["a"]["b"]', "-o", g], "X");
  assert.equal(deep.code, 1);
  assert.match(deep.err, /one quoted key, and nothing deeper/);
  assert.equal(readFileSync(g, "utf8"), doc);
});

test("a multi-line meta value is refused, and a new key lands before the trailing blank", () => {
  const f = write("s6.geml", '=== meta {#m}\ntitle = "A"\n\n===\n\n# H {#h}\n\nx\n');
  const bad = cli(["set", f, '#m["title"]', "-o", f], "one\ntwo\n");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /a meta value is one line/);

  const ok = cli(["set", f, '#m["owner"]', "-o", f], "ops");
  assert.equal(ok.code, 0, ok.err);
  assert.match(readFileSync(f, "utf8"), /title = "A"\r?\nowner = "ops"\r?\n\r?\n===/, "appended after the last key, not after the blank");
});

test("a coordinate onto something with no units inside says which kind it was", () => {
  const f = write("s7.geml", '# Heading {#h}\n\nprose\n\n=== code {#c lang=sh}\nls\n===\n');
  const heading = cli(["get", f, "#h[1]"]);
  assert.equal(heading.code, 1);
  assert.match(heading.err, /a coordinate addresses a unit inside a table or a `data` block/);
  const code = cli(["get", f, "#c[1]"]);
  assert.equal(code.code, 1);
  assert.match(code.err, /`code` carries no addressable units/);
});

test("the projection and the plan both refuse an empty path, and a non-block", () => {
  // Unreachable through the CLI — a selector with no `[…]` step is not a
  // coordinate at all — but these are exported functions, and a caller that
  // builds a path itself deserves the sentence rather than a crash.
  assert.match(projectCoord(fy(), []).why, /needs at least one/);
  assert.match(planCoordWrite(fy(), [], "x", []).why, /needs at least one/);
  const heading = parse("# H {#h}\n\nx\n").children[0];
  assert.match(planCoordWrite(heading, parseCoordPath("[1]"), "x", []).why, /`heading` has none/);
});

test("`#meta` merges a `meta` block nested in flow content, as interpolation does", () => {
  // The parser's own meta merge descends into flow bodies, so this one must
  // too — otherwise `{{key}}` and `#meta["key"]` would disagree about the same
  // document.
  const f = write("m8.geml", '=== note {#n}\n=== meta\nowner = "ops"\n===\nprose\n===\n\n# H {#h}\n\nx\n');
  assert.equal(cli(["get", f, '#meta["owner"]']).out, "ops\n");
});

test("an empty `meta` block contributes nothing and breaks nothing", () => {
  const f = write("m9.geml", '=== meta\n===\n\n=== meta\ntitle = "T"\n===\n\n# H {#h}\n\nx\n');
  assert.equal(cli(["get", f, '#meta["title"]']).out, "T\n");
});

test("a value-tree WRITE refuses the same wrong turns a read does", () => {
  // The write walks to the target's parent, so every step but the last has its
  // own way of being wrong — and a refusal there must leave the file alone.
  const doc = '=== data {#cfg format=json}\n{"tags": ["doc"], "version": "1.2.0", "n": 1}\n===\n\n# H {#h}\n\nx\n';
  const cases = [
    ['#cfg["nope"]["x"]', /no key `nope` at the root/],
    ['#cfg["version"]["x"]', /names a key, but what it steps into is a string/],
    ['#cfg["tags"]["x"]', /names a key, but what it steps into is a sequence/],
    ['#cfg[0]["x"]', /names a position, but what it steps into is a map/],
    ['#cfg["tags"][9]["x"]', /out of range: that sequence has 1 element/],
    ["#cfg[summary]", /a value tree has no reserved names/],
    ['#cfg["version"][0]', /names a position, but what it steps into is a string/],
    ['#cfg["tags"]["k"]', /names a key, but what it steps into is a sequence/],
  ];
  cases.forEach(([selector, re], i) => {
    const f = write(`vw${i}.geml`, doc);
    const r = cli(["set", f, selector, "-o", f], "X");
    assert.equal(r.code, 1, `${selector}: ${r.err}`);
    assert.match(r.err, re, selector);
    assert.equal(readFileSync(f, "utf8"), doc, `${selector}: untouched`);
  });
});

test("a `data` block with no value tree says WHICH reason it has none", () => {
  // `format=` is declared, never sniffed (GEP-0005). This processor parses
  // `json` (the default), `jsonl` and `yaml`; `toml` is a reserved name it has
  // no engine for, and an unknown format is kept raw too — so those two have no
  // value tree at all, and "no addressable units" would hide which case a
  // reader is in.
  const reserved = projectCoord(block('=== data {#y format=toml}\na = 1\n==='), parseCoordPath('["a"]'));
  assert.equal(reserved.ok, false);
  assert.match(reserved.why, /declares `format=toml`, which this processor keeps raw/);

  const broken = projectCoord(block('=== data {#b format=json}\n{not json\n==='), parseCoordPath('["a"]'));
  assert.equal(broken.ok, false);
  assert.match(broken.why, /did not parse as `json`/);

  // A yaml body has a value tree like any other, so coordinates walk it.
  const cfg = block("=== data {#cfg format=yaml}\nlimits:\n  rows: 100\n===");
  assert.equal(projectCoord(cfg, parseCoordPath('["limits"]["rows"]')).text, "100");

  // A jsonl body is always a SEQUENCE, so its first step is an index.
  const log = block('=== data {#log format=jsonl}\n{"n":1}\n{"n":2}\n===');
  assert.equal(projectCoord(log, parseCoordPath('[1]["n"]')).text, "2");
  assert.match(projectCoord(log, parseCoordPath('["n"]')).why, /steps into is a sequence/);
});

test("stepping into null, a number or a boolean names what it found", () => {
  const b = block('=== data {#d format=json}\n{"nothing": null, "n": 7, "on": true, "list": [null]}\n===');
  const cases = [
    ['["nothing"]["x"]', /steps into is null/],
    ['["n"]["x"]', /steps into is a number/],
    ['["on"]["x"]', /steps into is a boolean/],
    ['["nothing"][0]', /names a position, but what it steps into is null/],
    ['["list"][0]["x"]', /steps into is null/],
  ];
  for (const [path, re] of cases) {
    const r = projectCoord(b, parseCoordPath(path));
    assert.equal(r.ok, false, path);
    assert.match(r.why, re, path);
  }
  // and the same turns, on the write path's walk
  const doc = '=== data {#d format=json}\n{"nothing": null, "n": 7}\n===\n\n# H {#h}\n\nx\n';
  const f = write("nl.geml", doc);
  const r = cli(["set", f, '#d["nothing"]["x"]', "-o", f], "X");
  assert.equal(r.code, 1);
  assert.match(r.err, /steps into is null/);
  assert.equal(readFileSync(f, "utf8"), doc);
});

test("a custom delimiter is honoured on a read and on a write", () => {
  const doc = [
    '=== table {#semi format=csv header=1 delim=";"}',
    "Segment; Q1",
    "Cloud; 8",
    "===",
    "",
    "# H {#h}",
    "",
    "x",
    "",
  ].join("\n");
  assert.equal(projectCoord(block(doc), parseCoordPath("[1]")).text, "Cloud; 8", "a row rejoins on its own delimiter");

  const f = write("s9.geml", doc);
  assert.equal(cli(["set", f, '#semi[1]["Q1"]', "-o", f], "9").code, 0);
  assert.match(readFileSync(f, "utf8"), /^Cloud; 9$/m);

  const g = write("s10.geml", doc);
  const bad = cli(["set", g, '#semi[1]["Segment"]', "-o", g], "a;b");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /contains `;`, the delimiter/);
  assert.equal(readFileSync(g, "utf8"), doc);
});

test("the delimiter a cell is written on is the one the body is read on, whatever spells it", () => {
  // One function decides it (table.ts `tableDelimiter`); the reader and the
  // writer both call it, so each of these reads and writes on the same character.
  const cases = [
    ['format=tsv delim=";"', "k; v\na; 1", "a; 1", "a; 2", ";"],          // delim= re-splits a tsv body too
    ['format=csv delim="😀"', "k😀 v\na😀 1", "a😀 1", "a😀 2", "😀"],   // one character is one code point
    ["format=csv delim=0", "k0 v\na0 1", "a0 1", "a0 2", "0"],            // a number is the character it spells
    ["format=tsv", "k\tv\na\t1", "a\t1", "a\t2", "\t"],                 // a tab stands alone
    ['format=csv delim="ab"', "k, v\na, 1", "a, 1", "a, 2", ","],         // not one character: the format's own
    ['format=tsv delim=""', "k\tv\na\t1", "a\t1", "a\t2", "\t"],
  ];
  for (const [attrs, body, row, written, d] of cases) {
    const b = block(`=== table {#t ${attrs}}\n${body}\n===\n`);
    assert.deepEqual(b.table.rows.map((r) => r.map((c) => c.text)), [["a", "1"]], `${attrs}: read`);
    assert.equal(projectCoord(b, parseCoordPath("[1]")).text, row, `${attrs}: a row is printed on it`);
    const plan = planCoordWrite(b, parseCoordPath('[1]["v"]'), "2", body.split("\n"));
    assert.equal(plan.ok && plan.body[1], written, `${attrs}: a cell is written on it`);
    const refused = planCoordWrite(b, parseCoordPath('[1]["v"]'), `x${d}y`, body.split("\n"));
    assert.equal(refused.ok, false, `${attrs}: a value holding it is refused`);
    assert.match(refused.why, d === "\t" ? /contains a tab, the delimiter/ : /the delimiter this body splits on/);
  }
  // A row shorter than the header has no field to write for the missing column — counted on the same delimiter.
  for (const [body, fields] of [["k; v; w\na", /row 1 has 1 field, so column 3/], ["k; v; w\na; 1", /row 1 has 2 fields, so column 3/]]) {
    const short = block(`=== table {#t format=tsv delim=";"}\n${body}\n===\n`);
    const plan = planCoordWrite(short, parseCoordPath('[1]["w"]'), "2", body.split("\n"));
    assert.equal(plan.ok, false);
    assert.match(plan.why, fields);
  }
  // The reader says a `delim=` that is not one character; the writer just uses what the reader used.
  assert.deepEqual(parse('=== table {#t format=csv delim="ab"}\nk, v\n===\n').diagnostics.map((x) => x.code), ["bad-table-delimiter"]);
  assert.equal(tableDelimiter("tsv", ";"), ";");
  assert.equal(tableDelimiter("csv", undefined), ",");
  const said = [];
  assert.equal(tableDelimiter("tsv", "ab", said), "\t");
  assert.match(said[0].message, /must be exactly one character \(for a tab use `format=tsv`\); split on a tab instead/);
});

test("a `format` that is not a string parses as a visual grid, as §6 says", () => {
  // Attributes are document-controlled: `format=1` is a legal thing to write,
  // and the answer has to be "not a string" rather than a cast.
  const b = block("=== table {#t format=1}\n| A | B |\n|---|---|\n| 1 | 2 |\n===");
  assert.equal(projectCoord(b, parseCoordPath("[1]")).text, "| 1 | 2 |");
});

test("a letter addresses a column positionally, even when the table has headers", () => {
  // The one column namespace `compute=` uses is name-THEN-letter, so `["A"]`
  // reaches the first column of a headered table too. Claimed in GEP 0011 and,
  // until coverage said so, never exercised: a header-less table's letters ARE
  // its names, so the fallback had never run.
  const b = fy();
  assert.equal(projectCoord(b, parseCoordPath('[1]["A"]')).text, "Cloud");
  assert.equal(projectCoord(b, parseCoordPath('[2]["B"]')).text, "3");
  const past = projectCoord(b, parseCoordPath('[1]["Z"]'));
  assert.equal(past.ok, false, "a letter past the last column is still an unknown column");
});

test("a value-tree step into a scalar says what it stepped into", () => {
  const r = projectCoord(block(INTAKE), parseCoordPath('["version"]["x"]'));
  assert.equal(r.ok, false);
  assert.match(r.why, /names a key, but what it steps into is a string/);
});

test("the write path refuses a bogus reserved row and a block with no units", () => {
  // `#facts` is the table (GEP-0012 keeps the bytes there); a bogus reserved row
  // is a table-level refusal, so it is asked of the table. The view's own
  // refusal — no bytes at all — is in the battery above.
  const doc = FY + "\n\n=== code {#c lang=sh}\nls\n===\n\n# H {#h}\n\nx\n";
  const f = write("s8.geml", doc);
  const bogus = cli(["set", f, "#facts[bogus]", "-o", f], "X");
  assert.equal(bogus.code, 1);
  assert.match(bogus.err, /only reserved row name/);
  const code = cli(["set", f, "#c[1]", "-o", f], "X");
  assert.equal(code.code, 1);
  assert.match(code.err, /`code` carries no addressable units/);
  assert.equal(readFileSync(f, "utf8"), doc, "neither wrote anything");
});

test("every wrong turn a READ can take names what it found, and where", () => {
  // The refusal sentences ARE the interface: `geml get` prints `why` verbatim,
  // so an agent's next move is decided by this wording. Each one below was
  // reachable and unasserted, which is how a message rots into nonsense.
  const rel = fy();  // the derived relation under test
  const intake = block(INTAKE);
  const miss = (b, p) => {
    const r = projectCoord(b, parseCoordPath(p));
    assert.equal(r.ok, false, `${p}: expected a refusal`);
    return r.why;
  };

  // A table's rows are 1-based over the BODY, so both ends say so by name.
  assert.match(miss(rel, "[0]"), /a row index starts at 1 \(the header is not a row\)/);
  assert.match(miss(rel, "[9]"), /this table has 2 body rows, so `\[9\]` addresses nothing/);
  assert.match(miss(block(FY.replace("\nEdge, 3, 4", "")), "[9]"), /has 1 body row,/, "singular for a one-row table");

  // Inside a row, only a column name means anything.
  assert.match(miss(rel, "[1][2]"), /inside a row, a step names a column: write `\["<column>"\]`/);
  assert.match(miss(rel, '[1]["Q1"]["deeper"]'), /a cell takes no further step/);
  assert.match(miss(rel, '[1]["Nope"]'), /this table has no column `Nope` \(it has `Segment`, `Q1`, `Q2`, `FY`\)/);

  // A value tree says whether the key was missing at the root or below it.
  assert.match(miss(intake, '["nope"]'), /no key `nope` at the root of this value tree/);
  assert.match(miss(intake, '["sections"][0]["nope"]'), /no key `nope` at `\["sections"\]\[0\]`/);
  assert.match(miss(intake, '["sections"][9]'), /is out of range: that sequence has 1 element$/m,
    "singular, because one element is one element");
  assert.match(miss(block('=== data {#s format=json}\n{"a": [1, 2]}\n==='), '["a"][5]'), /has 2 elements/);

  // A `data` block with NO format= is json by default, so a body that does not
  // parse says json — the name the author never wrote.
  assert.match(miss(block("=== data {#b}\n{not json\n==="), '["a"]'), /did not parse as `json`/);
});

test("every wrong turn a WRITE can take refuses BEFORE touching the body", () => {
  const plan = (b, p, v, body) => {
    const r = planCoordWrite(b, parseCoordPath(p), v, body);
    assert.equal(r.ok, false, `${p}: expected a refusal`);
    return r.why;
  };
  const fyBody = ["Segment, Q1, Q2", "Cloud, 8, 10", "Edge, 3, 4"];
  // The TABLE, not the view: these are the refusals about bytes — a row index,
  // a column, a delimiter — and only a table has any. A view is refused before
  // reaching them, which the battery above pins.
  const rel = block(FY, 0);

  assert.match(plan(rel, "[0]", "x", fyBody), /a row index starts at 1/);
  assert.match(plan(rel, "[9]", "x", fyBody), /this table has 2 body rows/);
  assert.match(plan(rel, "[1][2]", "x", fyBody), /inside a row, a step names a column/);
  assert.match(plan(rel, '[1]["Q1"]["deeper"]', "x", fyBody), /a cell takes no further step/);
  assert.match(plan(rel, '[1]["Nope"]', "x", fyBody), /this table has no column `Nope`/);

  // A delimited body splits and does nothing more — §6 does not dequote — so a
  // value carrying the delimiter would turn one cell into two and shift the
  // rest. Both delimiters are named the way a reader can see them.
  assert.match(plan(rel, '[1]["Q1"]', "8, 9", fyBody), /that value contains `,`, the delimiter this body splits on/);
  const tsv = block('=== table {#t format=tsv header=1}\nA\tB\n1\t2\n===');
  assert.match(plan(tsv, '[1]["B"]', "a\tb", ["A\tB", "1\t2"]), /that value contains a tab, the delimiter/);

  // A row shorter than the header has nothing at that column to write into,
  // even though the MODEL pads it so a read answers empty.
  const short = block("=== table {#s format=csv header=1}\nA, B, C\n1, 2\n===");
  assert.match(plan(short, '[1]["C"]', "x", ["A, B, C", "1, 2"]), /row 1 has 2 fields, so column 3 has nothing to write/);

  // A value tree's own refusals, on the last step (the read walk covers the
  // steps above it, and both must agree about what a wrong turn is called).
  const intake = block(INTAKE);
  const iBody = [INTAKE.split("\n")[1]];
  assert.match(plan(intake, '["sections"][9]', "x", iBody), /is out of range: that sequence has 1 element/);
  assert.match(plan(intake, '["version"]["deeper"]', "x", iBody), /names a key, but what it steps into is a string/);

  // A reserved format with no engine, and a format the author never wrote.
  assert.match(plan(block("=== data {#t format=toml}\na = 1\n==="), '["a"]', "2", ["a = 1"]),
    /declares `format=toml`, which this processor keeps raw/);
  const plain = block('=== data {#d}\n{"a": 1}\n===');
  const ok = planCoordWrite(plain, parseCoordPath('["a"]'), "2", ['{"a": 1}']);
  assert.equal(ok.ok, true, "and with no format= at all, json is the default it writes back");
  // The value is written where it stood; the rest of the body keeps its bytes.
  assert.deepEqual(ok.body, ['{"a": 2}']);
});

// ---------------------------------------------------------------- 键的展开形
// 设计 §2 的卖点是「同一条省略规则用两次」：`#id` 是 `{#id}` 的省略、`@<hex>` 是
// `{@<hex>}` 的省略。被省略掉的那个形式必须存在，否则那句话是在省略一个不存在的东西。

const idOf = (braces) => {
  const m = /\{\s*#([A-Za-z_][A-Za-z0-9_-]*)/.exec(braces);
  return m ? m[1] : undefined;
};

test("键的展开形：`{#id}` 和 `#id` 解析成同一个选择符；类型写在前面时，类型带着走", () => {
  const short = parseSelector("#fy", idOf);
  assert.deepEqual(short, { form: "id", raw: "#fy" });
  assert.deepEqual(parseSelector("{#fy}", idOf), short);
  assert.deepEqual(parseSelector("{ #fy }", idOf), short, "花括号里的空白由调用方的 parseAttrs 吃掉");
  assert.deepEqual(parseSelector("=== table {#fy}", idOf), { form: "id", raw: "#fy", type: "table" },
    "类型 + id key：类型是检查，和 `=== table@<hex>` 一样，不能在解析时丢掉");
});

test("键的展开形：内容键和别的键同写，是过滤里的又一个条件，一个都不丢", () => {
  assert.deepEqual(parseSelector("=== note@ab12cd34 {#fy}", idOf),
    { form: "attr", type: "note", id: "fy", content: [{ hex: "ab12cd34", nth: 0 }], classes: [], attrs: {}, keys: ["@ab12cd34", "#fy"] },
    "哈希不能被悄悄扔掉，只剩 `#fy`");
  assert.deepEqual(parseSelector("{@AB12CD34~1 .warn}", idOf),
    { form: "attr", content: [{ hex: "ab12cd34", nth: 1 }], classes: ["warn"], attrs: {}, keys: ["@AB12CD34~1", ".warn"] },
    "hex 归一成小写，~n 照收，`@` 不当成属性旗标");
});

test("键的展开形：`{@<hex>}` 也是键；类型写在前面时类型检查照旧带上", () => {
  assert.deepEqual(parseSelector("@ab12cd34", idOf), { form: "content", hex: "ab12cd34", nth: 0 });
  assert.deepEqual(parseSelector("{@ab12cd34}", idOf), { form: "content", hex: "ab12cd34", nth: 0 });
  assert.deepEqual(parseSelector("{@AB12CD34~2}", idOf), { form: "content", hex: "ab12cd34", nth: 2 },
    "hex 归一成小写，~n 照收");
  assert.deepEqual(parseSelector("=== note {@ab12cd34}", idOf),
    { form: "content", type: "note", hex: "ab12cd34", nth: 0 });
});

test("键的展开形：第三种键是属性过滤，花括号按文档里同一套属性语法读", () => {
  assert.deepEqual(parseSelector("=== note {k=v}", idOf), { form: "attr", type: "note", content: [], classes: [], attrs: { k: "v" }, keys: ["k=v"] });
  assert.deepEqual(parseSelector("{k=v}", idOf), { form: "attr", content: [], classes: [], attrs: { k: "v" }, keys: ["k=v"] },
    "没写类型就不带类型");
  assert.deepEqual(parseSelector('{#fy .warn n=3 t="a b"}', idOf),
    { form: "attr", id: "fy", content: [], classes: ["warn"], attrs: { n: 3, t: "a b" }, keys: ["#fy", ".warn", "n=3", 't="a b"'] },
    "id、类、数字、带引号的值都照文档的规矩来");
});

test("键的展开形：坐标的基址也能写全 —— `{#fy}[2]` 归一成 `#fy`", () => {
  const long = parseSelector('{#fy}[2]["Q1"]', idOf);
  assert.deepEqual(long, parseSelector('#fy[2]["Q1"]', idOf));
  assert.equal(long.base, "#fy", "下游只看得到短形，不必知道有两种写法");
});

test("CLI：八种写法在一份真文档上给出同一个块", () => {
  const f = write("keys.geml", "=== note\n匿名\n===\n\n=== note {#named}\n有名\n===\n");
  const hex = /@([0-9a-f]{8})/.exec(run(["list", f]).out)[1];
  for (const sel of ["#named", "{#named}", "{ #named }", "=== note {#named}"]) {
    const r = run(["get", f, sel]);
    assert.equal(r.code, 0, `${sel}: ${r.err}`);
    assert.match(r.out, /有名/, sel);
  }
  for (const sel of [`@${hex}`, `{@${hex}}`, `=== note {@${hex}}`]) {
    const r = run(["get", f, sel]);
    assert.equal(r.code, 0, `${sel}: ${r.err}`);
    assert.match(r.out, /匿名/, sel);
  }
  // 类型是检查，不是装饰 —— 展开形里也一样
  const wrong = run(["get", f, `=== text {@${hex}}`]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /addresses a `note` block, not `text`/);
});

test("CLI：调用方打出的每一部分要么生效、要么被拒 —— 类型前缀检查 id，多给的键整条拒绝，get 与 set 都一样", () => {
  const doc = "# 标题 {#top}\n\n=== note\n匿名\n===\n\n=== note {#named}\n有名\n===\n";
  const f = write("keys-drop.geml", doc);
  const hex = /@([0-9a-f]{8})/.exec(run(["list", f]).out)[1];
  const typed = run(["get", f, "=== code {#named}"]);
  assert.equal(typed.code, 1, "类型对不上就拒，不答出那个 note");
  assert.match(typed.err, /`#named` addresses a `note` block, not `code`/);
  const heading = run(["get", f, "=== note {#top}"]);
  assert.equal(heading.code, 1);
  assert.match(heading.err, /`#top` addresses a heading, and `=== note` names a typed block/);
  for (const sel of [`=== note@deadbeef {#named}`, `=== note@deadbeef {@${hex}}`, "{#named .x}", "=== note {#named lang=py}"]) {
    const r = run(["get", f, sel]);
    assert.equal(r.code, 1, `${sel}: 每个键都要满足，#named 没有它 —— ${r.err}`);
    assert.match(r.err, /no block matching/, sel);
  }
  const repl = write("keys-drop-new.geml", "=== note {#named}\n改了\n===\n");
  const set = run(["set", f, "=== note@deadbeef {#named}", "--in", repl]);
  assert.equal(set.code, 1, set.err);
  assert.match(set.err, /no block matching `=== note@deadbeef \{#named\}`/);
  const setTyped = run(["set", f, "=== code {#named}", "--in", repl]);
  assert.equal(setTyped.code, 1, setTyped.err);
  assert.match(setTyped.err, /addresses a `note` block, not `code`/);
  assert.equal(readFileSync(f, "utf8"), doc, "两次都没有写");
  assert.equal(run(["get", f, "=== note {#named}"]).code, 0, "类型对上时照旧取到");
  // `#meta` 走的是合并视图那条路，类型前缀在那里同样是检查
  const m = write("keys-meta.geml", '=== meta\ntitle = "T"\n===\n');
  const metaWrong = run(["get", m, "=== note {#meta}"]);
  assert.equal(metaWrong.code, 1);
  assert.match(metaWrong.err, /`#meta` addresses the merged `meta` view, not `note`/);
  assert.match(run(["get", m, "=== meta {#meta}"]).out, /title = "T"/);
});

test("CLI：坐标够不到的块，报错要把 meta 也说上 —— `#meta[\"k\"]` 是能用的", () => {
  const f = write("metak.geml", '=== meta\ntitle = "T"\n===\n\n=== text {#x}\nhi\n===\n');
  assert.match(run(["get", f, '#meta["title"]']).out, /^T/m, "GEP 0011 的表里 meta 就在");
  const miss = run(["get", f, '#x["k"]']);
  assert.equal(miss.code, 1);
  assert.match(miss.err, /a table, a `data` block, `meta` \(GEP 0011\), or a `form`/);
});

// --- what a coordinate REFERENCE does when it cannot be checked --------------
// These run in-process because each one turns on what the parser was handed,
// not on what is on disk: whether there is a document resolver at all, what it
// answers, and whether the base is a block, `#meta`, or nothing.

const TBL = [
  "=== table {#fy format=csv header=1}",
  "Segment, Q1",
  "Cloud, 8",
  "===",
].join("\n");
const diagsOf = (src, opts) => parse(src, opts).diagnostics ?? [];
const refDoc = (anchor) => `# H {#h}\n\nsee [[${anchor}]]\n`;

test("a cross-document coordinate with no resolver is a warning, not a verdict", () => {
  // Nothing can be said about a document that cannot be read, and saying
  // "unresolved" would be a claim the parser has no basis for.
  const ds = diagsOf(refDoc('other.geml#fy[1]["Q1"]'));
  const hit = ds.find((d) => d.code === "unchecked-cross-document-reference");
  assert.ok(hit, JSON.stringify(ds.map((d) => d.code)));
  assert.equal(hit.severity, "warning");
  assert.match(hit.message, /not checked \(no document resolver\)/);
});

test("with a resolver, a cross-document coordinate fails by the right name", () => {
  const gone = diagsOf(refDoc('other.geml#fy[1]["Q1"]'), { resolveDoc: () => null });
  assert.ok(gone.some((d) => d.code === "unresolvable-document"), JSON.stringify(gone.map((d) => d.code)));

  // The document reads, but nothing in it carries that id.
  const noId = diagsOf(refDoc('other.geml#fy[1]["Q1"]'), { resolveDoc: () => "=== note {#elsewhere}\nx\n===\n" });
  const hit = noId.find((d) => d.code === "unresolved-cross-document-reference");
  assert.ok(hit, JSON.stringify(noId.map((d) => d.code)));
  assert.match(hit.message, /unresolved reference `other\.geml#fy`/);
});

test("a cross-document coordinate reaches a block NESTED in the other document", () => {
  // The id search there walks into a block's children; a table that lives
  // inside a `note` is as addressable as one at the top level.
  const nested = `=== note {#outer}\n${TBL}\n===\n`;
  const ds = diagsOf(refDoc('other.geml#fy[1]["Q1"]'), { resolveDoc: () => nested });
  assert.deepEqual(ds.map((d) => d.code), [], JSON.stringify(ds));
});

// The other document's `src=` paths mean ITS directory, so each case keeps a
// decoy of the same name beside this one, holding what the wrong file would say.
test("a cross-document coordinate reads the other document's `src=` data, from its directory", () => {
  // The check scanned the borrowed document without reading its sources: a key
  // that is there was refused as a body that "did not parse", while rendering
  // the same projection printed the value.
  const files = {
    "sub/b.geml": "=== data {#j src=x.json}\n===\n",
    "sub/x.json": '{"a": 1}',
    "x.json": '{"zz": 2}',
  };
  const opts = { resolveDoc: (p) => files[p] ?? null };
  assert.deepEqual(diagsOf(refDoc('sub/b.geml#j["a"]'), opts).map((d) => d.code), []);
  const wrong = diagsOf(refDoc('sub/b.geml#j["zz"]'), opts).filter((d) => d.severity === "error");
  assert.deepEqual(wrong.map((d) => d.code), ["unresolved-reference"], JSON.stringify(wrong));
  assert.match(wrong[0].message, /no key `zz`/);
});

test("a cross-document coordinate reads a table's `src=` file there too", () => {
  const files = {
    "sub/b.geml": "=== table {#t src=t.csv format=csv header=1}\n===\n",
    "sub/t.csv": "Segment, Q1\nCloud, 8\n",
    "t.csv": "Segment, Q9\nCloud, 8\n",
  };
  const opts = { resolveDoc: (p) => files[p] ?? null };
  assert.deepEqual(diagsOf(refDoc('sub/b.geml#t[1]["Q1"]'), opts).map((d) => d.code), []);
  const wrong = diagsOf(refDoc('sub/b.geml#t[1]["Q9"]'), opts).filter((d) => d.severity === "error");
  assert.deepEqual(wrong.map((d) => d.code), ["unresolved-reference"], JSON.stringify(wrong));
});

test("`#meta[...]` in a document that has no meta block says exactly that", () => {
  const ds = diagsOf(refDoc('#meta["title"]'));
  const hit = ds.find((d) => d.code === "unresolved-reference");
  assert.ok(hit, JSON.stringify(ds.map((d) => d.code)));
  assert.match(hit.message, /`#meta` — this document has no `meta` block/);

  // With one, the same reference resolves.
  const ok = diagsOf(`=== meta\ntitle = "T"\n===\n\n` + refDoc('#meta["title"]'));
  assert.deepEqual(ok.map((d) => d.code), [], JSON.stringify(ok));
});

test("a coordinate write is refused for a body this processor reads but cannot WRITE", () => {
  // `yaml` has a reader, so the write used to reach the serializer below and be
  // re-emitted as JSON: a write asking for ONE key silently changed the block's
  // format. `serialize` already refuses that, saying a yaml body's authored
  // bytes are its canonical form — this is the second copy of that judgement
  // agreeing with the first.
  const y = block("=== data {#d format=yaml}\nalpha: one\nreal: kept\n===");
  const r = planCoordWrite(y, parseCoordPath('["real"]'), "changed", ["alpha: one", "real: kept"]);
  assert.equal(r.ok, false);
  assert.match(r.why, /reads `yaml` but does not write it/);
  assert.match(r.why, /edit the block's body instead/);

  // The formats that DO have a writer are untouched.
  const j = block('=== data {#d format=json}\n{"real": "kept"}\n===');
  assert.equal(planCoordWrite(j, parseCoordPath('["real"]'), '"changed"', ['{"real": "kept"}']).ok, true);
  const e = block('=== data {#d format=edn}\n{:real "kept"}\n===');
  assert.equal(planCoordWrite(e, parseCoordPath('[":real"]'), '"changed"', ['{:real "kept"}']).ok, true);
});

// §5.2: a coordinate on an embed is an error, and the diagnostic SHOULD name
// the address that does resolve — the same coordinate on the embed's source.
test("a coordinate on an embed names the same coordinate on its source", () => {
  const path = parseCoordPath('[1]["Item"]');
  const cross = projectCoord(block("=== embed {#tbl src=a.geml#tbl}\n==="), path);
  assert.equal(cross.ok, false);
  assert.match(cross.why, /carries no addressable units/);
  assert.match(cross.why, /address it on the embed's source instead: `a\.geml#tbl\[1\]\["Item"\]`/);
  const same = projectCoord(block("=== embed {#copy src=#src-tbl}\n==="), path);
  assert.match(same.why, /instead: `#src-tbl\[1\]\["Item"\]`/);
  // The caller says how the reader would write a `src=` from elsewhere.
  const rebased = projectCoord(block("=== embed {#tbl src=a.geml#tbl}\n==="), path, (s) => `sub/${s}`);
  assert.match(rebased.why, /instead: `sub\/a\.geml#tbl\[1\]\["Item"\]`/);
  // A whole-document embed has no block for a coordinate to start from.
  const whole = projectCoord(block("=== embed {#whole src=a.geml}\n==="), path);
  assert.match(whole.why, /carries no addressable units/);
  assert.doesNotMatch(whole.why, /instead/);
  // The write path refuses with the same address.
  const plan = planCoordWrite(block("=== embed {#tbl src=a.geml#tbl}\n==="), parseCoordPath('[1]["Qty"]'), "5", []);
  assert.equal(plan.ok, false);
  assert.match(plan.why, /instead: `a\.geml#tbl\[1\]\["Qty"\]`/);
});

test("get, set and check name the working address for a coordinate on an embed", () => {
  const TBL = "=== table {#tbl format=csv header=1}\nItem, Qty\npen, 2\n===\n";
  write("e-a.geml", TBL);
  const doc = '=== embed {#tbl src=e-a.geml#tbl}\n===\n\nSee [[#tbl[1]["Item"]]].\n';
  const b = write("e-b.geml", doc);
  const want = /address it on the embed's source instead: `e-a\.geml#tbl\[1\]\["Item"\]`/;

  const got = cli(["get", b, '#tbl[1]["Item"]']);
  assert.equal(got.code, 1);
  assert.match(got.err, want);
  const set = cli(["set", b, '#tbl[1]["Qty"]', "-o", b], "5");
  assert.equal(set.code, 1);
  assert.match(set.err, /instead: `e-a\.geml#tbl\[1\]\["Qty"\]`/);
  assert.equal(readFileSync(b, "utf8"), doc, "the refused write left the file alone");
  const checked = cli(["check", b]);
  assert.equal(checked.code, 1);
  assert.match(checked.err, /unresolved|carries no addressable units/);
  assert.match(checked.err, want);
  // The suggestion is real: it resolves.
  assert.equal(cli(["get", join(dir, "e-a.geml"), '#tbl[1]["Item"]']).out.trim(), "pen");

  // Same document: the source is a block beside the embed.
  const same = write("e-same.geml", "=== table {#src-tbl format=csv header=1}\nItem, Qty\npen, 2\n===\n\n=== embed {#copy src=#src-tbl}\n===\n");
  assert.match(cli(["get", same, '#copy[1]["Item"]']).err, /instead: `#src-tbl\[1\]\["Item"\]`/);
});

test("check rebases the suggestion when the embed lives in another document", () => {
  // sub/e-b.geml embeds sub/e-a.geml; a document one level up refers through
  // it, so the address it should write is sub/e-a.geml#…, not e-a.geml#….
  mkdirSync(join(dir, "sub"), { recursive: true });
  write("sub/e-a.geml", "=== table {#tbl format=csv header=1}\nItem, Qty\npen, 2\n===\n");
  write("sub/e-b.geml", "=== embed {#tbl src=e-a.geml#tbl}\n===\n");
  const outside = write("e-c.geml", 'From outside: [[sub/e-b.geml#tbl[1]["Item"]]].\n');
  const r = cli(["check", outside]);
  assert.equal(r.code, 1);
  assert.match(r.err, /instead: `sub\/e-a\.geml#tbl\[1\]\["Item"\]`/);
  const fixed = write("e-c2.geml", 'From outside: [[sub/e-a.geml#tbl[1]["Item"]]].\n');
  assert.equal(cli(["check", fixed]).code, 0, "the rebased address resolves from where it is written");
});

// §5.2: a projection — inline `![[…]]` or an embed's `src=` — may name one
// value or one ROW of a table or view. A whole column, or a value-tree node
// holding more nodes, may not.
const ROWS = [
  '=== table {#fy format=csv header=1 delim=";"}',
  "quarter; revenue",
  "Q1; 120",
  "Q2; 150",
  "===",
  "",
  `=== view {#fyv src=#fy summary="quarter = 'Total'; revenue = sum(revenue)"}`,
  "===",
  "",
].join("\n");
const nodeValues = (doc) => {
  const out = [];
  (function walk(x) {
    if (Array.isArray(x)) return x.forEach(walk);
    if (x && typeof x === "object") { if (x.type === "project" && x.value !== undefined) out.push(x.value); Object.values(x).forEach(walk); }
  })(doc.children);
  return out;
};

test("a row may be projected inline, as its cells on one line joined with \", \"", () => {
  const doc = parse(ROWS + 'Row: ![[#fy[1]]]. Total: ![[#fyv[summary]]]. View row: ![[#fyv[2]]]. Cell: ![[#fy[2]["revenue"]]].\n');
  assert.deepEqual((doc.diagnostics ?? []).filter((d) => d.severity === "error"), []);
  // ", " whatever the table's own delimiter is: a projection reads as prose.
  assert.deepEqual(nodeValues(doc), ["Q1, 120", "Total, 270", "Q2, 150", "150"]);
});

test("a row's cells never put a newline into the sentence", () => {
  const shown = inlineProjection({ ok: true, text: "", json: null, shape: "row", cells: ["x\ny", "2"] }, "#t[1]");
  assert.deepEqual(shown, { ok: true, text: "x y, 2" });
  const col = inlineProjection({ ok: true, text: "1\n2", json: null, shape: "column" }, '#t["a"]');
  assert.equal(col.ok, false);
});

test("a whole column, or a value-tree node with more inside, is not inline content", () => {
  const ds = diagsOf(ROWS + '=== data {#cfg}\n{"items": [1, 2], "name": "x"}\n===\n\nColumn ![[#fy["revenue"]]], tree ![[#cfg["items"]]], leaf ![[#cfg["name"]]].\n');
  const bad = ds.filter((d) => d.code === "inline-transclusion-not-inline");
  assert.equal(bad.length, 2, JSON.stringify(ds));
  assert.match(bad[0].message, /`#fy\["revenue"\]` is a whole column/);
  assert.match(bad[0].message, /`view` \(`where=`, `select=`\)/, "it says what to use instead");
  assert.match(bad[1].message, /value-tree node with more nodes inside it/);
});

test("an embed of a column is embed-target-not-projectable; of a row or a cell it is fine", () => {
  const ds = diagsOf(ROWS + "=== embed {src=#fy[\"revenue\"]}\n===\n\n=== embed {src=#fy[1]}\n===\n\n=== embed {src=#fy[1][\"revenue\"]}\n===\n");
  const errs = ds.filter((d) => d.severity === "error");
  assert.equal(errs.length, 1, JSON.stringify(errs));
  assert.equal(errs[0].code, "embed-target-not-projectable");
  assert.match(errs[0].message, /whole column/);
});

test("a block embed of a row renders a one-row table under the header, in HTML and Markdown", () => {
  const f = write("rows.geml", ROWS + "=== embed {src=#fy[2]}\n===\n\n=== embed {src=#fyv[summary]}\n===\n");
  const html = run([f, "--to", "html", "--fragment"]);
  assert.equal(html.code, 0, html.err);
  const sections = [...html.out.matchAll(/<section class="transclusion" data-src="([^"]+)">([\s\S]*?)<\/section>/g)];
  assert.deepEqual(sections.map((m) => m[1]), ["#fy[2]", "#fyv[summary]"]);
  for (const [, , inner] of sections) {
    assert.match(inner, /<th[^>]*>quarter<\/th>\s*<th[^>]*>revenue<\/th>/, "the header row is there");
    assert.equal((inner.match(/<tbody>[\s\S]*?<\/tbody>/)?.[0].match(/<tr/g) ?? []).length, 1, "one body row");
  }
  assert.match(sections[0][2], /Q2[\s\S]*150/);
  assert.match(sections[1][2], /Total[\s\S]*270/);
  const md = run([f, "--to", "md"]);
  assert.equal(md.code, 0, md.err);
  assert.match(md.out, /\| quarter \| revenue \|\r?\n\| --- \| --- \|\r?\n\| Q2 \| 150 \|\r?\n\r?\n\| quarter \| revenue \|\r?\n\| --- \| --- \|\r?\n\| Total \| 270 \|/);
});

test("a row embedded from another document renders the same way, and checks clean", () => {
  write("rows-src.geml", ROWS);
  const host = write("rows-host.geml", "From outside:\n\n=== embed {src=rows-src.geml#fy[1]}\n===\n\nInline: ![[rows-src.geml#fy[2]]].\n");
  assert.equal(run(["check", host]).code, 0, run(["check", host]).err);
  const md = run([host, "--to", "md"]);
  assert.match(md.out, /\| quarter \| revenue \|\r?\n\| --- \| --- \|\r?\n\| Q1 \| 120 \|/);
  assert.match(md.out, /Inline: Q2, 150\./);
  const html = run([host, "--to", "html", "--fragment"]);
  assert.match(html.out, /<section class="transclusion" data-src="rows-src\.geml#fy\[1\]">[\s\S]*Q1[\s\S]*120[\s\S]*<\/section>/);
});

// GEP-0008: a form's fields are its inner units, addressed by `name=` with this
// GEP's bracket syntax — `#signup["email"]`. The answer is the field BLOCK (a
// field is a control, not content, so it is referenced and never projected).
const FORM = [
  "=== meta", 'profile = "geml-form/v1"', "===", "",
  "===== form {#signup handler=subscribe}",
  '=== form-field {name=email label="Email address" type=text required}', "===",
  '=== form-field {#plan name=plan label="Plan" type=select}', "===",
  '==== form-group {#contacts label="Contacts"}',
  '=== form-field {name=role label="Role" type=text}', "===",
  "====", "=====", "",
].join("\n") + "\n";
const formBlock = (src, id) => {
  const find = (bs) => { for (const b of bs) { if (b.id === id) return b; const hit = b.children && find(b.children); if (hit) return hit; } };
  return find(parse(src).children);
};

test("a form field is addressed by name on its form or its group; the answer is the field block, and `shown` is its label", () => {
  const form = formBlock(FORM, "signup");
  const hit = projectCoord(form, parseCoordPath('["email"]'));
  assert.equal(hit.ok, true, hit.why);
  assert.equal(hit.shape, "field");
  assert.equal(hit.shown, "Email address");
  assert.match(hit.text, /^=== form-field \{name="email" label="Email address" type="text" required\}\n===$/);
  assert.deepEqual(hit.json, { name: "email", label: "Email address", type: "text", required: true });
  // a field inside a group is a field of the form too — a group adds structure,
  // not a namespace — and the group addresses it as well; a bare word works
  assert.equal(projectCoord(form, parseCoordPath('["role"]')).ok, true);
  assert.equal(projectCoord(formBlock(FORM, "contacts"), parseCoordPath("[role]")).ok, true);
  // an id, when the field has one, rides along in the JSON answer
  assert.deepEqual(projectCoord(form, parseCoordPath('["plan"]')).json, { id: "plan", name: "plan", label: "Plan", type: "select" });
});

test("a form field refuses: a position, a name nobody carries, a step below a field, a projection, a write", () => {
  const form = formBlock(FORM, "signup");
  assert.match(projectCoord(form, parseCoordPath("[1]")).why, /addressed by `name=`/);
  assert.match(projectCoord(form, parseCoordPath('["nope"]')).why, /no field named `nope`; its fields are `email`, `plan`, `role`/);
  assert.match(projectCoord(form, parseCoordPath('["email"]["x"]')).why, /a field carries no units inside it/);
  const inline = inlineProjection(projectCoord(form, parseCoordPath('["email"]')), '#signup["email"]');
  assert.equal(inline.ok, false);
  assert.match(inline.why, /is a form field — a control, not content/);
  // without the vocabulary a `form` is an unknown type with a raw body: no fields
  const raw = parse(FORM.replace(/^=== meta[\s\S]*?===\n\n/, "")).children.find((b) => b.type === "form");
  assert.match(projectCoord(raw, parseCoordPath('["email"]')).why, /is `geml-form\/v1` declared\?/);
  assert.match(planCoordWrite(form, parseCoordPath('["email"]'), "x", []).why, /give it an `\{#id\}`/);
});

test("CLI: a reference to a field checks clean and says its label; `get` prints the field; projection, embed and `set` are refused", () => {
  const f = write("form.geml", FORM + 'Reach [[#signup["email"]]] and [[#contacts["role"]]].\n');
  const chk = run(["check", f]);
  assert.equal(chk.code, 0, chk.err);
  const md = run([f, "--to", "md"]);
  assert.match(md.out, /Reach \[Email address\]\(#signup\) and \[Role\]\(#contacts\)\./);
  const get = run(["get", f, '#signup["role"]']);
  assert.equal(get.code, 0, get.err);
  assert.match(get.out, /^=== form-field \{name="role" label="Role" type="text"\}\n===\n$/);
  const json = run(["get", f, '#signup["plan"]', "--json"]);
  assert.deepEqual(JSON.parse(json.out), { id: "plan", name: "plan", label: "Plan", type: "select" });
  const bad = write("form-bad.geml", FORM + 'Say ![[#signup["email"]]] and [[#signup["nope"]]].\n\n=== embed {src=#signup["plan"]}\n===\n');
  const r = run(["check", bad]);
  assert.equal(r.code, 1);
  assert.match(r.err, /projects inline content, but `#signup\["email"\]` is a form field/);
  assert.match(r.err, /no field named `nope`/);
  assert.match(r.err, /cannot stand for that target: `#signup\["plan"\]` is a form field/);
  const set = run(["set", f, '#signup["email"]', "--in", write("repl.txt", "x\n")]);
  assert.equal(set.code, 1);
  assert.match(set.err, /a form's field is a block of its own/);
});

console.log(`\n${passed} test(s) passed.`);
