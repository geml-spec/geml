//! `table` (§6): the visual pipe form and the delimited data form, read into
//! one model.

use std::cell::Cell as Counter;
use std::sync::Arc;

use crate::bounds::{BORROWED_CELLS, TABLE_CELLS};
use crate::diag::Diags;
use crate::host::Host;
use crate::inline::{parse_inline, InlineCtx};
use crate::json::Value;
use crate::model::{Align, Block, Cell, Mode, Row, Table};
use crate::uni::trim_ws;

/// Spreadsheet column letters: A … Z, AA, AB, ….
pub fn letter(mut i: usize) -> String {
    let mut s = Vec::new();
    loop {
        s.push((b'A' + (i % 26) as u8) as char);
        if i < 26 {
            break;
        }
        i = i / 26 - 1;
    }
    s.iter().rev().collect()
}

/// Split one visual row: outer pipes stripped, `\|` a literal pipe, every
/// other pipe a separator; each cell trimmed of `White_Space`.
pub(crate) fn split_visual(line: &str) -> Vec<String> {
    let t = trim_ws(line);
    let chars: Vec<char> = t.chars().collect();
    let mut cells = Vec::new();
    let mut cur = String::new();
    let mut i = usize::from(chars.first() == Some(&'|'));
    let mut ended_on_pipe = false;
    while i < chars.len() {
        ended_on_pipe = false;
        if chars[i] == '\\' && chars.get(i + 1) == Some(&'|') {
            cur.push('|');
            i += 2;
            continue;
        }
        if chars[i] == '|' {
            cells.push(std::mem::take(&mut cur));
            ended_on_pipe = true;
            i += 1;
            continue;
        }
        cur.push(chars[i]);
        i += 1;
    }
    if !ended_on_pipe {
        cells.push(cur);
    }
    cells.iter().map(|c| trim_ws(c).to_string()).collect()
}

/// A separator cell's alignment: a colon on the left, the right, or both.
fn align_of(cell: &str) -> Option<Align> {
    match (cell.starts_with(':'), cell.ends_with(':')) {
        (true, true) => Some(Align::Center),
        (false, true) => Some(Align::Right),
        (true, false) => Some(Align::Left),
        (false, false) => None,
    }
}

pub(crate) fn is_separator(cells: &[String]) -> bool {
    !cells.is_empty()
        && cells.iter().all(|c| {
            let c = c.strip_prefix(':').unwrap_or(c);
            let c = c.strip_suffix(':').unwrap_or(c);
            !c.is_empty() && c.bytes().all(|b| b == b'-')
        })
}

/// A cell's inline content, or `None` when it is the cell's text. Most cells
/// are plain — a number, a word — and a cell holds no line break, so one with
/// no character that opens an inline construct is its text: a relation of a
/// million cells is neither run through the inline parser nor copied a second
/// time.
fn cell_inlines(text: &str, cx: &mut InlineCtx) -> Option<Vec<crate::model::Inline>> {
    if !text.contains(['`', '$', '{', '!', '[', '\\', '*', '_', '~']) {
        return None;
    }
    Some(parse_inline(text, cx))
}

/// Whether a `src=` names a block (`#id`, `doc.geml#id`) rather than a file.
pub fn names_block(src: &str) -> bool {
    src.starts_with('#') || src.to_ascii_lowercase().contains(".geml#")
}

/// Whether a data-form body's first row is its header (§6): `header=` is a
/// boolean, on by default; `false` and `0` turn it off, and any other value
/// reads as the default.
pub(crate) fn header_wanted(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(false)) => false,
        Some(Value::Number(n)) if *n == 0.0 => false,
        Some(Value::String(s)) if matches!(s.as_str(), "0" | "false") => false,
        _ => true,
    }
}

/// §9.2: the cells one document reads into its relations from anywhere but
/// its own text, summed against `BORROWED_CELLS`.
#[derive(Default)]
pub struct Borrowed(Counter<usize>);

impl Borrowed {
    /// Book `cells`, and say whether they fit. A relation that does not is
    /// `table-too-large` and keeps no rows.
    pub fn take(&self, cells: usize, line: usize, what: &str, diags: &mut Diags) -> bool {
        let total = self.0.get().saturating_add(cells);
        self.0.set(total);
        if total <= BORROWED_CELLS {
            return true;
        }
        diags.push("table-too-large", line, format!("{what} takes this document past {BORROWED_CELLS} cells read from elsewhere (§9.2); it keeps no rows"));
        false
    }

    /// Whether the budget is spent, in which case the relation is refused
    /// before its source is read or copied.
    pub fn spent(&self, line: usize, what: &str, diags: &mut Diags) -> bool {
        self.0.get() >= BORROWED_CELLS && !self.take(0, line, what, diags)
    }

    /// `t` booked: its rows kept when they fit, dropped when they do not.
    pub fn book(&self, mut t: Table, line: usize, what: &str, diags: &mut Diags) -> Table {
        if !self.take(t.columns.len().saturating_mul(t.rows.len()), line, what, diags) {
            t.rows.clear();
        }
        t
    }
}

/// Read a `table` block into its model. A local `src=` file is read through
/// the host at build time and parsed as the body would be (§6); `None` when the
/// data is remote (the renderer fetches it), when there is no host to read it
/// through, or when it cannot be read. `markdown`: the document is Markdown,
/// and its cells are read as Markdown's inline content.
pub fn read_table(b: &Block, diags: &mut Diags, host: Option<(&dyn Host, &str)>, budget: &Borrowed, markdown: bool) -> Option<Table> {
    let line = b.line;
    if let Some(src) = b.attr_text("src") {
        if b.has_body() {
            diags.push("table-src-and-body", line, "a table carries both `src=` and an inline body");
        }
        if names_block(&src) {
            diags.push("table-source-is-block", line, format!("`src={src}` names a block; a relation derived from another block is a `view`"));
            return None;
        }
        let what = format!("`src={src}`");
        if host.is_some() && budget.spent(line, &what, diags) {
            return Some(Table::default());
        }
        return match read_data_file("src", &src, host, line, diags) {
            Some(text) => table_from_lines(b, &file_lines(&text), None, markdown, diags).map(|t| budget.book(t, line, &what, diags)),
            // §6: a file that cannot be read, or a disallowed scheme, leaves the
            // table empty; a remote file is the renderer's, and a parse with no
            // host reads nothing, so neither has a model yet.
            None => unread(&src, host),
        };
    }
    table_from_lines(b, &b.raw, Some(b.body_start), markdown, diags)
}

/// The model of a table whose data file was not read: empty when it was
/// refused or could not be read (§6), absent when it is remote or there is no
/// host to read it through.
fn unread(src: &str, host: Option<(&dyn Host, &str)>) -> Option<Table> {
    let remote = matches!(crate::inline::scheme_of(src).as_deref(), Some("http") | Some("https"));
    (!remote && host.is_some()).then(Table::default)
}

fn file_lines(text: &str) -> Vec<String> {
    text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_string()).collect()
}

/// The text of a data file a table, a view or a chart names (§6): `None` for
/// a remote one (the renderer fetches it) and for a local one with no host to
/// read it through; `None` with `unresolvable-table-source` for a disallowed
/// scheme or a file that cannot be read. The suffix does not matter — what
/// decides how the text is read is `format=`, or for a view's or a chart's
/// file the suffix rule of `table_from_file`. `attr` names the attribute for
/// the message (`src`, `data`).
pub fn read_data_file(attr: &str, src: &str, host: Option<(&dyn Host, &str)>, line: usize, diags: &mut Diags) -> Option<String> {
    match crate::inline::scheme_of(src) {
        Some(sch) if sch == "http" || sch == "https" => None,
        Some(_) => {
            diags.push("unresolvable-table-source", line, format!("`{attr}={src}` names a URL scheme a table source may not use"));
            None
        }
        None => {
            // No resolver: the file is not read, and that is said — as for a
            // reference into another document (Appendix A).
            let Some((host, from)) = host else {
                diags.push("unchecked-cross-document-reference", line, format!("`{attr}={src}` was not read: no document resolver was given"));
                return None;
            };
            let text = crate::host::read_from(host, from, src);
            if text.is_none() {
                diags.push("unresolvable-table-source", line, format!("`{attr}={src}` could not be read"));
            }
            text
        }
    }
}

// ── Delimited text (§6 (b)) ──────────────────────────────────────────────
//
// What this crate knows about `csv` and `tsv` as text is in the three
// functions below, and both homes of the format use them: a `table`'s data
// body, and a `data` block's `csv`/`tsv` body (§3.2). One reader, so the
// same bytes give both the same rows and cells; what differs is what a cell
// becomes — inline content in a table, a string in a record.

/// A delimited format's own delimiter (§6): `,` for `csv`, a tab for `tsv`.
pub fn natural_delimiter(format: &str) -> char {
    if format == "tsv" {
        '\t'
    } else {
        ','
    }
}

/// The character a table's data body splits on (§6): its format's own
/// delimiter unless `delim=` names another single one — one character being
/// one code point, and a value written as a number the character it spells.
/// `Err` is the format's own delimiter with what `delim=` wrote, when that is
/// not exactly one character: the reader reports it and splits on the natural
/// one. The ONE place the delimiter is decided — the reader calls it, and so
/// does whatever writes a cell or prints a row back (`edit/coord.rs`), so a
/// write lands where a read finds it.
pub fn table_delimiter(format: &str, delim: Option<&Value>) -> Result<char, (char, String)> {
    let natural = natural_delimiter(format);
    let Some(written) = delim else { return Ok(natural) };
    let s = written.scalar_text().unwrap_or_default();
    let mut cs = s.chars();
    match (cs.next(), cs.next()) {
        (Some(c), None) => Ok(c),
        _ => Err((natural, s)),
    }
}

/// The delimited format a data file's suffix names (§6.1, §7.1): `tsv` for
/// `.tsv`, `csv` for any other.
pub fn delimited_format_of(path: &str) -> &'static str {
    if path.to_ascii_lowercase().ends_with(".tsv") {
        "tsv"
    } else {
        "csv"
    }
}

/// The rows of a delimited body: every non-blank line, split on `sep` and on
/// nothing else, each cell trimmed of `White_Space`, with the 0-based index
/// of the line it stood on.
pub fn delimited_rows<'a>(lines: impl Iterator<Item = &'a str> + 'a, sep: char) -> impl Iterator<Item = (usize, Vec<String>)> + 'a {
    lines.enumerate().filter(|(_, l)| !trim_ws(l).is_empty()).map(move |(k, l)| (k, l.split(sep).map(|c| trim_ws(c).to_string()).collect()))
}

/// A delimited file read as a relation (§6.1, §7.1): its format from its
/// suffix, its first row the header, parsed as a table body would be.
pub fn table_from_file(attr: &str, src: &str, host: Option<(&dyn Host, &str)>, line: usize, markdown: bool, diags: &mut Diags) -> Option<Table> {
    let text = read_data_file(attr, src, host, line, diags)?;
    let format = delimited_format_of(src);
    let b = Block {
        type_name: "table".into(),
        id: None,
        classes: vec![],
        attrs: vec![("format".into(), Value::String(format.into()))],
        mode: Mode::Raw,
        raw: vec![],
        children: vec![],
        data: vec![],
        value: None,
        deferred: false,
        table: None,
        line,
        body_start: line,
        body_end: line,
        end: line,
    };
    table_from_lines(&b, &file_lines(&text), None, markdown, diags)
}

/// One value of a record, as the cell it is in the relation (§6.1): a string
/// as it stands, a number or a boolean as JSON writes it, a map or a sequence
/// as its JSON text with sorted keys, and nothing for `null` or a key the
/// record lacks. Plain text, never inline content. A string that spells a
/// number is a number, as the same text is in a table cell.
fn record_cell(v: Option<&Value>) -> Arc<Cell> {
    let (text, num) = match v {
        None | Some(Value::Null) => (String::new(), None),
        Some(Value::String(s)) => (s.clone(), crate::num::parse_bare_number(trim_ws(s))),
        Some(Value::Number(n)) => (crate::num::es_string(*n), Some(*n)),
        Some(Value::Bool(b)) => (b.to_string(), None),
        Some(nested) => (crate::json::canonical(nested), None),
    };
    Cell { text, num, inlines: None }.shared()
}

/// §6.1: a record array — a non-empty sequence of maps — read as a relation.
/// Its columns are the records' keys, each where the body first writes it; a
/// record is one row. `Err` says why a value is no record array. A relation
/// past `table-cells` is reported as a table's is and keeps its columns and
/// no rows: N records of one distinct key each are N × N cells of a few
/// kilobytes' input.
pub fn record_relation(value: &Value, line: usize, diags: &mut Diags) -> Result<Table, String> {
    let made = read_records(value)?;
    made.report(line, diags);
    Ok(made.table)
}

/// A record array read as a relation, kept so that it is built once for a
/// block however many views and charts read it: R records of R keys are R × R
/// cells, and V readers that each built their own were V × R × R.
#[derive(Debug, Clone)]
pub struct RecordRelation {
    pub table: Table,
    /// Its columns and rows when together they are past `table-cells`; the
    /// table then keeps no rows.
    pub over: Option<(usize, usize)>,
}

impl RecordRelation {
    /// Say `table-too-large` at `line`, when it is.
    pub fn report(&self, line: usize, diags: &mut Diags) {
        if let Some((columns, rows)) = self.over {
            too_large(columns, rows, line, diags);
        }
    }
}

/// `record_relation` without its diagnostic, which is each reader's own to make.
pub fn read_records(value: &Value) -> Result<RecordRelation, String> {
    let recs = match value {
        Value::Array(recs) if !recs.is_empty() => recs,
        _ => return Err("its value is not a non-empty record array".into()),
    };
    let mut columns: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for (n, r) in recs.iter().enumerate() {
        let Value::Object(m) = r else { return Err(format!("record {} is not a map", n + 1)) };
        for (k, _) in m {
            if seen.insert(k.as_str()) {
                columns.push(k.clone());
            }
        }
    }
    if columns.len().saturating_mul(recs.len()) > TABLE_CELLS {
        let over = Some((columns.len(), recs.len()));
        return Ok(RecordRelation { table: Table::new(columns, vec![], None), over });
    }
    let rows = recs
        .iter()
        .map(|r| {
            // Looked up through one map per record, so a record of many keys
            // is not searched once for every column.
            let members: &[(String, Value)] = if let Value::Object(m) = r { m } else { &[] };
            let by_key: std::collections::HashMap<&str, &Value> = members.iter().map(|(k, v)| (k.as_str(), v)).collect();
            columns.iter().map(|c| record_cell(by_key.get(c.as_str()).copied())).collect()
        })
        .collect();
    Ok(RecordRelation { table: Table::new(columns, rows, None), over: None })
}

/// §6, §9.2: a table or view holds at most `TABLE_CELLS` cells — its columns
/// times its body rows, padded cells included. One that would hold more is
/// `table-too-large` and keeps no rows: a header of a few thousand columns over
/// a few thousand one-cell rows is a few kilobytes of input and, padded, a few
/// hundred megabytes of cells.
pub fn too_large(columns: usize, rows: usize, line: usize, diags: &mut Diags) -> bool {
    let over = columns.saturating_mul(rows) > TABLE_CELLS;
    if over {
        diags.push("table-too-large", line, format!("{columns} columns × {rows} rows is more than {TABLE_CELLS} cells; no rows are kept"));
    }
    over
}

/// A table body — the block's own lines, or a data file's — read into the
/// model under the block's `format=`, `header=` and `delim=`. `rows_from` is
/// the 1-based line of the first body line, or `None` when the lines come from
/// a file and every row diagnostic points at the block. Each cell is read as
/// inline content (§5), without `{{key}}`; what it references is resolved
/// with the document's, at the block's line.
fn table_from_lines(b: &Block, body_lines: &[String], rows_from: Option<usize>, markdown: bool, diags: &mut Diags) -> Option<Table> {
    let line = b.line;
    let format = b.attr_text("format");
    let data_format = match format.as_deref() {
        Some(f @ ("csv" | "tsv")) => Some(f),
        None => None,
        Some(other) => {
            diags.push("unknown-table-format", line, format!("`format={other}` is not a table format; the body is read as a pipe grid"));
            None
        }
    };
    let delim = match (data_format, b.attr("delim")) {
        (Some(f), written) => Some(table_delimiter(f, written).unwrap_or_else(|(natural, s)| {
            diags.push("bad-table-delimiter", line, format!("`delim={s}` is not exactly one character"));
            natural
        })),
        (None, Some(_)) => {
            diags.push("ignored-table-delimiter", line, "`delim=` applies to a data format; this table has none");
            None
        }
        (None, None) => None,
    };
    // (row text cells, line number)
    let at = |k: usize| rows_from.map_or(line, |s| s + k);
    let mut rows: Vec<(Vec<String>, usize)> = match delim {
        Some(d) => delimited_rows(body_lines.iter().map(String::as_str), d).map(|(k, cells)| (cells, at(k))).collect(),
        None => body_lines.iter().enumerate().filter(|(_, l)| !trim_ws(l).is_empty()).map(|(k, l)| (split_visual(l), at(k))).collect(),
    };
    type Rows = Vec<(Vec<String>, usize)>;
    let mut align: Vec<Option<Align>> = Vec::new();
    let (header, body): (Option<Vec<String>>, Rows) = if delim.is_some() {
        if header_wanted(b.attr("header")) && !rows.is_empty() {
            let h = rows.remove(0).0;
            (Some(h), rows)
        } else {
            (None, rows)
        }
    } else {
        // The header is the row just above the first separator row, and every
        // row below it is a body row; with no separator row there is no header.
        match rows.iter().position(|(c, _)| is_separator(c)) {
            None => (None, rows),
            Some(s) => {
                align = rows[s].0.iter().map(|c| align_of(c)).collect();
                let body = rows.split_off(s + 1);
                (if s > 0 { Some(rows.swap_remove(s - 1).0) } else { None }, body)
            }
        }
    };
    let width = match &header {
        Some(h) => h.len(),
        // A header-less grid whose separator row stands over no rows takes
        // its width from the separator.
        None if body.is_empty() => align.len(),
        None => body.iter().map(|(c, _)| c.len()).max().unwrap_or(0),
    };
    let columns: Vec<String> = match header {
        Some(h) => h,
        None => (0..width).map(letter).collect(),
    };
    // Judged before a cell is padded or a row is said to be ragged: the rows are not kept.
    if too_large(columns.len(), body.len(), line, diags) {
        return Some(Table { columns, rows: vec![], summary: None, align });
    }
    let mut rows_out: Vec<(Vec<String>, usize)> = Vec::with_capacity(body.len());
    for (mut cells, at) in body {
        if cells.len() != width {
            diags.push("ragged-table-row", at, format!("this row has {} cells and the table has {} columns", cells.len(), width));
            cells.truncate(width);
        }
        rows_out.push((cells, at));
    }
    let mut cx = InlineCtx::new(&[], diags, line).with_markdown(markdown).without_interpolation();
    let out_rows = rows_out
        .into_iter()
        .map(|(cells, _)| {
            let mut row: Row = cells
                .into_iter()
                .map(|c| {
                    let inlines = cell_inlines(&c, &mut cx);
                    Cell { inlines, ..Cell::text(c) }.shared()
                })
                .collect();
            // A short row is padded to the column count, each time with the
            // one empty cell.
            row.resize(width, Cell::empty());
            row
        })
        .collect();
    Some(Table { columns, rows: out_rows, summary: None, align })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_cell_is_its_text() {
        let meta = Vec::new();
        let mut diags = Diags::default();
        for t in ["", "1", "-2.5e3", "plain words", "a: b; c, d", "x < y & z > w", "50%", "#hash", "a|b", "=sum", "\u{3000}全角"] {
            let mut cx = InlineCtx::new(&meta, &mut diags, 1).without_interpolation();
            assert_eq!(cell_inlines(t, &mut cx), None, "{t:?}");
            let text = if t.is_empty() { vec![] } else { vec![crate::model::Inline::Text(t.to_string())] };
            assert_eq!(parse_inline(t, &mut cx), text, "{t:?}");
        }
    }

    #[test]
    fn delimited_text_has_one_reader() {
        assert_eq!((natural_delimiter("csv"), natural_delimiter("tsv")), (',', '\t'));
        assert_eq!((delimited_format_of("a.TSV"), delimited_format_of("a.csv"), delimited_format_of("a")), ("tsv", "csv", "csv"));
        // Blank lines are no rows, a cell is trimmed of `White_Space`, and a
        // quoted delimiter still splits.
        let rows: Vec<_> = delimited_rows([" a , b", "", "\u{3000}", "1,\"x, y\""].into_iter(), ',').collect();
        let s = |v: &[&str]| v.iter().map(|c| c.to_string()).collect::<Vec<_>>();
        assert_eq!(rows, vec![(0, s(&["a", "b"])), (3, s(&["1", "\"x", "y\""]))]);
        assert_eq!(delimited_rows(["k\tv, w"].into_iter(), '\t').collect::<Vec<_>>(), vec![(0, s(&["k", "v, w"]))]);
        // The delimiter is decided once, for the reader and for a writer: the
        // format's own, or the one character `delim=` names — a `tsv` body's
        // too, one code point, a number as the character it spells.
        let d = |f: &str, v: Option<Value>| table_delimiter(f, v.as_ref());
        assert_eq!((d("csv", None), d("tsv", None)), (Ok(','), Ok('\t')));
        assert_eq!(d("tsv", Some(Value::String(";".into()))), Ok(';'));
        assert_eq!(d("csv", Some(Value::String("😀".into()))), Ok('😀'));
        assert_eq!(d("csv", Some(Value::Number(0.0))), Ok('0'));
        assert_eq!(d("tsv", Some(Value::String("ab".into()))), Err(('\t', "ab".into())));
        assert_eq!(d("csv", Some(Value::String(String::new()))), Err((',', String::new())));
        assert_eq!(d("csv", Some(Value::Array(vec![]))), Err((',', String::new())));
    }

    #[test]
    fn letters_and_rows() {
        assert_eq!(letter(0), "A");
        assert_eq!(letter(25), "Z");
        assert_eq!(letter(26), "AA");
        assert_eq!(letter(27), "AB");
        assert_eq!(letter(701), "ZZ");
        assert_eq!(letter(702), "AAA");
        assert_eq!(split_visual("| `asc \\| desc` | b |"), vec!["`asc | desc`", "b"]);
        assert_eq!(split_visual("a | b"), vec!["a", "b"]);
        assert_eq!(split_visual("| a | b \\|"), vec!["a", "b |"]);
        assert!(is_separator(&["---".into(), ":-:".into(), "--:".into()]));
        assert!(!is_separator(&["-a-".into()]) && !is_separator(&[]) && !is_separator(&[":".into()]));
        assert!(names_block("#t") && names_block("x.geml#t") && !names_block("rows.csv"));
        assert!(header_wanted(Some(&Value::String("yes".into()))) && !header_wanted(Some(&Value::String("0".into()))));
        assert!(!header_wanted(Some(&Value::String("false".into()))) && !header_wanted(Some(&Value::Number(0.0))));
        assert!(header_wanted(Some(&Value::Bool(true))) && !header_wanted(Some(&Value::Bool(false))));
        // §6: any other value reads as the default, which is on.
        assert!(header_wanted(None) && header_wanted(Some(&Value::Null)) && header_wanted(Some(&Value::String("no".into()))));
    }
}
