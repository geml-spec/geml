//! Security audit, round 7: what a document, an address or a pattern can make
//! this crate do. Each test is a payload that crashed it, wrote the wrong
//! place, or cost the square of its length — and what it does now.

use std::time::{Duration, Instant};

use geml::json::{self, Value};

fn timed<T>(limit: u64, what: &str, f: impl FnOnce() -> T) -> T {
    let t = Instant::now();
    let out = f();
    assert!(t.elapsed() < Duration::from_secs(limit), "{what} took {:?}", t.elapsed());
    out
}

fn run(case: &str) -> Value {
    json::parse(&geml::edit::run_json(case)).expect("run_json answers JSON")
}

fn profile_codes(src: &str) -> Vec<String> {
    geml::parse(src).profile_diagnostics.iter().map(|x| x.code.to_string()).collect()
}

/// The regular-expression engine compiles by recursion on the groups: two
/// thousand nested ones (4 KB) overflowed the stack — an abort, not an error.
#[test]
fn round_7_a_pattern_nested_past_the_bound_is_not_compiled() {
    let form = |p: &str| format!("=== meta\nprofile = \"geml-form/v1\"\n===\n\n==== form {{#f}}\n=== form-field {{#a name=a pattern=\"{p}\"}}\n===\n====\n");
    let nested = |n: usize| format!("{}a{}", "(".repeat(n), ")".repeat(n));
    assert_eq!(profile_codes(&form(&nested(100))), Vec::<String>::new());
    for n in [201, 2_000, 100_000] {
        assert_eq!(profile_codes(&form(&nested(n))), ["form-constraint-unreadable"], "{n} nested groups");
    }
    // A parenthesis in a class, or escaped, is no group.
    assert_eq!(profile_codes(&form(&format!("[{}]", "(".repeat(5_000)))), Vec::<String>::new());
    assert_eq!(profile_codes(&form(&"\\\\(".repeat(5_000))), Vec::<String>::new());
}

/// A count of characters was used as a count of bytes: `@é` was cut inside
/// its second character, and every addressed verb panicked on the slice.
#[test]
fn round_7_an_address_with_a_multibyte_character_after_at() {
    for address in ["=== a @é", "=== note @日本", "=== a @é {#x}", "=== a @\u{1F600}x"] {
        for verb in ["get", "set", "delete"] {
            let case = match verb {
                "delete" => format!(r#"{{"geml":"=== note {{#n}}\nx\n===\n","op":{{"verb":"delete","addresses":[{}]}}}}"#, json::quote(address)),
                _ => format!(r#"{{"geml":"=== note {{#n}}\nx\n===\n","op":{{"verb":"{verb}","address":{},"content":"y"}}}}"#, json::quote(address)),
            };
            // No unit has such an address: a read or a write is refused, and a
            // delete of nothing leaves the document as it was.
            let got = run(&case);
            let settled = if verb == "delete" { got.get("text").is_some() } else { got.get("refused").is_some() };
            assert!(settled, "{verb} {address}: {}", json::canonical(&got));
        }
    }
}

/// The line of every number was counted from the top of the body: a hundred
/// thousand numbers, one to a line, took 18 s.
#[test]
fn round_7_a_body_of_numbers_is_read_in_linear_time() {
    let json_body = format!("=== data {{#d format=json}}\n[\n{}\n]\n===\n", vec!["1"; 60_000].join(",\n"));
    let d = timed(20, "60000 JSON numbers", || geml::parse(&json_body));
    assert!(geml::diagnostic_codes(&d).is_empty());
    let edn_body = format!("=== data {{#d format=edn}}\n[{}]\n===\n", "1\n".repeat(60_000));
    let d = timed(20, "60000 EDN numbers", || geml::parse(&edn_body));
    assert!(geml::diagnostic_codes(&d).is_empty());
    // …and each still gets the line it is on.
    for (src, line) in [
        ("=== data {#d format=json}\n[\n1,\n2,\n12345678901234567890,\n4\n]\n===\n", 5),
        ("=== data {#d format=edn}\n[1\n 2\n 12345678901234567890\n 4]\n===\n", 4),
    ] {
        let d = geml::parse(src);
        let at: Vec<usize> = d.diagnostics.iter().filter(|x| x.code == "inexact-number").map(|x| x.line).collect();
        assert_eq!(at, [line], "{src}");
    }
}

/// A data block's relation was built again by every view and every chart
/// that read it: R records of R keys are R × R cells, and V readers were
/// V × R × R. A chart also copied the table it only reads.
#[test]
fn round_7_a_record_array_is_read_as_a_relation_once() {
    let records = |n: usize| format!("[{}]", (0..n).map(|i| format!("{{\"k{i}\":1}}")).collect::<Vec<_>>().join(","));
    let data = format!("=== data {{#d format=json}}\n{}\n===\n\n", records(900));
    let charts = format!("{data}{}", "=== diagram {format=geml-chart type=bar data=#d x=k0 y=k1}\n===\n\n".repeat(600));
    let d = timed(12, "600 charts over 900 records", || geml::parse(&charts));
    assert_eq!(geml::diagnostic_codes(&d).iter().filter(|c| *c == "chart-data-not-records:error").count(), 600);
    let views = format!("{data}{}", "=== view {src=#d}\n===\n\n".repeat(600));
    let d = timed(12, "600 views over 900 records", || geml::parse(&views));
    assert!(geml::diagnostic_codes(&d).iter().any(|c| c == "table-too-large:error"), "the budget of borrowed cells is still kept");
    // A chart over a table reads it where it stands.
    let table = format!("=== table {{#t format=csv}}\nA,B\n{}===\n\n", "x,1\n".repeat(40_000));
    let over = format!("{table}{}", "=== diagram {format=geml-chart type=bar data=#t x=A y=B}\n===\n\n".repeat(1_500));
    let d = timed(12, "1500 charts over a table of 40000 rows", || geml::parse(&over));
    assert!(geml::diagnostic_codes(&d).is_empty());
}

/// n transitions guarded by one `#g` of n properties copied and walked that
/// schema n times.
#[test]
fn round_7_a_shared_statechart_guard_is_checked_once() {
    let n = 12_000;
    let vars = (0..n).map(|i| format!("\"v{i}\":{{\"default\":0}}")).collect::<Vec<_>>().join(",");
    let props = (0..n).map(|i| format!("\"v{i}\":{{\"const\":0}}")).collect::<Vec<_>>().join(",");
    let ts = vec![r##"{"from":"a","to":"b","guard":"#g"}"##; n].join(",");
    let src = format!(
        "=== meta\nprofile = \"geml-statechart/v1\"\n===\n\n=== data {{#g format=json}}\n{{\"properties\":{{{props}}}}}\n===\n\n=== diagram {{#m format=geml-statechart}}\n{{\"initial\":\"a\",\"states\":{{\"a\":{{}},\"b\":{{\"final\":true}}}},\"vars\":{{{vars}}},\"transitions\":[{ts}]}}\n===\n"
    );
    assert_eq!(timed(12, "12000 transitions sharing one guard of 12000 properties", || profile_codes(&src)), Vec::<String>::new());
    // §2.5: what is wrong with a shared guard is said once, for the first
    // transition that names it — n copies of each problem were n × m diagnostics.
    let twice = "=== meta\nprofile = \"geml-statechart/v1\"\n===\n\n=== data {#g format=json}\n{\"properties\":{\"missing\":{\"const\":1}},\"bogus\":1}\n===\n\n=== diagram {#m format=geml-statechart}\n{\"initial\":\"a\",\"states\":{\"a\":{},\"b\":{\"final\":true}},\"vars\":{},\"transitions\":[{\"from\":\"a\",\"to\":\"b\",\"guard\":\"#g\"},{\"from\":\"a\",\"to\":\"b\",\"guard\":\"#g\"},{\"from\":\"a\",\"to\":\"b\",\"guard\":\"#nope\"},{\"from\":\"a\",\"to\":\"b\",\"guard\":\"#nope\"}]}\n===\n";
    let d = geml::parse(twice);
    let said: Vec<&str> = d.profile_diagnostics.iter().filter(|x| x.code == "statechart-guard").map(|x| x.message.as_str()).collect();
    assert_eq!(
        said,
        [
            "a→b: #g: unsupported keyword \"bogus\"",
            "a→b: the guard reads `missing`, which is not in `vars`",
            "a→b[3]: `#nope` does not resolve to a `data` block whose value is an object",
        ]
    );
}

/// A nested EDN map was lined up under its key at every level, so maps nested
/// under long keys were written with every key's width added again: a body of
/// 60 KB came back as 4.5 MB, nearly all of it spaces. Past column 80 a map
/// keeps its parent's indent, one space further in.
#[test]
fn round_7_an_edn_map_is_not_lined_up_past_column_80() {
    let depth = 150;
    let open = format!(":{} {{:a 1 ", "k".repeat(400));
    let body = format!("{{:x 1 {}{}}}", open.repeat(depth), "}".repeat(depth));
    let case = format!(
        r##"{{"geml":{},"op":{{"verb":"set","address":"#d[\":x\"]","content":"2"}}}}"##,
        json::quote(&format!("=== data {{#d format=edn}}\n{body}\n===\n"))
    );
    let got = timed(10, "150 maps nested under keys of 400 characters", || run(&case));
    let text = got.get("text").and_then(|v| v.scalar_text()).expect("the edit lands");
    assert!(text.len() < 4 * body.len(), "{} bytes written for a body of {}", text.len(), body.len());
    assert!(text.lines().all(|l| l.chars().take_while(|c| *c == ' ').count() <= 81 + depth));
    assert_eq!(
        geml::project(&geml::parse(&text)),
        geml::project(&geml::parse(&format!("=== data {{#d format=edn}}\n{}\n===\n", body.replacen(":x 1", ":x 2", 1))))
    );
}

/// A document read to resolve a reference had a budget of borrowed cells of
/// its own, and stayed cached: forty 40-byte documents over one 195 KB file
/// were 7.8 million cells, 788 MB, and a chart over each was told nothing.
/// What a borrowed document reads is booked against the budget of the
/// document that names it (§9.2).
#[test]
fn round_7_borrowed_documents_share_one_budget_of_borrowed_cells() {
    use geml::bounds::BORROWED_CELLS;
    let (width, height, n) = (1000, 195, 40);
    let header: Vec<String> = (0..width).map(|i| format!("c{i}")).collect();
    let mut h = geml::host::MapHost::default();
    h.files.insert("big.csv".into(), format!("{}\n{}", header.join(","), vec![",".repeat(width - 1); height].join("\n")));
    for i in 0..n {
        h.files.insert(format!("d{i}.geml"), "=== table {#t src=big.csv format=csv}\n===\n".into());
    }
    h.files.insert("none.geml".into(), "=== table {#t format=csv}\nc0,c1\n===\n".into());
    let read = |src: &str| geml::parse_with(src, &geml::Options { name: "main.geml".into(), host: Some(&h), ..Default::default() });
    let cells = width * height;

    // A chart reads a relation where it stands, so what is booked is what the
    // borrowed documents read: as many of them as the budget holds are read,
    // and the chart over each of the others says why it has no rows.
    let charts: String = (0..n).map(|i| format!("=== diagram {{format=geml-chart type=bar data=d{i}.geml#t x=c0 y=c1}}\n===\n\n")).collect();
    let d = timed(20, "40 charts over 40 borrowed documents", || read(&charts));
    let fit = BORROWED_CELLS / cells;
    assert_eq!(geml::diagnostic_codes(&d), vec!["table-too-large:error"; n - fit]);
    assert_eq!(d.diagnostics[0].line, 1 + 3 * fit, "the first chart past the budget");

    // A view keeps a copy of its source, and that is booked as well.
    let views: String = (0..n).map(|i| format!("=== view {{#v{i} src=d{i}.geml#t limit=1}}\n===\n\n")).collect();
    let d = timed(20, "40 views over 40 borrowed documents", || read(&views));
    let fit = BORROWED_CELLS / (2 * cells);
    assert_eq!(geml::diagnostic_codes(&d), vec!["table-too-large:error"; n - fit]);
    let rows: Vec<usize> = d
        .children
        .iter()
        .filter_map(|it| match it {
            geml::model::Item::Block(b) => Some(b.table.as_ref().map_or(0, |t| t.rows.len())),
            _ => None,
        })
        .collect();
    assert_eq!(rows, [vec![1; fit], vec![0; n - fit]].concat());

    // A document read in its own right has the whole budget, and a borrowed
    // relation that has no rows of its own is not one the budget cut.
    let alone = geml::parse_with(&h.files["d0.geml"], &geml::Options { name: "d0.geml".into(), host: Some(&h), ..Default::default() });
    assert!(alone.diagnostics.is_empty());
    assert!(read("=== diagram {format=geml-chart type=bar data=none.geml#t x=c0 y=c1}\n===\n").diagnostics.is_empty());
}

/// A row is padded to the column count, and a record that lacks a key has an
/// empty cell there: a thousand records of one distinct key each are a
/// million cells. Each a struct of its own, they were 100 MB for 11 KB of
/// text, once for the block and once for every view of it. A row holds its
/// cells by pointer, and every cell with no content is one allocation.
#[test]
fn round_7_empty_cells_are_one_allocation() {
    use geml::model::{Cell, Inline, Item, Table};
    use std::sync::Arc;
    fn table<'a>(d: &'a geml::Document, id: &str) -> &'a Table {
        let found = d.children.iter().find_map(|it| match it {
            Item::Block(b) if b.id.as_deref() == Some(id) => b.table.as_ref(),
            _ => None,
        });
        found.unwrap_or_else(|| panic!("no table `{id}`"))
    }
    let empty = Cell::empty();
    let shared = |c: &Arc<Cell>| Arc::ptr_eq(c, &empty);

    // A ragged body: the cells a short row is padded with, and the ones
    // written empty, are the same cell; one with content is its own.
    let d = geml::parse("=== table {#t format=csv}\nA,B,C\n1\n2,x\n,,\n3,y,z,past\n===\n");
    let t = table(&d, "t");
    assert_eq!(geml::project(&d), r#"table(["A","B","C"] ["1","",""] ["2","x",""] ["","",""] ["3","y","z"])"#);
    assert_eq!(geml::diagnostic_codes(&d), ["ragged-table-row:warning"; 3]);
    let which: Vec<Vec<bool>> = t.rows.iter().map(|r| r.iter().map(shared).collect()).collect();
    assert_eq!(which, [[false, true, true], [false, false, true], [true, true, true], [false, false, false]]);
    assert!(Arc::ptr_eq(&t.rows[0][1], &t.rows[1][2]) && !Arc::ptr_eq(&t.rows[0][0], &t.rows[1][0]));

    // A record array: a key a record lacks, a `null` and an empty string. The
    // view over it holds the same cells, and what it computes is put in place
    // of one, never written into it.
    let src = "=== data {#d format=json}\n[{\"a\":1},{\"b\":\"\"},{\"c\":null,\"a\":2}]\n===\n\n=== view {#v src=#d compute=\"S = a + 1; T = nope\"}\n===\n";
    let d = geml::parse(src);
    let v = table(&d, "v");
    assert_eq!(geml::project(&d).split(" view(").nth(1), Some(r#"["a","b","c","S","T"] ["1","","","2",""] ["","","","1",""] ["2","","","3",""])"#));
    let which: Vec<Vec<bool>> = v.rows.iter().map(|r| r.iter().map(shared).collect()).collect();
    assert_eq!(which, [[false, true, true, false, true], [true, true, true, false, true], [false, true, true, false, true]]);
    assert_eq!(*empty, Cell { text: String::new(), num: None, inlines: None });

    // A cell with inline content is resolved for the table and for the view
    // that shares it, each in a cell of its own.
    let d = geml::parse("=== table {#t format=csv}\nA,B\n[[#t[1][\"B\"]]],x\n===\n\n=== view {#v src=#t}\n===\n");
    let said = |id: &str| match table(&d, id).rows[0][0].inlines.as_deref() {
        Some([Inline::AutoRef { value, .. }]) => value.clone(),
        other => panic!("{other:?}"),
    };
    assert_eq!((said("t"), said("v")), (Some("x".to_string()), Some("x".to_string())));
    assert!(!Arc::ptr_eq(&table(&d, "t").rows[0][0], &table(&d, "v").rows[0][0]));
    assert!(Arc::ptr_eq(&table(&d, "t").rows[0][1], &table(&d, "v").rows[0][1]), "a plain cell is the source's");

    // The payload: a million cells, all but the thousand on the diagonal the one empty cell.
    let records = (0..1000).map(|i| format!("{{\"k{i}\":1}}")).collect::<Vec<_>>().join(",");
    let d = timed(10, "1000 records of one distinct key each", || {
        geml::parse(&format!("=== data {{#d format=json}}\n[{records}]\n===\n\n=== view {{#v src=#d}}\n===\n"))
    });
    let cells = || table(&d, "v").rows.iter().flatten();
    assert_eq!((cells().count(), cells().filter(|c| shared(c)).count()), (1_000_000, 999_000));

    // The model still crosses threads.
    fn crosses<T: Send + Sync>() {}
    crosses::<geml::Document>();
}

#[test]
fn round_7_a_substituted_value_is_text_and_is_gated_like_what_was_written() {
    use geml::model::{Inline, Item};
    let inlines = |src: &str| -> Vec<Inline> {
        let d = geml::parse(src);
        let found = d.children.iter().rev().find_map(|it| match it {
            Item::Paragraph(p) => Some(p.inlines.clone()),
            _ => None,
        });
        found.expect("a paragraph")
    };
    let doc = |v: &str, body: &str| format!("=== meta\nv = {}\nk = \"a\"\n===\n\n=== note {{#a}}\nx\n===\n\n{body}\n", json::quote(v));

    // No character of a value is markup, and none closes anything.
    assert_eq!(inlines(&doc("*b* [t](#a) `c`", "x {{v}} y")), vec![Inline::Text("x *b* [t](#a) `c` y".into())]);
    match inlines(&doc("a]b", "[{{v}}](#a)")).as_slice() {
        [Inline::Link { children, anchor, .. }] => {
            assert_eq!(children, &vec![Inline::Text("a]b".into())]);
            assert_eq!(anchor.as_deref(), Some("a"));
        }
        other => panic!("{other:?}"),
    }
    // A destination carries it — and a value that spells a scheme outside the
    // allowlist is blanked there exactly as one written in the document is.
    match inlines(&doc("javascript:alert(1)", "[t]({{v}}) [u](https://e.test/{{k}}/)")).as_slice() {
        [Inline::Link { href: bad, .. }, Inline::Text(_), Inline::Link { href: good, .. }] => {
            assert!(bad.as_deref().unwrap_or_default().is_empty(), "{bad:?}");
            assert_eq!(good.as_deref(), Some("https://e.test/a/"));
        }
        other => panic!("{other:?}"),
    }
    // Text with many marks is read once: a target that holds one is cut from
    // the expanded text by index, not rebuilt for every `[[` that fails. A
    // scheme before the `#` makes each of 6,000 nested openers fail.
    let nested = format!("{}{{{{v}}}}{}", "[[a:".repeat(6000), "]]".repeat(6000));
    let d = timed(3000, "6,000 failing openers around one mark", || geml::parse(&doc("#x", &nested)));
    assert!(d.diagnostics.iter().all(|x| x.code != "unresolved-reference"), "a target with a scheme is no reference");
    let many = "[[{{v}}]] ".repeat(4000);
    let d = timed(3000, "4,000 references by value", || geml::parse(&doc("#a", &many)));
    assert!(d.diagnostics.is_empty(), "{:?}", d.diagnostics.first());
}
