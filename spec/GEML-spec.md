# GEML — General Expressive Markup Language

*English | [中文](GEML-spec_CN.md)*

## Specification (Stable)

| Field | Value |
|-------|-------|
| Working name | GEML (General Expressive Markup Language) |
| Version | 1.0 |
| Status | Stable |
| File extension | `.geml` |

---

## Abstract

GEML is a plain-text markup language for structured, expressive documents.
A GEML file remains fully legible as plain text, expresses every kind of
structured content (code, diagrams, tables, mathematics, callouts) through a
single typed-block primitive, makes each block addressable by a stable id with
build-time reference checking, and hosts external diagram DSLs without defining
a diagram language of its own. This document specifies the document model, the
syntax of blocks, attributes, inline content and references, and the
requirements a conforming processor must satisfy.

## Contents

0. [Preliminaries](#0-preliminaries)
1. [Constraints](#1-constraints)
2. [Document model](#2-document-model)
3. [Typed-block primitive](#3-typed-block-primitive)
4. [Attributes and identifiers](#4-attributes-and-identifiers)
5. [Inline content and links](#5-inline-content-and-links)
6. [Tables](#6-tables)
7. [Graphics](#7-graphics)
8. [Conformance](#8-conformance)
9. [Security and resource limits](#9-security-and-resource-limits)

[Appendix A: Diagnostic catalogue](#appendix-a-diagnostic-catalogue) ·
[Appendix B: Syntax inventory](#appendix-b-syntax-inventory-non-normative)

## Conventions

The key words **MUST**, **MUST NOT**, **MAY**, and **SHOULD** in this document
are to be interpreted as requirement levels: **MUST** and **MUST NOT** denote an
absolute requirement or prohibition, **SHOULD** denotes a recommendation, and
**MAY** denotes an optional, permitted behaviour. Throughout this document,
"§*n*" refers to the section bearing that number.

Text marked *non-normative* is explanatory and imposes no requirement. Examples
are non-normative unless they appear in the conformance suite (§8.4).

This English text is the **normative** version of the specification.
Translations (such as [中文](GEML-spec_CN.md)) are informative: where a
translation and this document disagree, this document governs.

---

## 0. Preliminaries

This section defines the character-level input to a GEML processor. Every rule
in §1–§9 is stated over the **normalized character stream** defined in §0.5.

### 0.1 Character encoding

A `.geml` file MUST be encoded in **UTF-8**. A processor MUST NOT attempt to
detect, or accept, any other encoding.

*Rationale (non-normative):* unlike a format that is only ever rendered, GEML
carries build-time identity — block ids, cross-document references, and the
SHA-256 content hashes of the `.gemlhistory` sidecar. Those are defined over
bytes, so a document that round-trips through a second encoding is a different
document, and its version history no longer verifies.

A processor MUST decode with UTF-8 replacement semantics: an ill-formed byte
sequence is decoded as U+FFFD REPLACEMENT CHARACTER. It MUST NOT fall back to
re-interpreting the input in another encoding.

A **character** is a Unicode code point. Code points that do not correspond to
a character in an intuitive sense (combining marks, for example) still count as
characters throughout this document.

### 0.2 Byte order mark

If the decoded input begins with U+FEFF, that single character MUST be removed
before parsing. Exactly one leading U+FEFF is removed; a second one, or a
U+FEFF anywhere else in the document, is ordinary content.

### 0.3 Lines and line endings

A **line ending** is a line feed (U+000A), a carriage return (U+000D) not
followed by a line feed, or a carriage return followed by a line feed.

A **line** is a sequence of zero or more characters other than U+000A and
U+000D, followed by a line ending or by the end of the input. The line ending
that ends the input begins no further line: `a` followed by U+000A is one
line, not that line and an empty one — so the body of a block that is never
closed (`unterminated-block`, Appendix A.1) ends with its last line.

A **blank line** is a line containing no characters, or containing only spaces
(U+0020) and tabs (U+0009).

Every line ending MUST be normalized to a single U+000A before parsing. A
processor MUST NOT let the choice of line ending change the document model: the
same document written with CRLF and with LF MUST produce identical models.

*Note (non-normative):* the `.gemlhistory` sidecar records the file's dominant
line ending separately, so restoring a revision reproduces the original bytes.
Normalization governs *parsing*, not storage.

### 0.4 Insecure characters

U+0000 MUST be replaced with U+FFFD.

*Rationale (non-normative):* a NUL truncates the document for any downstream
consumer that handles it as a C string. A document MUST NOT be able to make one
tool in a pipeline see less content than the parser saw.

### 0.5 Normalized input

A processor MUST apply exactly the following, in order, before parsing:

1. decode as UTF-8, ill-formed sequences becoming U+FFFD (§0.1);
2. remove one leading U+FEFF (§0.2);
3. replace every line ending with U+000A (§0.3);
4. replace U+0000 with U+FFFD (§0.4).

The result is the **normalized character stream**. Each step rewrites
characters only *within* a line — none splits or joins one — so the line count
of the normalized stream equals that of the input. A processor MAY therefore
address the original bytes by line index, which is what makes block-level
editing (`geml get`/`set`) byte-faithful for the untouched part of a file.

### 0.6 Media type, extension and fragment identifiers

| | |
|---|---|
| File extension | `.geml` (version sidecar: `.gemlhistory`) |
| Media type | `text/vnd.geml` — [registered with IANA](https://www.iana.org/assignments/media-types/text/vnd.geml) on 2026-10-26 |
| `charset` parameter | `UTF-8` is the only permitted value, and SHOULD be omitted as redundant with §0.1 |
| Fragment identifier | a block `id`, or a prose address derived from two block ids (§4) |

`text/vnd.geml` is registered with IANA in the vendor tree (RFC 6838 §3.2), the
tree open to a specification published outside a standards body; the
[registration](https://www.iana.org/assignments/media-types/text/vnd.geml) names
this document as the published specification and the GEML project as change
controller. The standards-tree name `text/geml` can be applied for only if this
specification is published through the IETF; until then `text/vnd.geml` is the
only media type for GEML. A fragment
identifier on a `.geml` resource denotes the block bearing that `id`, matching
the reference syntax of §5.2 — `other.geml#budget` names the same block whether
it is written as a GEML reference or as a URL. It may also denote **prose** — the text between two blocks, which bears no `id`
of its own — by the address §4 derives for it. A processor MUST resolve both, and the reason is §8.2(5): an
unresolved reference is an error, so a fragment one processor understands and
another does not is the same document building in one and failing in the other.

*Note (non-normative):* the two extensions distinguish a document's **role**,
not its format. A `.gemlhistory` sidecar is a complete, valid GEML document: it
declares its vocabulary in `=== meta` like any other
(`profile = "geml-history/v1"`) and validates with no diagnostics. The separate
name exists so tools can route the two apart — a directory walk that collects
documents takes `.geml` and leaves the sidecar, whose keyframe mirrors the live
file and whose blobs hold superseded text, so sweeping it in answers every
search twice and with content that is no longer there. Tooling that recognizes
`.geml` for highlighting, rendering or parsing can treat `.gemlhistory`
identically; neither name is a vocabulary declaration, which §8.6.2(2) rules out
and the sidecar's own `profile` line makes unnecessary.

---

## 1. Constraints

This section states the design constraints that govern the rest of the
specification.

1. A `.geml` file MUST be fully readable as plain text without rendering.
2. Code, diagrams, tables, math and callouts MUST share the single typed-block
   primitive (§3); no per-content grammar.
3. Every addressable block — a heading or a typed block (§2) — MAY carry a
   stable `id`; references MUST be resolved and validated at build time (§5).
4. Graphics MUST embed an external DSL; the format defines the hosting protocol
   only, never a diagram language (§7).
5. There is no raw-HTML escape hatch; semantics are not tied to any backend.
6. Headings use ATX `#` only. Setext headings and `---`/`===` thematic-break or
   frontmatter rules are not part of GEML.

---

## 2. Document model

A document is a sequence of **blocks**, in two shapes:

- **Unfenced blocks** — paragraphs, headings, and lists; their body is parsed as
  inline GEML.
- **Typed blocks** — fenced; their body handling is decided by the block *type*
  (raw, flow or data — §3).

A heading or a typed block MAY carry an **attribute object** `{#id .class key=val}`
(§4). Paragraphs and lists carry none: a trailing `{…}` on a paragraph is literal
text, and prose that needs an id goes in a `text` block (§3). Inline content exists
only inside unfenced blocks.

### 2.1 Paragraphs

A **paragraph** is a sequence of one or more non-blank lines of text. A paragraph is interrupted (ended) by any of the following constructs appearing at the start of a line:

- A blank line.
- A heading line.
- A list item marker line.
- A typed-block fence (`===`).
- A `%%` comment line.


Any line that does not match these interrupting constructs is a `text-line` and continues the paragraph.

### 2.2 Lists

A **list** is a run of one or more **item lines**. An item line is leading
indentation, a **marker**, spaces or tabs — at least one, none of them
content — and the item's inline content (§5):

- an **unordered** marker is `-` or `*`;
- an **ordered** marker is one or more digits followed by `.`; the first item's
  number is the list's `start`.

An item's content starts on the marker line and MAY continue on **continuation
lines**: a non-blank line directly below the item (no blank line between) that
is not an item line, not a `%%` comment line, and whose indentation is
*greater* than the item's marker column continues the item's inline content,
joined by a newline — the same soft wrap a paragraph gives its lines, so
emphasis and every other inline element pair across the wrap (§5.3). A list
item MAY begin with a **task marker** — `[ ]`, `[x]`, or `[X]`, alone or
followed by spaces or tabs — which is stripped and recorded as a
checked/unchecked state; it is
read on the item's first line only, so the same characters on a continuation
line are content.

**Nesting is by indentation.** Indentation is a column count (a tab counts as 4
columns). An item indented *more* than the current item's marker opens a nested
list under that item; an item indented *less* closes back to an enclosing list. A
**blank line** between two sibling items makes the list **loose** (otherwise it is
**tight**); blank lines do not otherwise end a list. A list ends at the first line
that is neither blank nor an item line at or below its indentation, and at an
item line of the other **kind** at its own indentation: an ordered item after
unordered ones, or the reverse, ends the list and opens a new one, while `-` and
`*` are both unordered markers and continue the same list.
A `%%` comment line (§4) is not an item line and therefore ends the list;
it is then recognized as a comment at block level.

Multi-paragraph list items are not part of GEML — a blank line always ends the
item, and a continuation after a blank line is ordinary block content. Rich
item content belongs in a typed block (§3).

---

## 3. Typed-block primitive

A typed block has the following form:

```
=== <type> <attrs>?
<body>
===
```

- The fence is a run of `=` (≥ 3). A block is closed by the **first** subsequent
  line that is either a run of `=` of exactly the opening length, or — when the
  block has an `#id` — its **labeled fence** `=== #id` (a `=` run of any length
  ≥ 3 followed by the block's id). An `#id` does NOT disable the bare
  equal-length close: whichever closer appears first ends the block.
- Nesting is safe only through fence-length discipline: no line of the body may
  be a bare `=` run of exactly the opening length. The RECOMMENDED convention
  is a **longer outer fence** (`====` wraps `===`), longer than every
  fence-like line in the body. A labeled close does not lift this rule — a bare
  run of the opening length inside the body closes the block at that line,
  silently truncating it before a later `=== #id` is ever reached.
- The labeled close removes the *length-counting* hazard — the close line names
  its block instead of matching a length — and is RECOMMENDED for long blocks,
  where miscounting `=` is the common failure. It does **not** protect against
  bare `=` runs of the opening length appearing inside the body — those still
  trigger an early close regardless of the labeled close. It is not a substitute
  for a longer opening fence when the body may contain fence-like lines.
- The **type registry** declares each type's body mode: `raw` (verbatim, e.g.
  `code` with `lang=`, `diagram`/`table`/`data` with `format=`, `math`, `embed`
  with `src=`),
  `flow` (parsed, e.g. `note`, `text`), or key–value (one `key=val` per line,
  e.g. `meta`; this mode is serialized as `"data"` in the document model — a
  name that predates the `data` block type, kept for model stability).
- An unknown type is a build warning; its body is preserved as raw.
- A `text` block is an **addressable prose container**: a flow body whose only
  purpose is to give a run of prose an `#id` and attributes, so it can be
  referenced, block-edited (`geml get`/`set`), and versioned. It renders as a
  neutral block — no callout chrome (a callout is `note`). Wrap only prose you
  actually need to address; plain paragraphs remain the default.
- An `embed` block stands for content that lives elsewhere: `src=` names a
  document, optionally with a fragment (`src=other.geml#budget`), and the block
  renders as that content in place. A fragment naming a heading selects the
  heading's whole section (the heading itself and all subsequent blocks up to, but not including, the next heading of the same or higher level, or the end of the document); a fragment naming prose (§4) selects that stretch of prose. `src=` is reference-checked like any other reference
  (§5), and the body of an `embed` block is ignored.
- `part=` narrows what an `embed` takes from a heading, so that a document
  assembled entirely out of references need not hand-write its own headings —
  hand-written text being the drift such a document exists to remove. `head` is
  the heading LINE alone, `body` is everything under it, and `intro` is the
  lead-in up to the first subheading; `whole` is the default and the three name
  the same regions `geml get --head`/`--body`/`--intro` already select, so a
  document address and a command-line selector do not each invent a vocabulary.
  `head` and `body` partition `whole`. On a target that is not a heading there are
  no such parts and the whole target stands; an unrecognised value is a
  `bad-embed-part` warning and the whole target stands too, because a projection
  that quietly selects nothing is the failure §8.2 exists to prevent.

The document `src=` names MUST be **parsed as a document in its own right**, with
the target then selected from the result; it is never a run of text spliced into
the document that named it. So that document's metadata, its references, the base
its relative paths resolve against, and its external data (`src=`) all resolve
against **itself**, not against the document holding the `embed`:

```
  a.geml                              b.geml
  ─────────────────────────────       ──────────────────────────────
  === embed {src=b.geml#tbl}          === table {#tbl src=rows.csv}
  ===                                 ===
```

`rows.csv` resolves against `b.geml`'s directory — the same way it resolves when
`b.geml` is opened on its own — not against `a.geml`'s. The document holding the
`embed` decides only where the result appears; it changes nothing about how the
other side resolves.

This holds for both forms — an `embed` block and an inline projection (§5.3) —
and at every depth of a chain: each document in the chain is the base for the
next one it names.

### 3.1 Grammar

The block structure is context-free and is given below. Inline **emphasis** is not
a context-free construct; it is resolved by the delimiter-run algorithm of §5.3,
not by this grammar.

```ebnf
(* The grammar is stated over LOGICAL lines. Before it applies, a fence or
   heading line ending with `\` is folded with the line(s) that follow it —
   the backslash, the newline and the whitespace around them become one space
   (§4, line continuation) — so NL below
   is the end of a folded logical line, and an attribute object may occupy more
   than one physical line. *)

document       = { block } ;
block          = unfenced-block | typed-block ;

typed-block    = fence , [ SP ] , type , [ SP , attrs ] , NL , body , close-fence ;
                 (* the SP after the fence is OPTIONAL: `===note {#a}` and
                    `=== note {#a}` are the same block, as are `===#a` and
                    `=== #a` as labeled closes. A fence-like line is kept
                    literal by the `\` block escape of §5.1, or by sitting between a
                    matched pair of ``` lines (below); never by the
                    absence of that space. *)
fence          = "===" , { "=" } ;            (* open: N equals signs, N >= 3 *)
close-fence    = fence ;                      (* exactly equal to the opening length *)
type           = TYPE-NAME ;                  (* narrower than NAME; see below *)
body           = { LINE } ;                    (* raw, flow or data per the registry *)

unfenced-block = heading | list | paragraph | comment-line ;
heading        = "#" , { "#" } , SP , text , [ SP , attrs ] , NL ; (* 1 to 6 #s *)
paragraph      = text-line , { text-line } ;
text-line      = LINE ;                       (* non-empty line not matching an interruption rule *)
comment-line   = indent , "%%" , [ SP ] , [ text ] , NL ; (* §4: kept, never rendered;
                                                           the SP is optional, so
                                                           `%%x` is one as `%% x` is *)

list           = item , { item | blank-line } ;
item           = indent , marker , gap , [ task ] , text , NL , { continuation } ;
continuation   = indent , text , NL ;  (* §2.2: non-blank, not an item line, not a
                                          comment-line; indent > the item's marker
                                          column; joined to the item as a soft wrap *)
marker         = "-" | "*" | DIGIT , { DIGIT } , "." ;
gap            = ( " " | TAB ) , { " " | TAB } ;
task           = "[" , ( " " | "x" | "X" ) , "]" , [ gap ] ;
indent         = { " " | TAB } ;              (* nesting depth, by column *)

attrs          = "{" , { attr-item | WS } , "}" ;
                 (* where an object begins and ends is decided before it is
                    read (§4, reading an attribute object): on a fence line it
                    runs to the LAST "}" of the line, so a brace between is an
                    ordinary character *)
attr-item      = id-attr | class-attr | kv-attr | flag-attr ;
id-attr        = "#" , NAME ;
class-attr     = "." , NAME ;
kv-attr        = NAME , "=" , value ;
flag-attr      = NAME ;                       (* boolean true flag *)
value          = quoted-string | bare-word ;

quoted-string  = '"' , { quoted-char } , '"' ;
                 (* only as a WHOLE value: one that begins and ends with `"` *)
quoted-char    = escape-seq | ( CHAR - '"' - "\" ) | "\" ;
                 (* a `\` before anything but `"` or `\` is itself *)
escape-seq     = "\" , ( '"' | "\" ) ;         (* only " and \ are escapes *)
bare-word      = bare-piece , { bare-piece } ;
bare-piece     = BARE-CHAR | quoted-span ;
quoted-span    = '"' , { quoted-char } , [ '"' ] ;
                 (* a `"` inside a bare word opens a span that the next
                    unescaped `"` closes, or the end of the object when none
                    does; whitespace inside a span does not end the word *)
BARE-CHAR      = CHAR - WS - '"' ;
                 (* a value needs quotes only to hold whitespace outside a
                    span: `data=#fy25`, `src=b.geml#tbl`, `src=#t[1]["Q 1"]`
                    and `x=a{b}` are bare words, taken verbatim, quotes
                    included. NAME and `number` below are the two shapes §4
                    gives a meaning — a flag name, a typed number; every other
                    bare word is a string. *)
WS             = ? a character with the Unicode White_Space property ? ;
number         = [ "+" | "-" ] , ( DIGITS , [ "." , [ DIGITS ] ]
                                 | "." , DIGITS ) , [ exp ] ;
                 (* the bare-word shapes §4 types as a number: `42`, `-1`,
                    `+1`, `1.5`, `1.`, `.5`, `1e3`, `1.5e-2`. Every other bare
                    word stays a string — `0x10`, `1e`, `1_000`, `Infinity` — as
                    does every quoted value. *)
exp            = ( "e" | "E" ) , [ "+" | "-" ] , DIGITS ;
DIGITS         = DIGIT , { DIGIT } ;
                 (* leading zeros are allowed: `007` is 7 *)

NAME           = NAME-CHAR , { NAME-CHAR } ;
NAME-CHAR      = LETTER | MARK | NUMBER | "-" | "_" ;
LETTER         = ? any Unicode letter, General Category L ? ;
MARK           = ? any Unicode combining mark, General Category M ? ;
                 (* a name written in NFD carries its diacritics as marks of
                    their own, and §4 makes that spelling the same name as the
                    precomposed one, so it is a NAME *)
NUMBER         = ? any Unicode number, General Category N ? ;
                 (* what a derived id keeps (§4, step 4): `²`, `Ⅳ`, a digit of
                    any script *)
DIGIT          = "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" ;
ASCII-LETTER   = ? "A" to "Z", "a" to "z" ? ;

TYPE-NAME      = ASCII-LETTER , { ASCII-LETTER | DIGIT | "-" | "_" } ;
                 (* the block type is the ONE name a document does not derive
                    but chooses: it keys the type registry, is typed into
                    commands, and reaches generated output as an identifier. So
                    it is ASCII and starts with a letter, where NAME — which
                    ids, classes and attribute keys use — is deliberately
                    wider. Unicode here would buy two encodings of one name
                    (NFC/NFD) and invisible confusables in a registry key, with
                    no matching need: nothing forces a type name the way a
                    non-Latin heading forces a non-Latin id. *)
```

A NAME is not restricted to ASCII, and needs no leading letter: the id a heading
derives from its own text (§4) may begin with a digit or `-`, and non-Latin
scripts are ordinary NAME characters. A TYPE-NAME is the exception, and §8.5's
open registry is extended by DECLARING a vocabulary (§8.6), never by the shape
of a name.

A line of three or more backticks opens nothing — GEML has one code block,
`=== code` — but a **matched pair** of such lines **shields** what lies between
them from the scan above: no fence, heading, list or `%%` line inside is a
construct there, and the region stays what it already was, flow text — a blank
line inside the pair still ends a paragraph, because the shield suppresses the
recognition of constructs, not the paragraph break. A pair is an **opening
line** — indentation, a run of three or more backticks, then text that holds no
backtick (what Markdown calls an info string) — and the first later line of the
body that is nothing but a run of backticks **at least as long**; a shorter
run, and a run with text after it, close nothing. The shield
is what keeps an example from becoming a definition — a block written inside a
Markdown fence to SHOW the syntax would otherwise take an id, enter the
document’s address space and be rewritten by an editing tool, and nothing would
say so. Two rules keep it honest. The pair must **close**: an unmatched run
shields nothing, because "unclosed runs to the end of the document" would let
one stray line swallow every block after it. And the shield is **per body** — a
run opened inside one flow body does not reach out of it — so a backtick far
away cannot silently re-parse a document. To show GEML *and* have it render as
code, use `=== code` with a fence one longer than the example’s own (§3); to
keep a single line literal, use §5.1’s `\`.

### 3.2 The `data` block

A `data` block carries the **value tree** — scalars, sequences and maps,
JSON's value domain within the limits of I-JSON (RFC 7493) — as *verified
data*, where `code` carries text the processor must never interpret. The body
is `raw` at scan time (fences delimit verbatim text); a **format engine** then
parses it into the block's **value**, and a body the engine rejects is a build
**error** naming the offending line.

- `format=` selects a surface syntax *within* this one model. Admission to
  the registry requires the syntax to be **self-describing** — the bytes
  alone determine the value, with no dialect parameters. Delimited text is
  admitted in one fixed reading (`csv` and `tsv`, below); the parameters a
  delimited file may need — another delimiter, no header row — are a
  `table`'s (§6), never a `data` block's.
- `json` — the default — the body MUST parse as one JSON value. The default
  follows a registry-wide rule: when a model has an isomorphic canonical
  syntax, that syntax is the default (`table` → the pipe form). JSON is the
  value tree's own serialization, and the one syntax a zero-dependency
  processor can always verify.
- `jsonl` — every non-blank body line MUST parse as one JSON value; blank
  lines are ignored; the block's value is the sequence of line values. This
  is the record-stream form: because a document is a flat sequence of blocks,
  a complete `data` block appended at end-of-file is a valid continuation of
  any document — jsonl's blind-append ergonomics, with ids and verification.
- `csv` and `tsv` — delimited text, read as a table's data form reads it (§6)
  with nothing to set: every non-blank body line is a row, split on `,`
  (`csv`) or on a tab (`tsv`) and on nothing else, and a cell's text is what
  lies between two delimiters with its leading and trailing whitespace
  removed. The first row is the header. The block's value is the sequence of
  the rows after it, each a map from every header cell's text to that row's
  cell in the same position, and every such value is a **string**, whatever
  it spells: `12` is the string `12`, and an empty cell is the empty string.
  A body with no row after its header, or with no row at all, is the empty
  sequence. A header that names two columns alike is a `data-parse` error,
  and so is each row that has not exactly as many cells as the header, each
  naming its line: a map holds a key once, and a value tree is never padded.
  `header=` and `delim=` are a table's attributes (§6) and no part of this
  reading — a file that needs either is a table. The same bytes in a `table`
  are cells of inline content; here they are values, and no markup in them
  is read.
- The value tree keeps I-JSON's limits whichever engine reads the body: no map
  holds the same key twice (keys compared after their escapes are read), no
  string or key holds a lone surrogate, and a number is its nearest IEEE 754
  binary64 value — so `1.0` and `1` are one value, and a number past
  binary64's range has none. A number whose nearest binary64 value, written
  back the shortest way, is not the number its literal wrote — an integer past
  2^53, more significant digits than binary64 holds, a magnitude below its
  smallest — keeps that value and is an `inexact-number` **warning**; a value
  that must keep every digit, a 19-digit identifier say, belongs in a string. A
  number in a `meta` value (§4) is held to the same rule. And the tree is at
  most `data-depth` containers deep
  (§9.2): a sequence or map inside `data-depth` others is outside it, whichever
  engine read it. A body outside these limits is the same `data-parse` error as one the
  engine cannot read.
- `src=` names the block's content externally, under the same one-source
  discipline tables have (§6): exactly one of `src=` and an inline body —
  both is an **error**. The file's extension names its format —
  `.json`/`.jsonl`/`.yaml`/`.yml`/`.csv`/`.tsv`, or an extension an engine supplied for
  the run claims (below); an explicit `format=` still wins over it. An
  extension nothing claims leaves the block without a value tree, as a format
  without an engine does. An `http(s)` source is
  fetched by the RENDERER, never the parser (§9.4) — the block, and any
  chart over it, defers; any other URL scheme is refused. This is the log
  arrangement: the records stay a plain `.jsonl` file every existing tool
  can append to and tail, and the GEML document is its verified,
  addressable, chartable view.
- `yaml`, `toml` and `edn` are RESERVED format names (the value-tree readings
  of those syntaxes). A processor without an engine for them MUST keep the body
  raw and emit a **warning**, and MUST NOT guess — the same degradation as an
  unknown `diagram` format (§7). An unknown `format=` value degrades
  identically. A block left without a value tree this way is no error in the
  document that addresses it: a coordinate into it (§5.2) defers as one into a
  remote source does — neither resolved nor checked, and no error — because
  whether the tree exists depends on the processor reading the document, not
  on the document.
- A processor MAY ship an engine for a reserved name. Because full YAML is a
  far larger language than this value domain, a `yaml` engine MUST read at
  least the following subset, and MUST read it this way — so that a body
  inside the subset means the same thing in every processor that has one:
  - block mappings and block sequences, nested by indentation, including
    `- key: value` and `- - item`; plain, single-quoted and double-quoted
    scalars; the `|`, `|-`, `>` and `>-` block scalars; comments; a leading
    `---` and a trailing `...`; and `[]` / `{}` as the empty sequence and the
    empty map. A document MAY be one scalar — or `[]`, or `{}` — on a single
    line, as a JSON body may be one value.
  - the **core schema** of YAML 1.2 for plain scalars: `null`, `~` and an
    empty value are null; `true`/`false` are booleans; its integer and float
    forms (including `+80`, `0x1f`, `0o17`, `.5`) are numbers; everything
    else is a string. So `yes`, `no`, `on` and `off` are STRINGS — the 1.1
    readings MUST NOT be applied.
  - anything else — anchors, aliases, tags, merge keys, a second document,
    flow collections other than `[]` and `{}`, `.inf` and `.nan` (this value
    domain has no infinity and no NaN), a scalar that opens with a quote and
    is not closed on its line or has text after its closing quote, and a tab
    used for indentation — is
    outside the subset. A processor MAY read further into YAML, but a
    document that relies on more than the subset is NOT portable, and a
    processor that does not read it MUST report a parse **error** rather than
    guess at a value.
- **Engines supplied for a run.** Beyond the formats it ships, a processor
  MAY be handed further engines by whoever invokes it — on its command line,
  through its API, or in a host's configuration — each naming its format and
  the file extensions it claims. A document never names, locates or loads one
  (§9.1). Such an engine MUST yield, for a file it reads, the value tree
  together with the extent of every value's text in that file, and MUST read
  the whole file or reject it: a file it rejects is a `data-parse` error, and
  an engine that skips what it cannot read is defective. It MAY report
  diagnostics of its own; each code begins with its format name and a `/`
  (`godot-scene/connection-node-missing`), so none can be mistaken for a code
  Appendix A assigns. Its format name MUST NOT be one this registry defines,
  and two engines in one run MUST NOT claim the same name or extension.
- **Portability.** `json`, `jsonl`, `csv` and `tsv` read the same in every
  conforming processor, and the `yaml` subset in every processor that has a
  `yaml` engine.
  `toml` and `edn` have no reading this specification defines: a processor
  that ships an engine for one reads it its own way, and another processor
  finds a raw body and a warning, or a different value. A document whose value
  must read the same in every processor keeps it in one of those four. A
  format an engine supplied for the run reads is read only where that engine
  is supplied: elsewhere the block has no value tree, `data-format-no-engine`
  says why, and what addresses it defers.
- `schema=` is RESERVED: it names a block (`#id`) or a GEML document
  (`doc.geml`, optionally `doc.geml#id`) holding a schema, and is
  reference-checked like any other reference (§5); any other shape is an
  error. Validating the value against the schema is not defined by this
  version of the specification.
- A successfully parsed body is exposed in the document model as the block's
  `value`. Canonical serialization is defined for `json` and `jsonl` only —
  pretty-printed at two-space indent, and one compact value per line,
  respectively. A body in any other format is byte-preserved like any raw
  body, **including one the processor parsed**: re-emitting a `yaml` body
  from its value would rewrite the document's bytes into JSON.
- A `data` block whose value is a **record array** — a non-empty sequence of
  maps — may be a `view`'s source (§6.1) and may feed a chart (§7.1).

### 3.3 Source routes

A `code` block MAY name the code it shows with `src=` rather than hold a copy of
it, and a `data` block MAY name its value the same way (§3.2). Both use one
**route** syntax:

```
<path>[#L<start>[-<end>]]
```

The path names a file; the optional fragment narrows it to a line range, **1-based
and inclusive** (`#L14-24`, or `#L14` for a single line). With no fragment the
route names the whole file. A range MUST NOT be empty or start before line 1.

- **Resolution.** A route resolves relative to the document. When a resolution
  root is configured (`--root`) and nothing exists at that path, the route
  resolves relative to the root — how a generated code graph writes routes from
  documents nested below the sources they describe. The same two steps resolve
  every relative path a document names: a reference to another document, an
  `embed`'s or a `view`'s source, a `data` route, and the data file of a table,
  a view or a chart. Both resolutions stay inside the confinement boundary of
  §9.4.
- **Remote.** An `http(s)` route is fetched by the **renderer**, not the parser
  (§9.4); the block, and anything reading it, defers: at build time the block
  has no model — not an empty one — and a `view`, a chart or a coordinate
  reading it is neither resolved nor checked, and is no error, until the
  renderer has the data. A chart's own attributes (§7.1) say nothing about
  the data and are checked as always; what waits is the check against it.
  Any other URL scheme MUST be refused.
- **Not read in this run.** A processor given no document resolver — a
  renderer in a browser, a library call that supplies none — reads no route
  that is not remote. Each route it does not read is
  `unchecked-cross-document-reference`, a warning, as a reference into another
  document is then; and the block is as one whose source is remote: a `table`,
  a `view` or a `data` block has no model, and what reads it defers. Whether
  the file holds what the document says depends on the run, not on the
  document. A `code` or `data` block that carries a body beside its `src=` is
  in error (`code-src-and-body`, `data-src-and-body`) and keeps the body: its
  route is not read at all, so nothing is left unchecked.
- **A route that cannot be resolved is a warning, not an error.** A `code` block
  names a region of code at a location whether or not that file is reachable, so
  a document describing sources that are absent — a generated code graph
  published on its own, or describing another checkout — stays valid and is
  merely unchecked. A `data` route is the opposite case: its value is what the
  document promised, so failing to load it is an error (§3.2). A disallowed URL
  scheme is an authoring mistake either way, and MUST be refused.
- **A stale range is an error.** If the file no longer has the named lines, a
  processor MUST report `bad-source-range`. This is the point of checking a
  route: a reference that has drifted fails the build instead of rendering an
  empty region.
- **A body alongside `src=` is an error.** A `code` block MUST NOT carry both
  `src=` and an inline body; exactly one is permitted
  (`code-src-and-body` error, Appendix A).
- **No extension gate.** Code is written in any language, so a route to code is
  not restricted by suffix; the safety boundary is confinement (§9.4) alone. A
  `data` route's extension still names a *format* (§3.2) — a built-in one, or
  one an engine supplied for the run claims — and a file nothing claims is never
  opened: the extension names a format, it does not bound the filesystem.

For `data`, a range narrows the file to lines and the format then reads them as
usual: a window of a `jsonl` log is the obvious use, and a `json` slice is valid
exactly when the slice is itself a value.

---

## 4. Attributes and identifiers

- `{#budget}` sets block id `budget`. Ids MUST be unique per document. **The empty
  string is never an id**: `#` alone is a URL's empty fragment, which names the top
  of a document, not a block. So `{#}` reads as if no id were written — a typed
  block has none, a heading derives one — and a heading that derives nothing
  (below) has none: no address of its own, no anchor for the prose beside it
  (rule 1 below), and nothing to collide with.
- **Two NAMEs are the same name when they are equal after Unicode NFD
  normalization.** A NAME may contain any Unicode letter, number or combining
  mark, and a letter carrying a diacritic has more than one encoding: `Café`
  written with U+00E9 and `Café` written as `e` + U+0301 look identical, both
  are NAMEs, and an author who writes the heading in one form and the reference
  in the other means one name, not two. So a processor
  MUST compare NAMEs — ids, classes and attribute keys alike — under NFD, which
  governs id uniqueness (`duplicate-id`) and reference resolution (`[[#id]]`,
  `other.geml#id`, a URL fragment) together. NFD rather than NFC only because
  decomposition is the cheaper operation; the choice is not observable, since a
  processor MUST NOT rewrite the document's own bytes to achieve this and MUST
  report an id in the form the document wrote it. Normalizing the character
  stream instead would be the obvious alternative, and §0.5 deliberately does not:
  that would move byte offsets inside a line and break the byte-faithful
  block-level editing §0.5 exists to guarantee.
- **`meta` merges, and `#meta` names the merge.** A document may carry several
  `meta` blocks; their keys merge, a later definition of a key being a
  `duplicate-meta-key` warning while the FIRST definition is kept. That merged
  view — not any one of the blocks — is what `#meta` names, and it is the one
  reserved id in this specification. A block MAY still declare `{#meta}` when
  the document has a single `meta` block, because the block and the merge are
  then the same thing; with two or more it is a `reserved-id` **error**, since
  the address would otherwise mean one block to a reader and every block to a
  processor. `#meta` names values rather than a span of the file, which is why
  a processor reading it answers with the merged keys and not with bytes. A
  document with one `meta` block also addresses that block as `#meta`, for
  every operation (§8.2(10)); with several, `#meta` names only their merge,
  and an operation on one block through it is `ambiguous-address` (Appendix
  A.6).
- `{.warning}` adds a semantic class (no styling implied).
- `{caption="Annual cost"}` and other `key=val` pairs are type-defined
  parameters. Two are not type-specific and are valid on **every** typed block:
  `caption`, a short label a renderer shows with the block and §5.2 uses as
  auto-reference text, and the `hidden` flag below. A key a type does not define
  is an `unknown-attribute` warning, never an error — it is preserved.
- A heading auto-derives an id from its text; an explicit id is written as a
  trailing attribute object on the heading line, e.g. `## Title {#sec}`. The
  derivation is **normative**: a reference (`[[#id]]`, `other.geml#id`, a URL
  fragment) has to name the same block in every implementation, so the id a
  heading yields cannot be left to one. From the heading's text — taken **before**
  `{{key}}` interpolation (meaning the literal braces and variable name form the slug),
  to ensure the id remains stable when meta values change — a processor MUST
  apply these rules in order:
  1. lower-case it;
  2. normalize it to NFD — this puts every diacritic into a combining mark of its
     own, so step 4 below deletes all of them and **a derived id carries no
     diacritics**. Without this step the outcome would depend on a Unicode lookup
     table rather than on a rule: a mark that has a precomposed form (`e` + U+0301
     is `é`, a letter) would survive step 4, while one that has none (`İ`
     lower-cases to `i` + U+0307, and no single codepoint spells that) would be
     deleted — the same kind of input, two fates. It also makes the derivation
     independent of which normalization form the author's editor produced;
  3. delete every code span, its backticks and its content alike — so the
     punctuation inside `` `foo()` `` cannot leak into the id. A code span is
     recognized exactly as §5.3 phase 1 recognizes one: by backtick-run length,
     never opened by an escaped backtick or by one inside inline math;
  4. delete every character that is neither a letter (Unicode General Category
     L), a number (General Category N), whitespace (the Unicode `White_Space`
     property, as in steps 5 and 6), `-`, nor `_`;
  5. trim leading and trailing whitespace;
  6. replace each run of whitespace with a single `-`.

  So ``## Use `foo()` in 2024 Design`` derives `#use-in-2024-design`, and — since
  step 2 decomposes and step 4 then drops the marks — `## Ubytovací zařízení`
  derives `#ubytovaci-zarizeni`. Step 4 keeps every Unicode letter, and a
  diacritic is not one, so a script that writes no combining marks is untouched:
  `## 设计说明` derives `#设计说明`. **Two headings that differ only in their
  diacritics therefore derive one id and collide** — `duplicate-id`, an error, and
  the second heading MUST declare an explicit `{#id}`. In a language where
  diacritics distinguish words rather than decorate them, that is the normal case
  and not an edge one, so such a document is expected to carry explicit ids. A
  derived id
  collides like any other: two headings that derive the SAME id are a
  `duplicate-id` **error** (Appendix A) — the id addresses the first, and the
  second MUST declare an explicit `{#id}`. Derived ids preserve underscores:
  `foo_bar` derives `#foo_bar` while `foobar` derives `#foobar` — they are
  distinct. A heading
  whose text carries no letter and no digit derives the empty string, which is no
  id (above); to name such a heading, give it an explicit `{#id}`.
- **Prose between two blocks has an address, derived from the two of them.** The text
  between two blocks bears no `id`, so nothing can name it and a document
  assembled out of references silently loses it. The derivation below closes that,
  and is **normative** for the same reason the heading derivation above is: a
  reference has to name the same content in every implementation.

  **Prose**, here, is a maximal stretch of adjacent content that is neither a
  typed block nor a heading. A `%%` line (§4) is not content: it does not break
  a stretch, and a stretch of nothing else is not prose and has no address. Its **container** is the innermost heading whose section
  holds it or typed block whose flow body holds it, or else the document. Let *P* be
  the nearest typed block or heading before it inside that container, *N* the
  nearest one after it, and *C* the container:

  | | address |
  |---|---|
  | *P* and *N* both present | `P-between-N` |
  | no *P* — the prose opens the container | `C-before-N` |
  | no *N* — the prose closes the container | `C-after-P` |
  | neither | none: the container holds nothing else, so `C` already names it |

  Written with the ids themselves, so `#pub-before-cmd` is the prose between the
  heading `#pub` and the block `#cmd`. The relation word is **determined by the
  structure, not chosen**, so a run has exactly one address and two processors
  cannot spell it differently. Each form names BOTH ends of the stretch, which is what
  makes an edit loud: insert a block between `#cmd` and `#verify` and
  `#cmd-between-verify` no longer names contiguous prose, so it stops resolving
  (§8.2(5)) instead of quietly naming a shorter stretch.

  Three rules complete it:
  1. An address needs its anchors to HAVE ids. Prose beside an anonymous block, or
     at the start or end of the document body, which has no id, has no address; it
     is still content, merely not referenceable. A `meta` block with no id of its
     own anchors as `meta` when it is the document's only `meta` block, since
     `#meta` then names it: the prose after a leading `meta` block is
     `#meta-between-…`. With two or more, `#meta` names their merge, and an
     id-less `meta` block is an anonymous anchor.
  2. A declared `id` always wins. A processor resolves a fragment against the
     declared ids first and these addresses only after, so a block someone names
     `{#pub-before-cmd}` shadows the prose rather than competing with it.
  3. **These addresses are matched, never parsed back.** A processor derives the
     set for a document and looks a fragment up in it; it does not split an address
     to recover its anchors. So an id containing `-before-`, `-after-` or
     `-between-` cannot make one ambiguous, and no escaping is needed to stay
     inside NAME (§4).

- Style note (non-normative): keep the document title in `=== meta`
  (`title = "…"`), not in a top-level heading — every heading then denotes a
  genuine section of the document.
- **Reading an attribute object.** Every processor MUST read an object the same
  way, because what it yields is the block's model. §3.1's grammar states the
  shapes; these three steps decide every input:
  1. *Where it is.* On a fence line the object opens at the `{` after the type
     name and runs to the **last** `}` of the logical line, which only whitespace
     may follow; a brace between them is an ordinary character. On a heading
     line it is the trailing group: the heading's text, trailing spaces and tabs
     removed, ends in `}`, and reading leftwards from that `}` — a `"` toggles a
     quoted span unless an odd run of `\` precedes it — the nearest `{` outside a
     span, a code span and inline math (§5.3) opens the object when whitespace,
     or the start of the heading's text, precedes it. A `}` met outside a span
     before that `{`, or a `{` with no whitespace before it, leaves the heading
     without an object: `## Title{#a}` and `## a {b}x}` keep all their text.
     After a link or an image (§5.1) the object opens at the `{` directly after
     it and closes at the first `}` outside a quoted span; with no such `}`
     there is none, and the `{` is text.
  2. *Items.* Inside the braces White_Space separates items, except inside a
     quoted span: a `"` anywhere in an item opens one, and the next `"` that `\`
     does not escape closes it. Inside a span `\"` and `\\` are escapes and
     nothing else is; a span left open runs to the end of the object. An item
     that begins with `#` is the id and one that begins with `.` a class; an
     item with `=` after its first character is `key=value`, split at its first
     `=`; any other item is a flag. Of two ids, or two items naming one key, the
     first is the one read.
  3. *Values.* A value that begins and ends with `"` is a quoted string: its
     text is what lies between, `\"` read as `"` and `\\` as `\`. Any other
     value is a bare word, taken verbatim with any quotes it holds, so
     `src=#t[1]["Net revenue"]` needs no outer quotes; a value needs them only to
     hold whitespace outside a span. An id, class or key that is not a NAME is
     still read, and is a `name-not-a-name` warning; an empty id is read as none
     (above).
- Attribute value typing: a quoted `"…"` is always a string; `true`/`false` is a
  boolean; a bare word matching integer/float syntax is a number; any other bare
  word is a string. Arrays, dates and nested tables are not supported.
- A bare attribute word with no `=` is a boolean flag set to `true` (e.g.
  `hidden`).
- A `=== meta` block holds document metadata as one `key=val` per line: the key
  is the text before the first `=` and the value everything after it, each
  trimmed of surrounding whitespace, and the value is typed as above. A value
  that is neither quoted, a boolean nor a number is a string however it is
  spelled — `title = hello world` is the string `hello world`, with no quotes
  needed, because a `meta` line is not an attribute object and nothing in it
  ends at whitespace. If a document contains multiple `=== meta` blocks,
  their keys are merged; the **first** definition of a key takes precedence —
  a later definition of the same key is a `duplicate-meta-key` **warning** and
  is ignored. Which blocks count is the ordinary nesting rule of §3: a `=== meta`
  at the top level or inside a `flow` body is a block and its keys are the
  document's, while one appearing inside a `raw` or `data` body is that body's
  content and defines nothing — so a document may show `=== meta` as an example
  inside a longer-fenced `code` block without those keys becoming real.
  `profile` is a **reserved** meta key: it declares the application-layer
  vocabularies this document uses (§8.6), and a processor MUST NOT read it as
  anything else.
  In flow text, `{{key}}` — `key` a NAME (§3.1) naming a `meta` key, whitespace
  allowed inside the braces — is replaced with the matching `meta` value; an
  unknown key is a build **error**. Interpolation reads the
  flow source text and honors the verbatim atoms of §5.3 phase 1(1): a
  `{{key}}` inside a code span or inline math is left untouched (so a GEML
  document can quote this very syntax), raw block bodies are never
  interpolated, and a backslash-escaped `\{{key}}` renders as the literal text
  `{{key}}`.

  Interpolation is a **single pass over flow text**, and both halves of that are
  normative. Single pass: a substituted value is never rescanned, so a value
  that itself reads `{{other}}` produces those six characters literally — there
  is no nesting to resolve, and therefore no cycle to detect (`a = "{{b}}"` with
  `b = "{{a}}"` terminates, yielding the literal text). Nor is it rescanned
  for anything else: the value is literal text, and no character of it is
  markup, an escape or a delimiter. A value `*x*` is those three characters,
  one that reads `[t](u)` is no link, and one holding `]` or `)` closes
  nothing; a delimiter run beside it flanks against the braces that were
  written. Flow text: a `{{key}}` is read wherever it stands in it — in a
  link's text and its destination, an image's alt and its source, a
  reference's target and a footnote's id, which each carry the value as part
  of what they are (`[docs](https://example.test/{{version}}/)`). A list
  item's task marker is read from the text as written, so a value that reads
  `[x]` marks nothing. `{{key}}` in an attribute value is NOT interpolated —
  `caption="{{title}}"` is the literal string, as is one in the attribute
  object after a link or an image — which is also why a heading's derived id
  (above) is stable.
- The `hidden` flag marks a block as part of the document and
  fully reference-checked, but **not rendered** — e.g. a source table that only
  feeds a chart. A `%%` line is a hidden, raw, never-rendered author note. A line is one when `%%` is the first thing after its indentation, whatever follows the marker: `%%note` is a comment line as `%% note` is, and one space or tab directly after the marker is not part of the note. The division of labor is: use `hidden` for structured content that participates in the document model (data sources, reusable fragments) but should remain invisible; use `%%` for throwaway comments that do not participate in the document model. Note that `%%` is only recognized as a comment at block positions (top-level or inside the body of a `flow` block). Inside a `raw` block body, `%%` lines are preserved exactly as-is and are not treated as comments.
- Attribute order is insignificant; the recommended order is `#id`, then
  `.class`, then `key=val`. A NAME therefore MUST NOT be written twice in one
  attribute object: a repeat is precisely what would make order significant.
  A class, a `key=val` and a bare flag all write the same NAME — a flag IS
  `key=true` — so `{.link link=http://x link}` writes `link` three times and is
  a `duplicate-name` **error** (Appendix A). `#id` is the primary key and does
  not take part: `{#a .a}` is one id and one class, the same way `id` and
  `class` are separate attributes in HTML.
- **Line continuation:** A typed block fence (`===`) or heading (`#`) line ending
  with a backslash `\` continues its attribute object onto the next line. The
  backslash, the newline and the White_Space on either side of them become a
  single space, so the continued line's indentation never reaches a value, and
  long attribute objects (e.g., table schemas) can be split for readability. Folding repeats
  while each continued line also ends with `\`, and stops after the first one
  that does not; the folded result is the logical line the grammar of §3.1
  parses. A fence or heading line that ends with `\` and has no line after it
  in its content folds with nothing: the `\`, and the White_Space before it,
  are dropped. Only fence and heading lines fold: a `\` ending a line of prose is a
  hard break (§5.1), and a `\` ending a line inside a block body is body text.

---

## 5. Inline content and links

### 5.1 Inline elements

Inline elements appear only inside unfenced blocks.

| Syntax | Meaning |
|--------|---------|
| `*emphasis*` | emphasis |
| `**strong**` | strong |
| `` `code` `` | code span (verbatim; nothing parsed inside) |
| `~~strike~~` | strikethrough |
| `$…$` | inline math (verbatim body, at least one character) |
| `![alt](src){…}` | in-place media embed (image/audio/video) |
| `![[#id]]` | in-place content embed (inline projection) |
| `\` at line end | hard line break |
| `\` + ASCII punctuation | escape: the punctuation is literal |

- Emphasis/strong delimiters MUST attach to a non-space character and MUST NOT
  span block boundaries.
- **Block escapes:** Because block syntax (like `===` fences, `#` headings, and `-` lists) must match at the start of a line, prepending a backslash (e.g., `\===` or `\#`) prevents the line from being parsed as a block. The inline parser then turns the `\`+punctuation into a literal character, effectively escaping block syntax in flow text.
- Block-level math uses the `=== math` typed block (§3).
- An embed `![…]` renders/plays its source in place (never navigates), while a
  link `[…]` navigates. `as ∈ {image, audio, video}`, inferred from the source
  extension when omitted.
- A list item MAY begin with a **task marker** — `[ ]` (open) or `[x]`/`[X]`
  (done), alone or followed by spaces or tabs. The marker is stripped from the
  item text and
  recorded as a checked/unchecked state; the remaining text is parsed as inline.

### 5.2 Links and references

Internal and cross-document references are validated at build time.

| Form | Meaning |
|------|---------|
| `[text](https://…)` | external link |
| `[text](#budget)` | internal ref to block `budget`, explicit text |
| `[[#budget]]` | auto-ref: link text taken from target's caption/heading (or the raw `#id` string as fallback) |
| `![[#budget]]` | inline projection: content from block `budget` |
| `[[other.geml#budget]]` | the same, across documents: the block in that document |
| `![[other.geml#budget]]` | inline projection, across documents |
| `[text](other.geml#budget)` | cross-document ref |
| `[^note]` | footnote: renders the block with id `note` as a footnote |

- External link options go in the attribute object:
  `[text](url){rel=nofollow target=_blank}`.
- An unresolved `#id`, `other.geml#id`, or `[^id]` is a build **error**.
- **`[[…]]` with a fragment is a reference, whatever the fragment.** The text
  between `[[` and `]]`, trimmed, is a target when it holds a `#` with
  something after it: `[[#x]]`, `[[other.geml#x]]`. What follows the `#` need
  not be a NAME for the form to be a reference: `[[#my id]]` can name no block,
  so it is a reference that does not resolve — an error, never literal text.
  The same holds for an inline projection `![[…]]`.
- **A reference's target is on one line.** The `]]` that closes a `[[` stands
  on the same line. Inside the target brackets nest, so a coordinate's steps
  stay in it, and the quoted string that opens a step (`["…"]`) runs to its
  closing `"` whatever it holds: in `[[#d["a]"]]]` the first `]` is the key's.
  A `[[` that no `]]` closes this way is literal text.
- **`[^…]` is a footnote reference, whatever the id.** The text between `[^`
  and the first `]` on the same line, trimmed, is the id when it is not empty:
  `[^note]`. It need not be a NAME: `[^my note]` can name no block, so it is a
  footnote reference that does not resolve — `unresolved-footnote`, never
  literal text. With nothing between them (`[^]`, `[^ ]`), or with no `]` on
  the line, the `[^` is literal text.
- **A `\` that ends a line of prose is a hard break**, the last line of a
  paragraph or of a list item included: `done\` at a paragraph's end is `done`
  and a break. Only a line end makes one: a `\` with a space after it is a
  backslash, and so is one that closes a heading's text (a heading line that
  ends with `\` folds, §4) or a table cell's, which stand at no line end.
- **A fragment is read as a block id only when the target is a `.geml`
  document.** In `page.html#sec` or `notes.md#sec` the fragment belongs to that
  format — an element id, a forge's heading slug — and a GEML build neither
  resolves nor reports it. The target document must still exist; only the part
  after `#` is left to the format that defines it.
- A footnote reference points to any block with a matching `#id` (typically a `note` block). The renderer may use this to present it as a document footnote.
- An inline projection `![[#id]]` MUST resolve to a `text` block — or a block of
  a type a vocabulary declares to hold prose as `text` does (§8.6) — whose body is
  exactly one non-empty paragraph, `%%` lines aside: the projection inserts that
  paragraph's inlines at the projection site. A coordinate naming one value or a
  whole row is the other inline target (below). Targeting a heading, a stretch
  of prose (§4), any other block type, or a `text` block whose body holds
  anything more is the `inline-transclusion-not-inline` error (Appendix A). For
  block-level content use `=== embed {src=#id}` instead.
- *Note (non-normative):* backlinks and graph views are a derived inverted index
  over resolved references; GEML adds no syntax for them.

**A reference may carry a coordinate.** A block address MAY be followed by one or
more bracket steps naming a unit INSIDE that block — a table's rows and cells, a
node of a `data` block's value tree (§3.2), or a key of the merged `#meta` (§4):

| Form | Meaning |
|------|---------|
| `#fy[2]` | the second BODY row of block `fy`; a header is not a row |
| `#fy[2]["Q1"]` | one cell, the column named by its header |
| `#fy["Q1"]` | one column, header excluded, in row order |
| `#fy[summary]` | the `summary=` foot row (§6), and `#fy[summary]["FY"]` one of its cells |
| `#intake["fields"][1]["name"]` | a node of a `data` block's value tree |
| `#meta["version"]` | a value from this document's merged meta |

- Three token species occur inside the brackets and no two can be confused: a
  bare **integer** is a row or sequence index, a **quoted string** is a column
  name or a map key, and a bare **word** is a reserved row name, of which
  `summary` is the only one this specification defines. Rows are **1-based** and
  a value tree's sequences are **0-based**: the first is a line a reader counts,
  the second is JSON.
- A table written with no header row carries letter column names — `A` to `Z`,
  then `AA` to `ZZ`, then `AAA`, as a spreadsheet letters its columns — which
  are the same names `compute=` and `summary=` read (§6): one column namespace,
  not two.
- `[` MUST NOT occur in a NAME (§4), so a coordinate can never be read as part of
  an id, and a document written before coordinates existed cannot change meaning.
  A coordinate composes with cross-document addressing unchanged
  (`other.geml#fy[2]["Q1"]`).
- A coordinate that does not resolve — an index past the last row, a column no
  header names, a key the value tree does not carry, or a coordinate on a block
  that has no inner units — is an `unresolved-reference` **error**, like any
  other unresolved reference. Only `table`, `view`, `data` and `meta` carry inner
  units; an `embed` carries none of its own, because its body is empty and its
  `src=` resolves at render time (§3), so a coordinate on an embed is that same
  error and the diagnostic SHOULD name the address that does resolve — the
  coordinate on the embed's source.
- A coordinate MAY be the target of an inline projection `![[…]]` or an `embed`'s
  `src=` when it names a **leaf value** — one value, complete on its own — or a
  **whole row** of a `table` or `view` (`#fy[2]`, `#fy[summary]`). Inline, a row
  reads as its cells in column order joined by `", "` on ONE line, whatever the
  cells hold; as a block, it is a one-row table under the table's own header. A
  whole column, and a value-tree node that holds more nodes, MUST NOT be a
  projection target: it is as many values as it has members, which no sentence
  holds. Inline that is `inline-transclusion-not-inline`; as an `embed`'s `src=`
  it is `embed-target-not-projectable` (Appendix A).
- A reference `[[…]]` that carries a coordinate says the same text an inline
  projection of that coordinate would — a leaf's value, or a row's cells
  joined by `", "` — and links to the block that holds it. A whole column,
  and a value-tree node that holds more nodes, has no such text: the
  reference still resolves and links to that block, but carries no value of
  its own.
- *Note (non-normative):* a coordinate is stable only while the units above it
  are. Inserting a row moves every index below it — a projected row and a
  projected cell alike — which is why an id is preferable wherever a unit can
  carry one, why a reference that must survive edits should project from a
  `view` whose `where=` selects its row, why `summary` is a word rather than an
  index, and why `geml find` reports the containing block.

### 5.3 Recognition order and emphasis

Inline parsing of an unfenced block runs in two phases and assigns exactly one
parse to every input.

**Phase 1 — atoms** (left to right, in this priority):

1. Backslash escapes (`\` + ASCII punctuation → that literal character; `\` at
   line end → hard break), code spans, and inline math; their contents are not
   parsed further. A code span opens at a run of *n* backticks and closes at
   the next run of **exactly** *n* backticks — CommonMark's rule: a run of any
   other length inside it is content, which is how a span carries a backtick
   (``` ``a`b`` ``` is one span, and ``` `a``b` ``` is one span, not two), and an
   opening run with no such closer is literal text, after which scanning
   resumes. The content between the runs is verbatim; no space is trimmed.
   Inline math opens at a `$` and closes at the next `$`, its content verbatim.
   A `$` directly followed by another `$`, or with no `$` after it, opens
   nothing and is literal, and scanning resumes after it: `$$` is two dollar
   signs, and `$$x$` is a dollar sign before the math `x`.
2. Metadata interpolations (`{{key}}`); replaced with the scalar value, which is literal text (§4).
3. Images (`![alt](src)`), links, auto-refs (`[[#id]]`), inline projections (`![[#id]]`), and footnote refs (`[^id]`); a link or
   an auto-ref never nests inside a link: in a link's text `[…](…)` and
   `[[…]]` are literal text, so of links written one inside another the
   outermost is the link — while an image, an inline projection and a
   footnote ref are read there. A link's text and an image's
   alt run from the `[` to the `]` that balances it, counting only the brackets
   item 1 leaves outside a code span, inline math and a backslash escape —
   CommonMark's rule, those atoms binding tighter than link text: ``[a`]`b](x)``
   is a link whose text holds the code span `` `]` ``, and `[a\]b](x)` one whose
   text is `a]b`. The destination follows that `]` directly and runs from the
   `(` to the `)` that balances it on the same line, a `\` and the character
   after it never counting; it is kept as written, whitespace at either end
   aside, since a coordinate in it reads its own escapes (§5.2). Where there is
   no such `]`, or no such destination after it, the opening `[` or `!` is text
   and scanning resumes after it.

Text between atoms is literal. An **escaped** delimiter character is a literal atom
and is therefore not eligible for emphasis.

**Phase 2 — emphasis** runs over the **whole inline sequence** phase 1 produced:
literal text runs and atoms, in order. A delimiter pair MAY wrap atoms —
`*see the [spec](s.geml)*` is emphasis containing a link — but each atom is
**opaque**: characters inside one are never delimiters (a `*` in a code span or
a link destination stays what it is), and nothing inside an atom is parsed
further. Emphasis never spans a block boundary. Emphasis, strong, and
strikethrough are resolved by **delimiter-run flanking**:

- A **delimiter run** is a maximal run of `*`, or a maximal run of two or more `~`
  (a single `~` is literal), in literal text.
- Taking the source characters immediately before and after a run (the start and
  end of the inline sequence count as whitespace), a run is **left-flanking** if
  it is not followed by whitespace and either is not followed by punctuation or
  is preceded by whitespace or punctuation; **right-flanking** is the mirror. A
  run MAY **open** when left-flanking and MAY **close** when right-flanking.
- At an atom boundary, "the character before/after the run" is the atom's
  **edge source character** — the first or last character of the source span the
  atom consumed. `*` before `[link](x.geml)` sees `[` and after it sees `)`
  (both punctuation); a run after a hard break sees the `\n` the break consumed
  (whitespace), so it cannot close there. An escaped delimiter is an atom
  (§5.3(1)) whose edge characters are the backslash and the escaped character —
  never part of an adjacent run's length.
- **Punctuation** here is any character in a Unicode punctuation (`P*`) or symbol
  (`S*`) category — not merely ASCII. Curly quotes, guillemets, and the CJK forms
  `“` `）` `，` are punctuation exactly as `"` `)` `,` are, so `“*(foo)*”`
  emphasizes just like `"*(foo)*"`. (The `\` escape of §5.1 is the opposite: it
  applies to ASCII punctuation only, because no non-ASCII character is GEML
  syntax to begin with.)
- Pair runs in one left-to-right scan: each closing run matches the nearest
  preceding opening run of the same character. When a run can both open and close,
  a pairing whose two run lengths sum to a multiple of three is rejected unless
  both lengths are multiples of three (the **rule of three**).
- A matched `*` pair is **emphasis** (one delimiter per side) or **strong** (two
  per side, when both runs have two or more); a matched `~~` pair is
  **strikethrough** (two per side). Any delimiter left unpaired is literal.

*This is the CommonMark delimiter-run algorithm — flanking, the rule of three,
and pairing across inline atoms — restricted to GEML's delimiters: `*` and `~~`,
with no `_` emphasis and no reference links. `*text with a [link](x.geml)*` is
emphasis containing a link, exactly as in CommonMark
([GEP-0007](proposals/0007-emphasis-across-atoms.md)).*

---

## 6. Tables

Block type `table` accepts two interchangeable bodies, parsed to one model. A
table holds **facts**: it derives nothing and borrows nothing. Selecting,
deriving and aggregating a relation belong to the `view` block (§6.1), which
takes a table's output — or another view's — and publishes a relation of its
own.

**(a) Visual form**

```
=== table {#budget caption="Annual cost"}
| Plan  | Months | Rate |
|-------|-------:|-----:|
| Basic |      1 |   30 |
| Pro   |      2 |   30 |
===
```

A row's cells are split on `|`, with the outer pipes stripped; `\|` is a literal
`|` inside a cell, code spans included — as in GitHub's tables.

**(b) Data form** — delimited text, one row per line:

```
=== table {#fy25 caption="FY2025 revenue by segment ($M)" format=csv header=1}
Segment,   Q1,    Q2,    Q3,    Q4,    PriorFY
Cloud,     124.5, 131.2, 142.8, 158.3, 470.0
Hardware,  88.1,  84.6,  90.3,  95.7,  372.0
Services,  45.2,  47.8,  49.1,  52.6,  168.0
===
```

The derived columns and the total those numbers ask for are a `view`'s, over
this table:

```
=== view {#fy25-report src=#fy25 \
          compute="FY [%.1f] = Q1 + Q2 + Q3 + Q4; \
                   YoY [%.1f%%] = (FY - PriorFY) * 100 / PriorFY" \
          summary="Segment = 'Total'; \
                   Q1 = sum(Q1); Q2 = sum(Q2); Q3 = sum(Q3); Q4 = sum(Q4); \
                   PriorFY = sum(PriorFY); FY = sum(FY); \
                   YoY [%.1f%%] = (sum(FY) - sum(PriorFY)) * 100 / sum(PriorFY)"}
===
```

*The `{…}` attribute object is split with the `\` line continuation of §4 — the
backslash and the newline become one space. The backslashes are load-bearing:
without them the opening fence never closes its `{…}`, and the whole block —
fences and all — is a paragraph.* The example resolves to:

| Segment | Q1 | Q2 | Q3 | Q4 | PriorFY | FY | YoY |
|---------|----:|----:|----:|----:|--------:|------:|-----:|
| Cloud | 124.5 | 131.2 | 142.8 | 158.3 | 470.0 | 556.8 | 18.5% |
| Hardware | 88.1 | 84.6 | 90.3 | 95.7 | 372.0 | 358.7 | -3.6% |
| Services | 45.2 | 47.8 | 49.1 | 52.6 | 168.0 | 194.7 | 15.9% |
| **Total** | **257.8** | **263.6** | **282.2** | **306.6** | **1010** | **1110.2** | **9.9%** |

- **Header** — a data body's first row is its header unless `header=false`
  (or `header=0`) says otherwise. `header` is a boolean (§4): `true`/`1` is the
  default and need not be written, and any other value reads as the default. A
  headerless body carries spreadsheet letter column names (`A`…`Z`, `AA`…;
  §5.2) and is as wide as its widest row. A visual body's header is the row
  just above its first separator row — the row of `---` cells, which also sets
  each column's alignment — and every row below the separator is a body row; a
  visual body with no separator row, or one that opens with it, has no header.
- **Delimiter** — a data body splits on its format's natural delimiter: `,` for
  `format=csv`, a tab for `format=tsv`. `delim=` overrides it with any single
  character, so a European `;`-separated CSV or a `|`-delimited export is
  readable as it stands. The value MUST be exactly one character; anything else is
  a `bad-table-delimiter` error, and the natural delimiter is used so the rest of
  the table still reads. Attribute values carry no escape syntax (§4), so a tab
  delimiter is spelled `format=tsv`, never `delim="\t"`. A data body splits on the
  delimiter and on nothing else: with `delim="|"` the outer pipes of `| a | b |`
  are cells of their own — stripping them is the visual form's rule (a), not this
  one. `delim` refines the data form, it does not select it: on a table with no
  data `format` it is ignored, with an `ignored-table-delimiter` warning.
- **Cell text** — a cell's text is what lies between its delimiters, with leading
  and trailing whitespace — the Unicode `White_Space` property, as in §4 —
  removed. A cell whose text is written as §4 writes a number holds that
  number, and a number is finite: text that spells one past binary64's range
  (`1e3080`) is text, and sorts, sums and compares as text.
- **Row width** — a table has as many columns as its header row has cells, or,
  with no header, as its widest row has. A body row with more cells is cut to
  that width and one with fewer is padded with empty cells; either is a
  `ragged-table-row` warning naming the row, so a cell the model drops is
  never dropped silently.
- **Size** — a table or view holds at most `table-cells` cells (§9.2): its
  columns times its body rows, padded cells included. One that would hold more
  is a `table-too-large` error and keeps no rows — a header of a few thousand
  columns over a few thousand one-cell rows is a few kilobytes of input.
- **Data from elsewhere** — instead of an inline body, a table MAY name where its
  data comes from. For a `table` block that is the `src=` attribute (a `diagram`
  spells the same idea `data=`; see Appendix B.3), and it names a **data file**:
  a path relative to the document, or an `http(s)` URL, read under the block's
  `format=csv`/`tsv` — the file's suffix does not matter. A `src=` that names a **block** — `#id`,
  or `doc.geml#id` — is an **error** naming `view` (§6.1): a block's output is
  something another block derived, and a table holding facts someone else
  derived would be neither. A **local** file is read at **build time**: a
  processor MUST resolve it, read it, and parse its lines exactly as it would
  parse them written in the body — under the block's own `format=`, `header=`
  and `delim=` — so its rows are the table's model, and a column name a `view`
  or a `geml-chart` reads from it is checked then, like any other. A file that
  cannot be resolved, and a URL in any scheme other than `http(s)`, are each
  `unresolvable-table-source` (Appendix A), and leave the table empty — no
  columns and no rows. A **remote** `http(s)` file is the exception: it is fetched by
  the renderer, never the parser (§9.4), so at build time the table has no
  model at all — not an empty one, since its columns are not known either — and
  the column names a `view` or a chart reads from it are validated when the
  data is — by the renderer. A local file this run does not read, for want of
  a document resolver, leaves the table in the same state (§3.3). Only the `src` text — never the resolved contents —
  enters the `.gemlhistory` hash. A table MUST NOT carry both `src` and an
  inline body (an error). Inlining stays the default; `src` is an explicit
  choice.

The four rules that follow — computed columns, results a cell cannot hold, the
summary row, and the display format — define the **grammar** `compute=` and
`summary=` take. Those two attributes are a `view`'s (§6.1), not a table's; the
grammar is defined here because it is the same grammar wherever a relation is
derived, and a `table` that carries either attribute is an `unknown-attribute`
warning like any other misplaced key (§8.2).

- **Computed columns** — `compute` lists one or more `Name = expr` formulas
  separated by `;`. Each `expr` is evaluated once per data row over `+ - * / ( )`
  and unary `-` and `+` (with `*`/`/` binding tighter than `+`/`-`,
  left-associative). A number in a formula is written as §4 writes one, its
  sign aside: digits with an optional fraction, or a fraction alone, and an
  optional exponent (`1.5`, `.5`, `1e3`). A run of digits and dots that is no
  such number (`1.2.3`), or one past binary64's range (`1e400`), is an error
  in the formula.
  When encountering empty or non-numeric cells, row-level computation treats them as `0` to allow the formula to complete, and MUST report each substituted cell as a `compute-non-numeric-cell` warning: the total is still produced, but a reader is told which cell it rests on rather than being handed a silently wrong number. Conversely, when evaluating aggregate functions, `count` tallies all non-empty cells, while the others (like `sum` or `avg`) skip non-numeric cells (they do not count towards the total or denominator). Columns are referenced by header name — quoting
  names with spaces in single quotes, e.g. `'Unit Price'` — or by spreadsheet
  letter (`A`, `B`, …, `AA` the 27th). A formula MAY reference an earlier computed column (above,
  `YoY` references `FY`); references MUST be acyclic. Computed columns are appended
  after the data columns in formula order and are NOT written in the body.
- **Results a cell cannot hold** — division by zero yields ±∞ and `0 / 0` yields
  NaN. Neither is a table value: the cell MUST hold no value and MUST display
  `-`, and the processor MUST report a `compute-not-a-number` warning naming the
  cell. Because the cell then holds no value, a later formula or aggregate reading
  it treats it as any other non-numeric cell (counted as `0` in a row formula,
  skipped by `sum`/`avg`). This applies to `summary` expressions identically. A
  zero denominator is a fact about the data, not a defect in the document, so it
  is a warning and the document stays conforming — but it is never silent.
- **Summary row** — `summary` defines a single row at the foot of the table, as
  `Cell = value` entries separated by `;`, the left side naming the target
  column. Each `value` is either a string/number literal used as a label
  (`Segment = 'Total'`) or an expression combining the aggregates `sum, avg, min,
  max, count` — each applied to one column — with `+ - * / ( )` and literals
  (`(sum(FY) - sum(PriorFY)) * 100 / sum(PriorFY)`). Aggregates fold a column
  over the data rows and are the only construct that crosses rows; every column
  reference in a summary expression MUST be reduced by an aggregate (a bare
  column name has no value in the summary row). Unspecified columns are blank.
- **Display format** — a computed column or summary cell MAY carry a `[printf]`
  format bound to its name on the left: `FY [%.1f]`, `YoY [%.1f%%]` (`%%` is a
  literal percent). The format is numeric and affects display only, not the
  stored value. Without a format a number shows rounded to 12 significant digits,
  then in its shortest round-trip form (ECMAScript Number-to-String: `1e+21` past
  `1e21`). A format is one of `%.Nf`, `%.Ne`, `%d`, `%.Ng`, or `%%` for a literal
  percent. Rounding is to nearest, ties away from zero, on the exact value; `%e`
  writes at least two exponent digits; `%g` keeps N significant digits. Width and
  flags are not part of a format and are ignored. There is no date/time format:
  cell values are string, number, or boolean (§4); dates are written as plain
  ISO-8601 text.

  The split is defined on the left side of a formula, and only there: a format
  is the LAST `[…]` group of the left side, it MUST end the left side (trailing
  whitespace aside), it MUST NOT contain `]`, and it MUST contain a `%`.
  Everything before it, trimmed, is the column name. The `%` test is what lets a
  column name be bracketed: in `[Data] = A + B` nothing matches, so the column is
  named `[Data]`; in `[Data] [%.1f] = A + B` the format is `%.1f` and the column
  is still `[Data]`.
- **Excluded by design**, to keep tables a document feature rather than a
  spreadsheet engine: single-cell and range addressing (`@3$4`, `@2$1..@4$3`),
  relative-row references (`@-1`), conditionals, cross-table `remote()`
  references, lookup/VLOOKUP, and any embedded program (no Lisp, no JS).

### 6.1 The `view` block

A `view` publishes a relation **derived** from another one. It takes **no body**
— a body alongside `src=` is an error — and a **required `src=`** naming a data
file (`rows.csv`), a block in this document (`#tickets`), or a block in another
(`other.geml#tickets`). The block is a `table`, a `view`, or a `data` block
whose value is a record array (below); a `src=` that resolves to any other
block is an error: it publishes no relation to derive from. A data
file is read as a table's `src=` reads one (§6): a local file at build time —
`tsv` when its suffix is `.tsv`, `csv` otherwise, its first row the header — a
remote `http(s)` one at render time; one that cannot be resolved or names
another scheme is `unresolvable-table-source`. A view whose relation cannot be
derived — it has no `src=`, its `src=` resolves to nothing or to no relation,
or its chain of sources meets a cycle or runs past `chain-depth` (§9.3) — is
**empty**: no columns and no rows, as a table whose source cannot be read is,
and none of its other attributes is applied.

- **Selection.** `where="<expr>"` keeps rows; `order="<key>[ asc|desc][, …]"`
  sorts, `asc` being the default; `limit=<n>` takes the first *n* after
  ordering; `select="<column>[, …]"` narrows AND reorders the columns, taking
  names only — an `=` inside it is an error naming `compute=`.
- **Derivation.** `compute=` and `summary=` take the grammar §6 defines.
- **Aggregation.** `by="<column>[, …]"` groups; `aggregate="<name> =
  <fn>(<column>)[; …]"` names the group's columns in `summary=`'s grammar and
  with its aggregates. `by=` with no `aggregate=` is the **distinct** set of
  those keys, and groups appear in first-seen order. `aggregate=` with no `by=`
  is an error: one aggregate row over every row is `summary=`. On a grouping
  view `compute=` is per **input** row, so an aggregate formula there is an
  error naming `aggregate=`.
- **The `where=` expression** compares a column against a number — written
  as §4 writes one, sign and exponent included: `n > -1`, `n < +2.5e3` — or a
  single-quoted string with `= != < <= > >=`, combined with `not`, `and`, `or`
  (in that precedence) and parentheses. The sign stands directly before its
  digits — `n > - 1` is an error — and the number is finite: `n < 1e400` is an
  error, not an infinity for every cell to be compared against. A column name may be single-quoted when
  it carries spaces. A cell that is not a number never matches a numeric
  comparison, which is data rather than a diagnostic — but a numeric comparison
  against a column holding **no** numeric value at all is an error, because the
  filter could only ever match nothing.
- **Column lists.** `select=`, `by=` and `order=` take column names separated
  by `,`. A name may be single-quoted, as in `where=`: an entry that begins with
  `'` runs to the next `'`, a `,` inside the quotes does not separate, and an
  entry quoted whole names the column between the quotes. Any other entry names
  the column its trimmed text spells, spaces and all, so `order="Unit Price
  desc"` sorts `Unit Price`. An `order=` key's direction is a last word `asc` or
  `desc`, in any case, set off by whitespace. A list takes names only: a
  spreadsheet letter (§6) refers to a column inside a §6 expression — the right
  side of a `compute=`, `aggregate=` or `summary=` entry — and nowhere else, so
  neither a list, a `where=` nor an entry's left side reads one.
- **An entry in error** is reported, and the rest of its attribute still
  applies. A `select=` or `order=` entry in error contributes nothing, so a
  `select=` with no valid entry leaves the view no columns. A `compute=` or
  `aggregate=` formula that cannot be read or evaluated still adds its column,
  every cell of it empty; an entry with no `Name =` adds nothing. A `summary=`
  entry in error contributes nothing, and the summary row stands. `by=` and
  `where=` are each one unit: a `by=` naming a column the relation does not
  carry, or a `where=` that cannot be read or names such a column, is not
  applied, and neither is the `aggregate=` of a `by=` that is not.

**Evaluation order** is SQL's logical processing order:

> `src` loads → `compute`'s per-row formulas → `where` filters →
> `compute`'s aggregate formulas → `by`/`aggregate` folds → `order` sorts →
> `limit` truncates → `select` narrows → `summary` aggregates.

`compute=` therefore runs in **two passes**, and `where=` MAY name a column a
per-row formula produces. It MUST NOT name one an **aggregate** formula
produces: that value depends on which rows the filter keeps, so the filter would
decide its own input, and the error names the formula rather than the reference.
The reward is that `sum(FY)` means one thing — over the rows shown — in both
`compute=` and `summary=`. `select=` running after `order=` and `limit=` is what
lets those name a column the view does not show, without a second scope rule;
`summary=` running last makes the report row a total of what the reader sees,
and it MUST target a column that survived `select=`.

**Ordering is deterministic across processors.** Each key's kind is decided once
over the whole column: numeric when every cell of it holds a number, text
otherwise. Text compares by **UTF-16 code unit** — never by a locale collation,
which would make a row order depend on the machine. The sort is **stable**: ties
keep source order, which is what makes `limit=` reproducible.

**What a view sees.** A `src=` naming a block takes that block's **tuples
together with the columns it computes** — derivation is encapsulated, so a
consumer depends on column names rather than on how they were produced. The
source's `summary=` row does **not** cross: `compute=` extends each tuple and
leaves a relation, while an aggregate row is a different relation stacked
underneath. A `compute=` that defines a column the source already publishes is
legal and earns a `shadowed-source-column` warning; the source's column is then
unreachable in this block.

**A record array is a relation.** A `data` block whose value is a **record
array** — a non-empty sequence of maps (§3.2) — reads as a table: its columns
are the records' keys, each where the body first writes it — a `csv` body's
header, left to right — and each record is one body row. A cell's text is the
value the record holds under that column's key — a string as it stands, a
number or a boolean as JSON writes it, a map or a sequence as its JSON text
with no whitespace and each map's keys in UTF-16 code unit order — and is
empty for `null` and for a key the record lacks. That text is plain: it is
never read as inline content. A cell holds a number when its value is a
number, and when its value is a string that, leading and trailing whitespace
aside, a table cell would read as a number (§6) — so the strings a `csv` body holds filter,
order, aggregate and chart as the same file's cells would in a `table`. The
relation holds to `table-cells` (§6) as any other. A `data` block that has no
value tree in this run — a remote source, a format without an engine (§3.2) —
defers the view, as a remote table does (§3.3); one whose body its engine
rejected, or whose value is anything but a record array, is no relation, and
the `src=` naming it is the error above.

**Chaining terminates.** A view MAY be another view's `src=`, which is how
filtering groups (SQL's `HAVING`), a re-sort or a second projection are spelled.
A `src=` chain that returns to where it started is an error naming every view in
the cycle, and the depth of a legal chain is bounded exactly as a nested
`embed`'s is (§9.3).

**No rows matched is not an error.** A view whose filter keeps nothing renders
its header and an empty body; the unknown-column error is what catches the typo
that would otherwise empty it silently. A view has no bytes of its own, so a
coordinate (§5.2) **reads** its cells and can never write one — the write is
refused, naming the source relation.

---

## 7. Graphics

Block type `diagram` hosts an external diagram DSL.

```
=== diagram {#flow format=mermaid caption="Review flow"}
graph LR
  A[Draft] --> B{Review}
  B -->|ok|   C[Publish]
  B -->|back| A
===
```

- `format` selects a pluggable renderer (`mermaid`, `graphviz`, `d2`,
  `plantuml`, …).
- Body is `raw` and passed verbatim to that renderer.
- A processor MUST expose the renderer registry and MUST NOT interpret the body.
  An unknown `format` is a warning; body is preserved.
- `#flow` makes the diagram referenceable: `see [[#flow]]`.

### 7.1 Data-bound charts

A `diagram` MAY declare a data source with `data=`, taking the same three
target forms as a table's `src=` (§6): a data file (a document-relative path
or `http(s)` URL standing for an anonymous table, read as `tsv` when its
suffix is `.tsv` and as `csv` otherwise; or a local `.json`/`.jsonl` file for
an anonymous record source); `#id`
naming a block in this document; or `doc.geml#id` naming a block in another
document. The processor MUST resolve the reference and supply a **table
model** to the renderer. A `table` block contributes its model (computed
columns included); a `data` block (§3.2) whose value is a **record array**
— a non-empty sequence of maps — contributes the relation §6.1 reads from
one: record keys as columns in first-seen order, and a string that spells a
number a number. Every column the chart
references MUST be present with a scalar value in every record; columns the
chart does not reference may hold anything. A dangling reference, a target
of none of these forms, or a record violating the rule is a build
**error**. The processor still does NOT interpret the body.

The built-in `geml-chart` renderer draws a table as a chart. `format` still only
selects the renderer; the chart is described entirely in **attributes**, so the
processor validates it (the body stays empty — a non-empty body is a warning):

```
=== diagram {#rev format=geml-chart data=#fy25 type=bar x=Segment y=Q1 caption="Q1 revenue"}
===
```

`data=` may name a `view` as readily as a `table`, and for a **derived** column
it must: charting §6.1's `FY` is `data=#fy25-report y=FY`, since that is the
block which publishes the column.

- `type` — `bar | line | area | pie | scatter`. It only changes how the channels
  are drawn; it never adds new attributes.
- Encoding channels (a closed set): `x` (category), `y` (value; a comma list is
  multiple series), `series` (group by a column), `size` (scatter bubble).
  Required: `x`, `y`. A channel a type does not use is a warning: `size` on
  any type but `scatter`, `series` on a `pie` — and a `pie` draws one `y`
  column, so every further one is ignored with the same warning. What a type
  does not draw is said only of one of the five types; a missing or unknown
  `type` is its own error.
- Each problem in a chart's attributes is its own diagnostic, and they are
  checked whether or not the data is here: a missing `type` and a missing `x`
  are two errors. The checks against the data are each its own too, made when
  the data is here: every column the chart draws (`x`, each `y` column as
  written, and `series` or `size` where the type draws them), the summary row
  `rows=` asks for, and the cells of each `y` column and of `size`, over the
  rows charted, which must be numbers or empty.
- `rows` — `data` (default, summary row excluded), `all` (data + the summary row
  as one extra point), or `summary` (only the summary row).
- Column names, the `data` id, and `rows` are validated against the table:
  a typo'd column or a dangling id is a build error. A local data file is read
  at build time, as a table's `src=` is (§6), so its columns are checked then
  too; only when the data is remote — an `http(s)` URL fetched at render time
  per §9.4 — or not read in this run (§3.3) is column validation deferred to
  the renderer.
- Charts that need more (annotations, reference lines, heatmaps, …) use a hosted
  DSL instead: `=== diagram {format=vega-lite data=#fy25}` with the spec in the
  body. The body is raw and NOT column-checked.

---

## 8. Conformance

This specification defines three conformance classes. A product claims each one
separately: a validator that never renders is a conforming **parser** without
being a conforming **renderer**, and is not thereby non-conforming.

### 8.1 Conforming document

A **conforming GEML document** is a normalized character stream (§0.5) that a
conforming parser processes without emitting any diagnostic of severity
`error` (Appendix A).

Warnings do not make a document non-conforming: they mark constructs a
processor could not fully interpret but MUST preserve — an unknown block type,
an unknown diagram format, an unchecked cross-document reference.

Every input is nonetheless *parseable*: §2, §3, §5.3 and §6 assign exactly one
document model to any character stream. There is no input a conforming parser
may reject, refuse to model, or fail on — a non-conforming document still
produces a model, alongside the errors that describe it.

### 8.2 Conforming parser

A conforming parser MUST:

1. Normalize its input exactly as §0.5 requires.
2. Parse the typed-block primitive (§3) and the attribute object (§4).
3. Build a document model in which every block id is unique and resolvable.
4. Resolve inline emphasis (§5.3) and list nesting (§2.2) so that every input has
   exactly one parse.
5. Emit an **error** on any unresolved internal or cross-document reference (§5).
6. Treat an unknown block `type` and an unknown diagram `format` as
   **warnings**, never errors, preserving the body verbatim.
7. Report every diagnostic with the **code and severity** Appendix A assigns it.
8. Observe the resource limits of §9.2, degrading to a diagnostic rather than
   failing.
9. NOT require any specific editor, and NOT depend on raw HTML.
10. Provide the eleven **editing operations** below, to the effect the `edits`
    cases of the conformance suite (§8.4) pin. Each takes the addresses a
    listing gives (§4; a heading's address denotes its section, through the
    last line of its last subsection). Each one that rewrites the document
    changes only the lines of the unit it names and leaves every other byte as
    it was (§0.5), parses the result before it is written, and — when that
    result would carry an **error** — writes nothing and refuses with a code
    from Appendix A.6. An edit through a coordinate (GEP 0011) changes only the
    text of the value it names, or puts a new one beside its neighbours,
    separated as they are. When that value lives in the file a `data` block's
    `src=` names (§3.2), the edit rewrites that file, not the document, and
    only replaces a value already there: the new text takes the old value's
    extent, the file is read again by the engine that read it, and the
    coordinate MUST read back as exactly the text written. A file that no
    longer reads, or a value that reads back as more or less than was written,
    writes nothing and is `broken-result`; inserting or removing a value in
    such a file is `bad-address`. `delete` is the one exception on both counts: it is
    idempotent — an address that names nothing is reported, not refused — and
    it may leave a reference dangling, reporting each one, since that
    reference is the next thing to edit.

    | Operation | Takes | Effect |
    |-----------|-------|--------|
    | `list` | the document | every addressable unit: address, kind, lines |
    | `find` | text | the units whose source contains it, as addresses |
    | `get` | an address, optionally a part (`head`, `intro`, `body`) | the unit's source, byte for byte |
    | `check` | the document | its diagnostics (Appendix A) |
    | `to` | a format (`geml`, `md`, `json`) | the document projected into it |
    | `replace` | old text, new text, optionally an address to stay inside | the occurrences swapped; an id is not text and is never changed |
    | `set` | an address, optionally a part, content | that unit — or that part — replaced by the content; through a coordinate, that value, appended one past a sequence's last element, added under a key a map lacks |
    | `add` | content, and where: `append`, or `before`/`after` an address | the content inserted as new units; before/after a sequence element a coordinate names, as one new element |
    | `delete` | addresses | those units removed; a coordinate, given alone, removes that member, element or `meta` key |
    | `rename` | an id and a new id | the id and every reference to it rewritten, nothing else |
    | `revert` | an id and a revision selector | the unit restored from the document's `.gemlhistory` (geml-history/v1): spliced back, resurrected, or removed |

### 8.3 Conforming renderer

A renderer is OPTIONAL: a conforming parser need not produce output in any
presentation format. A renderer that does MUST:

1. Present the document model a conforming parser produced, without
   reinterpreting the body of a `raw` block (§3).
2. NOT execute a `code` block, and NOT interpret a `diagram` body (§7) other
   than by handing it to the registered external renderer (§9.1).
3. Uphold the sink requirements of §9.5 for document-controlled text.
4. Omit blocks marked `hidden` (§4) from its output while keeping them in the
   model.

### 8.4 The conformance suite

A **conformance suite** accompanies the spec: input `.geml` paired with a
normalized projection of the expected document model. The suite is the normative
reference for the rules this document states algorithmically — inline emphasis
(§5.3), list nesting (§2.2), atom precedence, and metadata interpolation (§4). A
second, independent implementation conforms when it reproduces every case. In the
reference repository it lives under
[`geml-parser/test/conformance/`](https://github.com/geml-spec/geml/tree/main/geml-parser/test/conformance).

The suite's `edits-*.json` files pair an input with one of §8.2(10)'s
operations and the outcome: the rewritten document, the operation's output, or
the refusal's code. They are where "the same effect" is decided — an
implementation reproduces them, or it does not provide the operation.

### 8.5 Versioning

The specification is versioned independently of any implementation. This
document is **GEML 1.0**; the reference implementation's package version tracks
its own release cadence and is not a specification version.

An implementation states conformance as "conforms to GEML 1.0". A processor
encountering a construct it does not know MUST degrade as §8.2(6) requires —
that is the format's forward-compatibility mechanism, and it is why adding a
block type or a diagram format is not a breaking change.

The **type registry** (§3) is open. A type name that is not defined by this
specification and not registered SHOULD contain a hyphen (for example
`acme-invoice`), reserving unhyphenated names for future versions of this
specification. Diagram `format` names follow the same convention.

### 8.6 How this specification is extended

A hyphen keeps an extension out of this specification's way; it does not tell a
processor what the name means, and §8.2(6) still requires the name to degrade to
a warning. `profile` is how a document says which extensions it is using, and it
is the **only** way this specification is extended: §8.5's registry is open, and
this section is the whole of how it opens. The key is declared in `=== meta` and
holds a space-separated list of **vocabulary names**:

```geml
=== meta
profile = "acme-invoice/v1 acme-style/v1"
===
```

#### 8.6.1 Application-layer vocabularies

A vocabulary admits three things and no others: block `type` names (§3),
attribute keys (§4), and `diagram` `format` names (§7). What those names mean is
defined by the vocabulary, not here; this section defines only how they come to
be admitted. For the types it admits — and only those — a vocabulary also
declares how their bodies are read (§8.6.2 rule 4).

A `diagram`'s `format` selects a **renderer**, and its body is `raw` whichever
renderer is named, so admitting one cannot move the document model. The `format`
of a `table` or a `data` block is a different thing wearing the same key: it
selects how the body is **parsed**, producing the table grid and the value tree
the model carries. Those are therefore NOT admissible — a declaration that
changed them would change the model, which rule 4 forbids.

Everything else belongs to this specification and changes only through it. A
vocabulary MUST NOT introduce or alter:

- the **grammar** of §§2–5: fences, headings, lists, attribute objects, inline
  syntax, references;
- the **diagnostic catalogue** of Appendix A, including the severity of any code;
- the meaning of any name this specification already defines.

A vocabulary that declares a body mode is declaring what its **own** types
hold. It may not restate the body mode of a type this specification registers —
`text` is `flow`, a `data` block's is its format engine's — because that would be
redefining a name it does not own, which is the last entry above. What decides
whether a construct belongs here or in this specification is therefore not a
property of its body but a question of ownership: a construct every reader of
GEML should be able to read is this specification's, and one that serves a single
application is a vocabulary's.

Diagram `format` names follow §8.5's hyphen convention as well. A format no
declared vocabulary admits degrades to a warning with its body preserved
(§8.2(6)); one that a recognized vocabulary admits is not reported as
`unknown-diagram-format`, just as an admitted type is not reported as
`unknown-block-type`.

#### 8.6.2 Rules for a conforming processor

A conforming processor:

1. MUST NOT report an admitted `type` as `unknown-block-type`, nor an admitted
   attribute key as `unknown-attribute`, when the document declares a vocabulary
   the processor recognizes.
2. MUST admit names ONLY through that declaration. A processor MUST NOT infer a
   vocabulary from a document's content, its file name, or its file extension.
   An inference is implementation-specific knowledge, and a second
   implementation would have to reproduce it exactly to agree about diagnostics
   — which is §8.4's conformance surface leaking into one implementation's
   private habits.
3. MUST treat a declared name it does not recognize as admitting nothing, and
   MUST report `unrecognized-vocabulary` naming it. The declaration is not an
   error — the document is valid, and it is the processor's view of it that is
   incomplete, in a way the reader is now told about rather than left to
   discover. A processor that resolves an `=== embed` (§3) MUST report the
   target's unrecognized declaration too, at the embedding block: §3 parses the
   target as a document in its own right, so the host renders those blocks raw,
   and the host is the document the reader is looking at. It MUST report this
   only for a target **this document itself names**: a document reached solely
   through another document's embeds is not one this document has any
   relationship with, and naming it — its path, or the vocabulary it declares —
   would disclose a dependency of the target that the host never took content
   from. This is the line
   between two kinds of diagnostic — one about what this PROCESSOR cannot do,
   which follows the content wherever its effect shows, and one about a
   DOCUMENT's own fault, which stays with the document that has it. **Which
   vocabularies a processor recognizes is implementation-defined**, and a
   processor that recognizes none is conformant.
4. MUST NOT let admission change the set of addressable units, except as the
   vocabulary's declared body modes require and only in a processor that
   recognizes it. A processor that does NOT recognize a vocabulary reads every
   type it would have admitted as `raw` — the body §8.2(6) gives an unknown type
   — and has reported rule 3's diagnostic, so the difference between the two
   readings is announced rather than silent. Admission never changes the address
   a document's recognized blocks carry, nor any address outside the admitted
   types' bodies.

Rule 3's report is what makes rule 4's exception safe to grant. A processor
that cannot read a vocabulary's bodies says so, so a reader never mistakes a
partial view for the whole one, and an address that resolves under one processor
and not under another is accompanied by the reason. §3.2 already works this way
for a RESERVED `data` format a processor ships no engine for: the body stays raw,
`data-format-no-engine` says why, and the value tree that format would have
produced is not addressable in that processor. A vocabulary's bodies are the same
situation with the same remedy.

§8.4's suite is unaffected either way, because it is stated over the document
model and diagnostics were never part of it — rule 1 is already entirely about
diagnostics differing with what a processor recognizes. What keeps a document
safe to edit across a boundary is not this rule but §3: every document is parsed
under its own `=== meta`, so block extraction, block replacement and `=== embed`
read a target under the target's own declaration, and content moved between
documents cannot change meaning in transit.

#### 8.6.3 Naming and versioning

Vocabulary names SHOULD carry a version (`name/v1`), so that a changed
vocabulary is a different name and a document says which one it means, and
SHOULD contain a hyphen for the reason §8.5 gives.

---

## 9. Security and resource limits

A GEML document is frequently machine-generated and frequently untrusted: it
may arrive from a model, a pipeline, or a pull request. This section states what
a processor MUST guarantee when the document is hostile. It applies to every
conformance class of §8.

### 9.1 Documents are data, never code

A processor MUST NOT execute or evaluate any part of a document:

- a `code` block's body is stored text; it MUST NOT be run (§3);
- a `diagram` body MUST be passed verbatim to the external renderer selected by
  `format` and MUST NOT be interpreted by the processor (§7);
- an engine for a `data` format (§3.2) is code, so it comes from whoever
  invokes the processor: a document MUST NOT be able to name, locate or load
  one, and a host that takes engines from a project's own files SHOULD have the
  user's consent before it runs them, and again whenever those files change;
- there is no raw-HTML escape hatch (§1(5)) and no expression language beyond the
  closed arithmetic of §6 — which has no conditionals, no lookups, no
  cross-table references, and no embedded program by construction.

### 9.2 Resource limits

A processor MUST bound the depth to which it will recurse over a document, for
each of: typed-block nesting (§3), list nesting (§2.2), and inline nesting
(§5). On reaching a bound it MUST emit the corresponding
`*-nesting-too-deep` error (Appendix A) and continue processing the remaining
input. It MUST NOT overflow its call stack, abort, or fail to produce a model.

The nesting bounds are implementation-defined; a processor SHOULD admit at
least `nesting-floor` levels of each, which is far past any document written to
be read.

Other bounds are **fixed**, because two processors have to stop at the same
place: what they refuse is in the model, or decides how far a chain is
expanded. Each stands where a small input could otherwise demand unbounded
work — ten kilobytes of `[` exhaust a recursive reader's stack, a few kilobytes
of table header pad out to millions of cells, and a chain of views or
transclusions is as long as its author makes it.

Every number this specification fixes is in this table, and only here: the
rest of the text names it, and the conformance suite takes its boundary cases
from it (§9.6).

| Name | Value | What it bounds | Past it |
|---|---|---|---|
| `chain-depth` | 16 | links in a chain of nested transclusions, or of `view` sources (§9.3) | the next link is not expanded; a `view` is `view-source-too-deep` |
| `data-depth` | 200 | sequences and maps nested in a `data` body's value tree (§3.2) | `data-parse` |
| `table-cells` | 1,000,000 | a table's or view's columns times its body rows, padded cells included (§6) | `table-too-large`, and the table keeps no rows |
| `nesting-floor` | 64 | the typed-block, list and inline nesting a processor SHOULD admit at least | the processor's own bound decides, with `*-nesting-too-deep` |

`table-cells` bounds one relation, and a document can hold any number of them:
twenty views of one million-cell table are twenty million cells from a few
hundred bytes of input, and so are twenty tables naming one data file. A
processor SHOULD therefore bound the cells it reads into one document's
relations from anywhere but the document's own text — each `view`'s copy of its
source, and each data file a block reads — summed over the document. The bound
is implementation-defined, and a document that reaches it is not one two
processors are required to agree on; a relation past it is `table-too-large`
and keeps no rows.

A processor MUST NOT construct a regular expression, a shell command, or any
other executable form from document-controlled text without escaping that text
for the target grammar. *Block ids, class names and attribute values are all
document-controlled; a `.geml` file is an untrusted input in the same sense a
`.zip` is.*

### 9.3 References, cycles and termination

Reference resolution MUST terminate on every input, including one crafted to
make it loop:

- **Internal references** cannot loop: ids are unique per document (§4), so
  resolving `#id` is a lookup, not a traversal.
- **Cross-document references** are *checked* exactly one level deep. A
  processor collects the target document's ids *without* resolving that
  document's own references, so two documents that reference each other
  terminate when validating references.
- **Content transclusion** (an `embed` block or inline projection expanding its
  target in place) is recursive, and is bounded twice. **Steps:** expanding a
  transclusion yields the content its target selects — the whole document, a
  block, a heading's section narrowed by `part=`, or a stretch of prose — and
  the transclusions inside that content are the next steps; those elsewhere in
  the target's document are not expanded and are not steps. A coordinate
  selects a value, and an inline projection that is itself an error (§5.2)
  expands nothing, so neither is a step. **Cycles:** a processor MUST track the
  chain of expansions and report `transclusion-cycle` when a step's target is
  in another document already on the chain — counted per document, so
  `a → b → a#z` is a cycle whether or not `#z` would lead back — or is a target
  in its own document that the chain is already expanding.
  `=== embed {src=#local}` is ordinary; a projection of the paragraph that
  holds it, an `embed` of a heading's section written in that section, and two
  blocks that project each other are cycles. A processor reports one
  `transclusion-cycle` for each line of the checked document on which a
  transclusion starts a chain that meets a cycle. A processor MAY bound the
  total work it spends walking one document's chains, as §9.2 bounds nesting;
  the bound is implementation-defined, and a document that reaches it is not one
  two processors are required to agree on. **Depth:** a chain of nested expansions MUST NOT be followed
  past `chain-depth` links (§9.2): the nested `embed` or projection at depth
  `chain-depth` is expanded, the one inside it is not, and what stands in its
  place is the renderer's (§8.3). The same bound holds for a `view`'s `src=`
  chain (§6.1), where a chain of more than `chain-depth` views is
  `view-source-too-deep`. The bound is fixed rather than implementation-defined
  like the nesting bounds because it is observable: two processors MUST agree on
  whether the link past it is expanded.
- **Computed columns** (§6) are evaluated in declaration order, and a formula
  sees only data columns and *earlier* computed columns. A self-reference or a
  forward reference is therefore not a cycle but an unknown column, reported as
  `compute-error`. GEML tables need no cycle detector: the evaluation order
  makes the dependency graph acyclic by construction.

### 9.4 Cross-document resolution and external data

Resolving a cross-document reference (§5.2) reads a file named by the document.
A processor MUST confine that resolution to an explicitly configured root
directory, MUST resolve every symbolic link before deciding whether a target is
inside the root, and MUST refuse a target that escapes it. Resolution MUST
**fail closed**: a processor that cannot establish a confinement root resolves
nothing and reports `unresolvable-document`, rather than falling back to an
unconfined lookup.

A media `src` (§5.1), and a table source naming an `http(s)` URL (§6), are
fetched at **render time** by the renderer and are never read by the parser. A renderer MUST treat such a
source as untrusted input. Where documents may come from untrusted authors, a
renderer SHOULD confine `src` to the document's own origin or directory and
SHOULD require an explicit opt-in before performing `http(s)` fetches: a fetched
URL discloses the reader's address, and the fact and time of reading, to whoever
controls it.

A renderer that confines `src` MUST judge it by the URL a user agent resolves
it to, not by how it is spelled. A user agent drops C0 controls and spaces, and
in an `http(s)` or `file` URL reads `\` as `/`: `/\host/x`, `\\host\x` and
`\/host/x` are all the network path `//host/x`, another origin, however much
they look like a path beside the document.

Because external data is fetched at render time, its contents never enter the
`.gemlhistory` hash — only the `src` text does (§6).

### 9.5 Sink requirements

A destination in a link or an embed (§5.1, §5.2) that names a URL scheme other
than `http`, `https`, `mailto` or `tel` MUST NOT be emitted as a navigable or
loadable target. A processor MUST apply this check **when building the model**,
not at the rendering sink, so that every consumer of the model inherits it. The
check MUST ignore leading and embedded characters in the range U+0000–U+0020
when determining the scheme, because user agents strip them before acting on a
URL — `java&#9;script:` is `javascript:`.

One exception is admitted, for media alone. A media embed `![…](…)` (§5.1) MAY
name a `data:` URL whose media type is an image — `data:image/png;base64,…` — so
that a generated document can carry a small picture without a second file. The
check admits `data:` only there and only for `image/…`: in a link, and for any
other `data:` type, it is refused like any other scheme. The conformance suite's
`safety.json` pins both halves.

A renderer emitting a markup format MUST escape document-controlled text for
the position it occupies — element text, attribute value, or URL — and MUST
reduce `.class` tokens (§4) to the target format's identifier character set
rather than escaping them alone.

### 9.6 How much of this the conformance suite certifies

Because §9.5 requires the scheme check to be applied **when building the model**,
its effect is visible in the model and therefore machine-checkable: the
conformance suite's `safety.json` cases pin both which destinations disappear and
which must survive, and §8's acceptance test runs them against a second
implementation.

The suite also pins each bound of §9.2's table that the model shows, and takes
its value from that table: `data-depth` on both sides of its edge, `chain-depth`
on both sides of a `view` chain's edge, and `table-cells` one column past it.
Where a transclusion chain stops is the renderer's, and `nesting-floor` is a
recommendation; neither is pinned. The rest of this section is **equally
normative and not covered there**. §9.2's nesting bounds and its bound on cells
read from elsewhere, and §9.3's work budget, are implementation-defined, so no case can pin them; §9.3's bound on transclusion
expansion acts at render time, and §9.4's confinement is a property of the host
environment. An implementation
claiming conformance MUST still satisfy them, and SHOULD carry its own tests for
each — a suite pass is evidence about parsing, not a security certificate. The
conformance suite's own README lists the failures these requirements have
actually prevented.

---

## Appendix A: Diagnostic catalogue

Every diagnostic a conforming parser emits carries a **code** in addition to a
human-readable message. The message is prose: it MAY be reworded, translated, or
given more context between releases. The **code and the severity are the
contract** — they are what a conformance test, an editor integration, or a CI
gate matches on, and a processor MUST report the code and severity this appendix
assigns.

A processor MUST NOT invent a code outside this catalogue for a condition the
catalogue covers. A processor MAY emit additional diagnostics for conditions
this specification does not define; such a code SHOULD contain a hyphenated
vendor prefix (`acme-…`) so that a future version of this catalogue cannot
collide with it.

The line number a diagnostic carries is 1-based and refers to the normalized
character stream (§0.5) — which, per §0.5, is also the line number in the
original file.

### A.1 Block structure (§3)

| Code | Severity | Condition |
|------|----------|-----------|
| `unterminated-block` | error | A typed block's fence is never closed by an equal-length `=` run, nor by its labeled fence `=== #id`. The body is kept, running to the end of the enclosing content. |
| `unknown-block-type` | warning | The block `type` is not in the registry. Its body is preserved verbatim as `raw` (§8.2(6)). |
| `unknown-attribute` | warning | A known block type declares an attribute key outside its defined attributes. |
| `block-nesting-too-deep` | error | Typed-block nesting exceeded the processor's bound (§9.2). The body at that depth is kept as `raw` rather than scanned further. |
| `list-nesting-too-deep` | error | List nesting exceeded the processor's bound (§9.2). |
| `inline-nesting-too-deep` | error | Inline nesting exceeded the processor's bound (§9.2). The over-deep run degrades to text with emphasis only. |
| `stray-labeled-fence` | warning | A line shaped exactly like a labeled close (`=== #id`) fell through to paragraph text, closing nothing. When the id names a block a bare fence already closed, everything after that close silently fell out of the block (§3) — the message names the closing line. |
| `fence-like-line` | warning | A line that begins with a `=` run (≥ 3) and a type name fell through to paragraph text because it does not match the open-fence production (§3.1) — most often attributes written without braces, as in `=== embed src=#a`, or a stray brace, as in `=== aaa}`. It is reported when the type name is registered, or when the rest of the line carries attribute evidence (a brace, or a `key=` token); a wall of `=` characters therefore stays quiet. The line is prose, so any reference in it is never resolved or checked. |

### A.2 Identifiers, references and metadata (§4, §5)

| Code | Severity | Condition |
|------|----------|-----------|
| `duplicate-name` | error | A NAME is written more than once in one attribute object (§4). A class, a `key=val` and a bare flag all write the same NAME, so `{.link link=http://x link}` writes `link` three times. It is an error rather than a warning because §4 promises attribute order is insignificant and a repeat makes that false — silently: the parse succeeds, and which value survives depends on which part was written last. `#id` does not take part. |
| `name-not-a-name` | warning | An `id`, class or attribute key in an attribute object is not a NAME (§4). A warning, not an error, because such a document still parses — and parses as something else: the attribute object is whitespace-separated, so `{#a & b}` yields the id `a` plus boolean flags named `&` and `b`, and the id the author meant to address does not exist. |
| `heading-attrs-trailing-text` | warning | A heading's attribute object is followed by further text on the line, as in `## Title {#sec}aaa`. §4 requires the object to be trailing, so it is not parsed as attributes at all: an explicit `{#id}` is silently lost, the heading keeps its derived id, and its section — which runs to the next heading of the same level — can no longer be addressed by the id the author wrote. An object quoted in a code span or inline math is not reported: GEML prose documents this very syntax. |
| `heading-attrs-unclosed` | warning | A heading's attribute object is never closed by `}` (`## Title {#sec`), so §4 does not parse it as attributes at all: an explicit `{#id}` is silently lost and the heading keeps its derived id. |
| `reserved-id` | error | A block declares `{#meta}` in a document that carries more than one `meta` block. `#meta` names the MERGED meta namespace (§4), and with several blocks the declared id would mean one of them while `#meta` means all of them merged — one address, two readings. With a single `meta` block the two agree and the id is legal. |
| `duplicate-id` | error | Two blocks in one document declare the same `id`. Ids MUST be unique per document (§4), and sameness is NFD-insensitive (§4) — two ids that differ only in Unicode normalization form are one id and collide. |
| `unresolved-reference` | error | An internal reference `[…](#id)` or `[[#id]]`, or a chart `data=#id`, names an id no block declares. |
| `unresolved-footnote` | error | A footnote reference `[^id]` names an id no block declares. |
| `unresolved-cross-document-reference` | error | A reference `other.geml#id` resolved to a document that declares no such id. |
| `unresolvable-document` | error | The document named by a cross-document reference could not be read, or lies outside the confinement root (§9.4). |
| `unchecked-cross-document-reference` | warning | A cross-document reference was found, but the processor was given no document resolver, so its target could not be verified. |
| `embed-missing-src` | error | An `embed` block carries no `src=`, so it names no content. |
| `ignored-embed-body` | warning | An `embed` block has a body. The content it stands for lives in `src=`; the body is ignored. |
| `transclusion-cycle` | error | A chain of transclusions returns to a document already being expanded, or a transclusion lies inside the very content it selects (§9.3). The chain is reported and expansion stops; it is never followed. |
| `embed-target-not-geml` | error | An `embed` block names a target that is not a `.geml` document. Its bytes are never parsed as GEML. |
| `media-target-is-document` | error | A media embed `![](…)` points at a GEML document. Block content cannot be expanded in inline position; the `embed` block is the form for it. |
| `inline-transclusion-not-inline` | error | An inline projection `![[…]]` names a target that is not inline content — not a single-paragraph `text` block, nor a coordinate naming one value or a whole row (§5.2). Block content cannot be expanded inside a sentence; the `embed` block is the form for it. |
| `embed-target-not-projectable` | error | An `embed`'s `src=` is a coordinate naming neither one value nor a whole row of a `table` or `view` — a whole column, or a value-tree node holding more nodes (§5.2). |
| `unsafe-embed-scheme` | error | An `embed` block names a URL scheme outside the allowlist of §9.5. The attribute is blanked in the model as well as reported, so no consumer can emit it. |
| `unresolvable-table-source` | error | A `table`'s or `view`'s `src=`, or a `geml-chart`'s `data=`, names a data file that cannot be resolved, or a URL scheme other than `http(s)` (§6, §7.1). |
| `unknown-metadata-reference` | error | A `{{key}}` interpolation names a key no `=== meta` block defines (§4). |
| `unrecognized-vocabulary` | warning | A name in `=== meta`'s `profile` list (§8.6) is one this processor does not recognize. It admits nothing, every type it would have admitted keeps the `raw` body of an unknown type, and the reader's view of the document is to that extent incomplete. The document is valid: this reports what the processor lacks, never a fault in the document. |
| `unknown-meta-key` | warning | A `=== meta` key lies inside a declared vocabulary's namespace — it begins with that vocabulary's prefix (`media-` for `geml-media/v1`) — and the vocabulary does not define it (§8.6). Only the namespace is checked: `=== meta` also carries the DOCUMENT's own metadata, which is the author's and open, so a key with no vocabulary prefix is never reported. |
| `duplicate-meta-key` | warning | A key is defined in a later `=== meta` block when an earlier block already defines it. The first definition is kept (§4). |

### A.3 Tables (§6)

| Code | Severity | Condition |
|------|----------|-----------|
| `table-src-and-body` | error | A table carries both `src=` and an inline body. Exactly one is permitted (§6). |
| `unknown-table-format` | warning | The `format=` value is not a recognized data format; the body is parsed as a visual pipe grid instead. |
| `bad-table-delimiter` | error | A `delim=` value is not exactly one character (§6). The format's natural delimiter is used instead, so the table still reads. |
| `bad-embed-part` | warning | An `embed` carries a `part=` that is not `whole`, `head`, `body` or `intro` (§3). The whole target stands: a projection that quietly selects nothing is the failure §8.2 exists to prevent. Not `unknown-attribute` — the key is defined, the value is not one it takes. |
| `ignored-table-delimiter` | warning | A table carries `delim=` but no data `format=`, so no delimited body exists for it to apply to; the body is parsed as a visual pipe grid. |
| `table-too-large` | error | A `table` or `view` would hold more than `table-cells` cells (§9.2) — its columns times its body rows, padded cells included (§6) — or would take its document past the processor's bound on cells read from elsewhere (§9.2). It keeps no rows. |
| `ragged-table-row` | warning | A body row carries more or fewer cells than the table has columns — as many as the header row has cells, or a header-less table's widest row (§6). The row is cut, or padded with empty cells, to that width; the warning names the row. |
| `bad-compute-formula` | error | A `compute` entry is not of the form `Name = expr`. |
| `compute-error` | error | A `compute` expression failed to evaluate — most often because it names a column that does not exist, or one computed later (§9.3). |
| `compute-non-numeric-cell` | warning | A `compute` formula read a cell that is empty or not a number; it counted as `0` (§6). The result is still produced — the warning names the cell it rests on. |
| `compute-not-a-number` | warning | A `compute` or `summary` expression produced a value a cell cannot hold — ±∞ from a division by zero, or NaN from `0 / 0` (§6). The cell holds no value and displays `-`. |
| `bad-summary-entry` | error | A `summary` entry is not of the form `Cell = value`. |
| `summary-unknown-column` | error | A `summary` entry's left-hand side names no column of the table. |
| `summary-error` | error | A `summary` expression failed to evaluate — including a column reference not reduced by an aggregate, which has no value in the summary row (§6). |

**Views (`=== view`).** A view derives a relation from another one; a `table`
holds facts and derives nothing.

| Code | Severity | Condition |
|---|---|---|
| `view-missing-src` | error | A `view` carries no `src=`. A view is declared by its source and its attributes alone, so there is nothing for it to derive from. |
| `view-src-and-body` | error | A `view` carries a body. Its content is its source's, and a body alongside `src=` is the same error a table's is (§6). |
| `table-source-is-block` | error | A `table`'s `src=` names a block rather than a data file. A block target is another block's output, and a table holding facts someone else derived is what `view` is for. |
| `view-source-not-a-relation` | error | A view's `src=` names a block that is not a `table`, a `view`, or a `data` block whose value is a record array (§6.1), so it publishes no relation to derive from. |
| `view-source-cycle` | error | A view's chain of `src=` references meets a cycle: it returns to a view already on it. Each such view is reported — the cycle's own and each whose chain runs into it — because none of them can be resolved (§9.3), and each is empty (§6.1). |
| `view-source-too-deep` | error | A chain of views is more than `chain-depth` long (§9.2) — the bound a nested `embed` has (§9.3). Each view past the bound is reported and is empty (§6.1). |
| `view-where-error` | error | A `where=` expression is not a comparison the grammar defines — an unclosed quote, a missing right-hand value, a column where an operator belongs, or a name no column carries. |
| `view-numeric-column-required` | error | A `where=` compares a column against a number and no row of that column holds one. The filter could only ever match nothing, which is a typo rather than a state. |
| `view-unknown-column` | error | A `by=`, `order=`, `select=` or `aggregate=` names a column the relation does not carry. The `select=` or `order=` entry contributes nothing and the `aggregate=` column is empty; a `by=` is not applied, nor is its `aggregate=` (§6.1). |
| `view-order-error` | error | An `order=` key names no column: what is left of it once its direction is read is empty, as in `order="''"`. |
| `view-limit-error` | error | A `limit=` is not a non-negative integer. |
| `view-select-expression` | error | A `select=` entry that is not quoted contains `=`. It names columns and nothing more; deriving a column is `compute=`'s job. The entry contributes nothing (§6.1). |
| `summary-projected-away` | error | A `summary=` targets a column `select=` dropped. Projection runs before the report row, so there is no cell left to render it in. |
| `circular-view-filter` | error | A `where=` names a column an aggregate formula derives. That value depends on which rows the filter keeps, so the filter would decide its own input. The diagnostic names the formula, not the reference. |
| `shadowed-source-column` | warning | A `compute=` defines a column its source already publishes. Legal — the left of the `=` names this block's output and the right reads the source's — but the column then renders a different number than the source publishes under that name, and the source's is unreachable in this block. |
| `grouping-compute-aggregate` | error | A `compute=` on a view that carries `by=` uses an aggregate. On a grouping view `compute=` is per input row; the group's columns are `aggregate=`'s. |
| `bad-aggregate-entry` | error | An `aggregate=` entry is not of the form `Name = fn(Column)`, or its expression cannot be read under the §6 grammar. Reported once for the entry; a named entry still adds its column, empty (§6.1). |
| `aggregate-error` | error | An `aggregate=` expression failed to evaluate — including a column it reads without an aggregate, which a group has no single value for. A mistake in the formula is reported once for the entry, not once per group. |
| `aggregate-without-by` | error | A view carries `aggregate=` and no `by=`. Aggregate columns describe groups; one aggregate row over every row is `summary=`. |


### A.4 Diagrams and charts (§7)

| Code | Severity | Condition |
|------|----------|-----------|
| `unknown-diagram-format` | warning | No renderer is registered for the diagram's `format`. The body is preserved verbatim (§8.2(6)). |
| `ignored-diagram-body` | warning | A diagram whose configuration lives entirely in attributes (`geml-chart`, `geml-code-graph`) was given a non-empty body, which is ignored. |
| `code-graph-missing-src` | warning | A `geml-code-graph` diagram declares no `src=`, so there is nothing to render. |
| `code-graph-unresolvable-document` | warning | A `geml-code-graph` diagram's `src=` could not be resolved. |
| `chart-missing-data` | error | A `geml-chart` declares no `data=#id`. |
| `chart-data-not-a-table` | error | A `geml-chart`'s `data=#id` resolves to a block that is neither a `table` nor a `data` block (§7.1). |
| `chart-data-not-records` | error | A `geml-chart`'s `data=#id` resolves to a `data` block whose value is not a record array, or a referenced column is missing or non-scalar in some record (§7.1). The message names the first offending record. |
| `chart-missing-type` | error | A `geml-chart` declares no `type`. |
| `chart-unknown-type` | error | A `geml-chart`'s `type` is outside the closed set `bar \| line \| area \| pie \| scatter` (§7.1). |
| `chart-unknown-rows-scope` | error | A `geml-chart`'s `rows` is outside `data \| all \| summary`. |
| `chart-missing-channel` | error | A required encoding channel (`x` or `y`) is absent. |
| `chart-empty-channel` | error | The `y` channel is present but lists no columns. |
| `chart-unknown-column` | error | An encoding channel names a column the referenced table does not have. |
| `chart-unused-channel` | warning | A channel is present that this chart `type` does not draw; it is ignored (§7.1). |
| `chart-missing-summary-row` | error | `rows=summary` was requested, but the table defines no summary row. |
| `chart-summary-row-unavailable` | warning | `rows=all` was requested, but the table defines no summary row; the data rows are charted alone. |
| `chart-non-numeric-value` | error | A cell in a value column holds a non-empty, non-numeric value. (An *empty* numeric cell is not an error: that row contributes no data point.) |


### A.5 Data blocks (§3.2)

| Code | Severity | Condition |
|------|----------|-----------|
| `data-parse` | error | The body does not parse under the declared `format=` — not one JSON value (`json`), a non-blank line that is not one JSON value (`jsonl`), a header that names two columns alike or a row whose cell count is not the header's (`csv`, `tsv`), or a file an engine supplied for the run rejects — or what it parses to breaks the value tree's limits (§3.2): a key twice in one map, a lone surrogate, a number past binary64's range, a sequence or map inside `data-depth` others (§9.2). The diagnostic names the offending line. |
| `inexact-number` | warning | A number in a `data` body or a `meta` value does not read back as written: its nearest binary64 value, written the shortest way, is another number — an integer past 2^53, more significant digits than binary64 holds, a magnitude below its smallest (§3.2). The value is that binary64; one that must keep every digit belongs in a string. |
| `unknown-data-format` | warning | The `format=` value is not in the data format registry. The body is kept raw and not verified. |
| `data-format-no-engine` | warning | The block's format has no engine in this run: `format=` names a RESERVED format (`yaml`, `toml`, `edn`) the processor ships no engine for, or `src=` names a file whose extension no engine claims (§3.2). The body or file is kept raw and not verified — never guessed at — and a coordinate into the block defers rather than resolving. |
| `bad-data-schema` | error | `schema=` is not a block reference (`#id`) or a GEML document reference (`doc.geml[#id]`). |
| `data-src-and-body` | error | A `data` block carries both `src=` and an inline body; exactly one is permitted (§3.2). The body wins. |
| `bad-data-source` | error | A remote json/jsonl chart source was named without a `data` block to defer on (§7.1). |
| `unresolvable-data-source` | error | A data source could not be resolved, or names a disallowed URL scheme. |
| `unresolvable-code-source` | warning | A `code` block route could not be resolved, so it was not checked. A warning, not an error: the block still names a region of code, so a graph read away from its sources stays valid (§3.3). |
| `bad-code-source` | error | A `code` block route names a disallowed URL scheme (§3.3). |
| `bad-source-range` | error | A source route's fragment is not `#L<start>[-<end>]`, names an empty range, or names lines the file no longer has — a drifted reference (§3.3). |
| `code-src-and-body` | error | A `code` block carries both `src=` and an inline body; exactly one is permitted. The body is kept and the route is not fetched (§3.3). |

### A.6 Editing refusals (§8.2(10))

An editing operation that writes nothing says why with one of these codes, at
severity **error**. `broken-result` carries the result's own diagnostics with
it; the rest describe the request.

| Code | Condition |
|------|-----------|
| `no-such-unit` | The address names nothing: no unit carries the id or content address, has the type, contains the line range, or lies inside the narrowing address; `replace`'s old text does not occur; a `#meta` write finds no `meta` block. |
| `ambiguous-address` | The address names several units where the operation takes one: a heading text several headings share, a filter with several matches given to `set` or `replace`, or `#meta` given to an operation on one block in a document with several `meta` blocks. |
| `bad-address` | The address is empty or ill-formed for the operation: no address at all, an attribute filter with no key, a type prefix that is not the unit's type, a coordinate where a block address is taken, a part the unit has not (`intro` of a block, a part of a coordinate, `head` for a `revert` whose unit is not on both sides), a `#meta` write naming anything but one quoted key, a coordinate edit the unit's shape does not admit (an insertion beside a map's member, an index past the one that appends), or a coordinate given to `delete` with other addresses. |
| `bad-content` | The content is not what the operation takes: empty; prose where a whole unit is set; more than one block, or one that does not stay one block in place; content that drops or changes the target's id, or a `replace` that would rename one; JSON that is not a document model. |
| `would-drop-unit` | The content added, or the unit removed, would make another unit disappear. |
| `broken-result` | The rewritten document would carry an error-level diagnostic; those diagnostics are reported with the refusal. |
| `rename-refused` | The two ids are equal; the new id is already declared; or ids that extend the old id would change too. |
| `revert-refused` | No earlier revision changes the unit; the unit exists in neither the document nor the revision; it appears under another id on the other side (a rename undoes that); or the `.gemlhistory` sidecar is missing, tampered or malformed. |

---

## Appendix B: Syntax inventory (non-normative)

This appendix is a complete index of the language's syntactic constructs,
organized by the **position** each construct may occupy. It defines nothing:
every row cites the section that does. A change that adds, removes, or moves a
construct updates this inventory in the same change — an entry missing here is
a documentation bug, never a hidden feature.

GEML has three syntactic positions:

- **Block position** — the document level: a document is a sequence of blocks
  (§2).
- **Inline position** — inside the flow content of unfenced blocks and
  flow-mode block bodies (§2, §5).
- **Attribute position** — inside a block's attribute object `{…}` (§4), where
  certain keys carry references to other blocks, documents, or external data.

### B.1 Block position

| Construct | Shape | Body | Defined in |
|-----------|-------|------|------------|
| Paragraph | unfenced | inline | §2, §3.1 |
| Heading `#`…`######` | unfenced | inline | §1(6), §3.1, §4 |
| List — `-`/`*`, `1.`; task marker `[ ]`/`[x]` | unfenced | inline items | §2.2 |
| `=== code` | typed | raw | §3 |
| `=== math` | typed | raw | §3 |
| `=== table` | typed | raw: pipe grid or `format=` data | §6 |
| `=== view` | typed | no body; `src=` names the relation it derives from | §6.1 |
| `=== data` | typed | raw: `format=` value tree (`json` default, `jsonl`, `csv`, `tsv`; `yaml`/`toml`/`edn` reserved) | §3.2 |
| `=== diagram` | typed | raw: external DSL | §7 |
| `=== embed` | typed | raw (body unused); `src=` names the content | §3, §6 |
| `=== note` | typed | flow | §3 |
| `=== text` | typed | flow | §3 |
| `=== meta` | typed | key–value | §3, §4 |
| `%%` comment line | line | raw, never rendered | §4 |
| `` ``` `` run, matched pair | line pair | shield: everything between stays flow text | §3.1 |

*Shape* is one of: **unfenced** (§2), **typed** (fenced, §3), and **line** — a
single-line construct recognized during block parsing.

### B.2 Inline position

| Construct | Family | Defined in |
|-----------|--------|------------|
| `*emphasis*` · `**strong**` · `~~strike~~` | decoration | §5.1, §5.3 |
| `` `code` `` | verbatim atom | §5.1 |
| `$math$` | verbatim atom | §5.1 |
| `[text](url)` · `[text](#id)` · `[text](doc.geml#id)` | navigation | §5.2 |
| `[[#id]]` · `[[doc.geml#id]]` | navigation, automatic link text | §5.2 |
| `[^id]` | footnote reference | §5.2 |
| `![alt](src)` | projection: media | §5.1 |
| `{{key}}` | projection: metadata scalar | §4 |
| `\` at line end · `\` + punctuation | hard break · escape | §5.1 |

### B.3 Attribute position

Eight attribute keys carry references; all of them are validated (Appendix A):

| Key | Host block | Target | Defined in |
|-----|------------|--------|------------|
| `src=` | `table` | where the data comes from: a data file (`csv`/`tsv`, document-relative path or `http(s)` URL). A block target is an error naming `view`. | §6 |
| `src=` | `view` | the relation it derives from, in three forms: a data file (`csv`/`tsv`), `#id` naming a `table`, a `view` or a record-array `data` block (§3.2) in this document, or `doc.geml#id` naming one in another. | §6.1 |
| `data=` | `diagram` (`geml-chart`) | where the data comes from, in the same three forms a table's `src=` takes: a data file (`csv`/`tsv` standing for the anonymous table it describes; a local `.json`/`.jsonl` for the anonymous record source), `#id` in this document, or `doc.geml#id` in another — naming a `table`, or a record-array `data` block (§3.2). | §6, §7.1 |
| `schema=` | `data` | a block (`#id`) or a GEML document (`doc.geml[#id]`) holding a schema; reference-checked only | §3.2 |
| `src=` | `data` | the block's external content: a file whose extension names its format — `.json`/`.jsonl`/`.yaml`/`.yml`/`.csv`/`.tsv`, or one an engine supplied for the run claims — taking the same route syntax as a code source (a line range MAY narrow it, which is how a window of a jsonl log is addressed); document-relative or `http(s)` (render-time) | §3.2 |
| `src=` | `code` | the code the block shows: a source file, optionally narrowed to a line range — `<path>[#L<start>[-<end>]]`, 1-based and inclusive. Document-relative, or relative to the resolution root (`--root`); an `http(s)` route is fetched at render time. A range the file no longer has is an error. | §3.3 |
| `src=` | `embed` | the content the block stands for: a document, optionally with a fragment | §3 |
| `src=` | `diagram` (`geml-code-graph`) | a GEML document | §7 |

The remaining attribute machinery — `#id`, `.class`, typed `key=val` values,
and the `hidden` flag — is defined in §4.

### B.4 Concept × position matrix

Most concepts are single-position by nature; three exist in both inline and
block form, and two more are definition↔use pairs across the two positions.

| Concept | Inline position | Block position |
|---------|-----------------|----------------|
| Prose | text run | paragraph |
| Code | `` `code` `` | `=== code` |
| Math | `$…$` | `=== math` |
| Projection — render a target in place | `![alt](src)` (media), `![[#id]]` (content) | `=== embed {src=…}` |
| Navigation — a link the reader follows | `[t](…)`, `[[#id]]`, `[^id]` | — |
| Spatial content | — | heading, list, `table`, `data`, `diagram`, `note`, `text` |
| Hidden content, comments | — | `hidden` flag, `%%` line |
| Metadata | `{{key}}` (use) | `=== meta` (definition) |
| Footnote | `[^id]` (use) | A block with target `#id` |

*Note (non-normative).* Read by rows, the matrix separates two reference
families. **Navigation** renders a link the reader follows (`[t](…)`,
`[[#id]]`); **projection** renders the referenced target itself in place. GEML
projects at three granularities today: a scalar (`{{key}}`, from `=== meta`), a
media object (`![alt](src)`), and a table's data model (a chart's `data=#id`).
A footnote reference is a hybrid: a navigational marker whose target is also
projected at the document's foot.

`!` is the projection prefix throughout: `![](src)` projects media, `![[#id]]`
projects content. The line between the two content projections is *value* versus
*content*. `{{key}}` substitutes a metadata **scalar** — no markup, no context
rules. `![[#id]]` projects the target's **inlines**, formatting intact and under
the full context rules of §3 — the document the reference names is parsed as a
document in its own right, the target then selected from it. With `=== embed`
for a block or a section, the three granularities are a scalar, a phrase, and
a block.
