// GEML reference parser — Milestone 2: inline content (§5).
//
// Parses the inline grammar of unfenced blocks (paragraphs, headings, list
// items): escapes, code spans, inline math, images, links, auto-references,
// footnote references, then emphasis/strong/strike — in the §5.3 priority order.
// Every internal/cross-document reference is reported to a `RefSink` so the
// document layer can resolve and validate it at build time (§8).

import { type Diagnostic } from "./diagnostics.js";
import { type Value, parseAttrs } from "./attrs.js";
import { INLINE_NESTING } from "./bounds.js";

export type Inline =
  | { type: "text"; value: string }
  | { type: "emph"; children: Inline[] }
  | { type: "strong"; children: Inline[] }
  | { type: "strike"; children: Inline[] }
  | { type: "code"; value: string }
  | { type: "math"; value: string }
  | { type: "break" }
  | { type: "image"; alt: string; src: string; as?: string; attrs: Record<string, Value> }
  | {
      type: "link";
      children: Inline[];
      href?: string;        // external target (scheme://… or mailto:)
      doc?: string;         // cross-document target (other.geml)
      anchor?: string;      // block id within doc (or this file when doc absent)
      attrs: Record<string, Value>;
    }
  // `value` and `base` are set only when the anchor is a GEP 0011 coordinate:
  // the projected text (which is what the reference SAYS) and the id that
  // holds it (which is where a link can go). A cell has no anchor of its own.
  | { type: "autoref"; anchor: string; doc?: string; value?: string; base?: string }
  // Inline projection: `![[doc.geml#id]]` renders the target block's body here.
  // `!` is the projection prefix — `![](src)` projects media, this projects
  // content — so the token means the same thing in every position.
  | { type: "project"; anchor: string; doc?: string; value?: string; base?: string }
  | { type: "footnote"; ref: string };

// A reference discovered during inline parsing, to be resolved by §8.
export interface Ref {
  // "internal": #anchor in this file; "cross": other.geml(#anchor)?;
  // "footnote": [^id]; "autoref": [[#id]] (internal) — all build-time checked.
  // "wikilink": under Markdown reading, Obsidian's `[[name#frag]]` — `doc` is
  // the note NAME (absent for `[[#frag]]`), resolved as a vault resolves it.
  kind: "internal" | "cross" | "footnote" | "autoref" | "wikilink";
  doc?: string;
  anchor?: string;
  line: number;
  // The inline node this reference came from, when there is one. A GEP 0011
  // coordinate is resolved by the same pass that checks it, and the answer has
  // to land somewhere a renderer can read: on the node.
  node?: Extract<Inline, { type: "autoref" | "project" }>;
  // An `=== embed`'s `src=`: a projection target, so a coordinate there must
  // name what §5.2 lets a block stand for (a value or a row).
  embed?: true;
}

// §4: one `{{key}}` the single pass over flow text replaced — what was written
// and the value that stands there now.
export interface Substitution { src: string; value: string }

// Where a substitution stands in the text the scanner reads: U+0000, its
// index among the sink's substitutions, U+0000. The value itself is not in
// that text, which is how it stays what §4 says it is — never rescanned: no
// character of it opens an atom, closes a bracket or flanks a delimiter. §0.4
// leaves no U+0000 in a document, so none stands there by accident.
export const MARK = "\u0000";
const MARKS = /\u0000(\d+)\u0000/g;
export const markOf = (index: number): string => MARK + index + MARK;
/** `s` with each mark replaced by its value: the text as a reader sees it. */
export function expandMarks(s: string, subs: readonly Substitution[] | undefined): string {
  return subs === undefined || !s.includes(MARK) ? s : s.replace(MARKS, (m, n: string) => subs[Number(n)]?.value ?? m);
}
/** `s` with each mark replaced by what was written: an attribute value is never interpolated (§4). */
function restoreMarks(s: string, subs: readonly Substitution[] | undefined): string {
  return subs === undefined || !s.includes(MARK) ? s : s.replace(MARKS, (m, n: string) => subs[Number(n)]?.src ?? m);
}

export interface RefSink {
  refs: Ref[];
  // The `{{key}}` substitutions of the text handed to parseInline, by index (see MARK).
  interp?: Substitution[];
  // ParseOptions.markdown: the text is Markdown, so `[[name]]` is a wikilink, a
  // footnote needs a `[^label]:` definition to be one, and so on (geml.ts keeps
  // the register).
  markdown?: boolean;
  // Transclusion targets, kept apart from `refs` because they need a second,
  // recursive pass: a transclusion can pull in another document's
  // transclusions, so cycle detection has to walk the graph. Optional so a
  // caller that only wants ids (gatherIds) need not supply it.
  embeds?: { doc: string; anchor?: string; part?: string; line: number }[];
  // A media embed (`![](…)`) whose target is a GEML document. Reported by the
  // caller, not here: this module carries no diagnostic policy. Such a target
  // projected nothing, validated nothing and warned about nothing — the one shape
  // where reference rot stayed silent once `=== embed` existed.
  mediaDocTargets?: { src: string; line: number }[];
  // Inline projections, for the pass that checks each target is inline content.
  projections?: { doc?: string; anchor: string; line: number }[];
}

// parseInline and scanAtoms recurse into each other; INLINE_NESTING caps it (R2-7 DoS).

/** Length of the backtick run starting at `i`. */
export function backtickRun(s: string, i: number): number {
  let n = 0;
  while (s.charCodeAt(i + n) === 96) n++;
  return n;
}

/**
 * §5.3(1): where the code span opened by the run of `n` backticks at `i`
 * closes — the index of the next run of EXACTLY `n` backticks (CommonMark's
 * rule), or -1 when there is none, in which case the opening run is literal
 * text. A run of any other length is content, which is how `` ``a`b`` ``
 * carries a backtick and why `` `a``b` `` is one span, not two. Shared with the
 * heading-id derivation (§4 step 3) and the Markdown importer, so a code span
 * is one thing everywhere.
 */
export function findCodeSpanClose(s: string, i: number, n: number): number {
  let j = i + n;
  while (j < s.length) {
    const k = s.indexOf("`", j);
    if (k < 0) return -1;
    const m = backtickRun(s, k);
    if (m === n) return k;
    j = k + m;
  }
  return -1;
}

// §4: the source pattern of a `{{key}}` metadata reference. Owned here as the
// single definition of what a reference looks like — the parser substitutes it
// (geml.ts), the serializer escapes it on emit (serialize.ts), and the md
// converter escapes it on conversion (from-md.ts). Build flagged variants with
// `new RegExp(META_REF_SRC, flags)`.
// The key is a NAME (§4): any Unicode letter, combining mark or number, `-`,
// `_`, with no leading-letter rule — so every variant needs the `u` flag.
export const META_REF_SRC = "\\{\\{\\s*([\\p{L}\\p{M}\\p{N}_-]+)\\s*\\}\\}";

// §5: URL schemes that may be emitted as an href/src. A destination that names
// any other scheme (javascript:, vbscript:, data:text/html, file:, …) is a
// script-injection / local-read vector at the HTML sink, so it is neutralized
// here at the parse layer — every consumer of the model inherits the guard.
const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel"]);

// The leading `scheme:` (RFC-3986 grammar), lowercased — or null when the
// destination has none (a relative path, `#anchor`, or cross-document ref).
export function schemeOf(url: string): string | null {
  // Browsers strip leading/embedded C0 controls and spaces before acting on a
  // URL, so `java\tscript:` and `\x01javascript:` execute as javascript:. Strip
  // every [\x00-\x20] before detecting the scheme so the allowlist can't be
  // evaded that way (R2-2).
  //
  // Read no further than a scheme can run: the first character that is not
  // part of one settles it. Stripping the whole string first cost its length
  // on every call, and a `[[` that fails to be a reference calls this with
  // everything up to its `]]` — 27,000 nested `[[a:` (158 KB) took 1.4 s, and
  // twice that took four times as long.
  let scheme = "";
  for (let k = 0; k < url.length; k++) {
    const c = url.charCodeAt(k);
    if (c <= 0x20) continue;
    if (c === 58) return scheme === "" ? null : scheme.toLowerCase();
    const letter = (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    if (scheme === "" ? !letter : !(letter || (c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46)) return null;
    scheme += url[k];
  }
  return null;
}

// A destination is safe to emit when it has no scheme (relative / anchor /
// cross-doc), or names an allowlisted scheme. `data:` is permitted only for
// media and only for `image/*` payloads (never `data:text/html`, which scripts).
export function isSafeUrl(url: string, allowDataImage = false): boolean {
  const scheme = schemeOf(url);
  if (scheme === null) return true;
  if (SAFE_SCHEMES.has(scheme)) return true;
  if (allowDataImage && scheme === "data") return /^\s*data:image\//i.test(url);
  return false;
}

// §5.1: when `as` is omitted, infer the media kind from the source extension.
const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv|mkv)(?:[?#].*)?$/i;
const AUDIO_EXT = /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)(?:[?#].*)?$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico|tiff?)(?:[?#].*)?$/i;
function inferAs(src: string): "image" | "audio" | "video" | undefined {
  if (VIDEO_EXT.test(src)) return "video";
  if (AUDIO_EXT.test(src)) return "audio";
  if (IMAGE_EXT.test(src)) return "image";
  return undefined;
}

// Classify a link/image destination into {href|doc, anchor}.
function classifyDest(dest: string): { href?: string; doc?: string; anchor?: string } {
  const d = dest.trim();
  if (schemeOf(d) !== null) {
    // Scheme-bearing destination: emit as an href only if the scheme is
    // allowlisted; otherwise drop it entirely so the link renders inert
    // (render() defaults a hrefless link to `#`, keeping the visible text).
    return isSafeUrl(d) ? { href: d } : {};
  }
  const hash = d.indexOf("#");
  if (hash === 0) return { anchor: d.slice(1) };
  if (hash > 0) return { doc: d.slice(0, hash), anchor: d.slice(hash + 1) };
  if (d) return { doc: d };
  return {};
}

// Markdown reading: CommonMark lets a title follow a link's destination —
// `[t](#x "Title")`, `'Title'` or `(Title)` — and lets `<…>` wrap the
// destination. Only the destination is a target (GitHub shows the title as a
// tooltip), so that is what is classified; read whole, `#x "Title"` named an
// anchor no heading has. GEML's own grammar has neither form, so a `.geml`
// reads the parenthesis as it always did.
function markdownDest(content: string): string {
  const d = content.trim();
  if (d.startsWith("<")) {
    const end = d.indexOf(">");
    if (end > 0) return d.slice(1, end);
  }
  const m = /^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^()]*\))$/.exec(d);
  return m ? m[1]! : d;
}

// Partner index of every `[`/`(` in a string, or -1 where there is none: one
// stack pass instead of a fresh depth count per construct tried.
//
// Counting depth forward from each opener was quadratic, and every position that
// FAILS to be a link pays it: `[[`, `![`, `[^` or `[a](` repeated is 160 KB of
// input that took ~40 s to parse, since each of those tries readBracket (twice,
// for the `[[…]]` form) and each try rescanned the whole tail. A denial of
// service against anything that parses an untrusted document — which is the
// parser's whole job. The partner an opener gets here is exactly the one the
// forward count produced: an opener is popped by the first close at which the
// balance since it returns to zero, which is what the count measured.
interface Pairs {
  br: Int32Array;   // partner of `[` at absolute index k, or -1
  lb: Int32Array;   // partner of a link text's or an image alt's `[`, or -1
  pa: Int32Array;   // partner of a destination's `(`, or -1
  wk: Int32Array;   // the `]` a reference's target closes at when read from index k, or -1
  nb: Int32Array;   // the first `]` at or after index k on its line, or -1
  off: number;      // absolute index of the current window's first character
  inLink?: boolean; // the window is a link's text: no link and no `[[…]]` is read in it (§5.3(3))
  lineEnd?: boolean; // the text ends where a line of prose ends: a `\` there is a hard break (§5.1)
  // The whole inline with its marks expanded, and where each index of the
  // marked text falls in it: a destination, a target, an id or an alt is cut
  // from here, so what is taken out of the text carries the values.
  ex?: { s: string; at: Int32Array };
  subs?: readonly Substitution[];
  ab?: { s: string; end: Int32Array }; // attrEnds of the string readAttrs last read
}

// §5.3(3): a link's text and an image's alt balance only the brackets phase 1's
// first item leaves outside a code span, inline math and a backslash escape —
// CommonMark's rule, those atoms binding tighter than link text. A
// destination's parentheses skip a `\` and the character after it. A
// footnote's id runs to the first `]` on its line. A reference's target (§5.2) is an
// address on one line: its brackets nest, the quoted string that opens a
// coordinate step (`["…"]`) runs to its closing quote whatever it holds, and a
// line break outside such a string ends the target unclosed.
//
// One pass builds all three maps, reading char codes. A document's inline
// strings come in several representations (one- and two-byte, sliced,
// concatenated), and reading them as one-character strings made every read a
// polymorphic load: three passes of that doubled the parse of a long document.
const isEscapable = (c: number): boolean => (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
// Every map of a text that holds no `[`: nothing in it is a link, an image, a
// reference or a footnote, so nothing is ever looked up. Most inline text is
// like this — a table of a million plain cells is a million of them — and
// building six arrays for each was most of what reading such a table cost.
const NO_PAIRS = new Int32Array(0);
function pairsOf(s: string): Pairs {
  if (!s.includes("[")) return { br: NO_PAIRS, lb: NO_PAIRS, pa: NO_PAIRS, wk: NO_PAIRS, nb: NO_PAIRS, off: 0 };
  const n = s.length;
  const br = new Int32Array(n).fill(-1);
  const lb = new Int32Array(n).fill(-1);
  const pa = new Int32Array(n).fill(-1);
  const bs: number[] = [], ls: number[] = [], ps: number[] = [];
  // Link text resumes at lbFrom past an escape, a code span or inline math; a
  // destination's parentheses resume at paFrom past a backslash's character.
  let lbFrom = 0, paFrom = 0;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c === 91) bs.push(i);
    else if (c === 93) { const j = bs.pop(); if (j !== undefined) br[j] = i; }
    if (i >= lbFrom) {
      if (c === 92 && isEscapable(s.charCodeAt(i + 1))) lbFrom = i + 2;
      else if (c === 96) {
        const k = backtickRun(s, i);
        const close = findCodeSpanClose(s, i, k);
        lbFrom = close >= 0 ? close + k : i + k;
      } else if (c === 36) {
        const close = s.indexOf("$", i + 1);
        lbFrom = close > i + 1 ? close + 1 : i + 1;
      } else if (c === 91) ls.push(i);
      else if (c === 93) { const j = ls.pop(); if (j !== undefined) lb[j] = i; }
    }
    if (i >= paFrom) {
      if (c === 92) paFrom = i + 2;
      else if (c === 40) ps.push(i);
      else if (c === 41) { const j = ps.pop(); if (j !== undefined) pa[j] = i; }
    }
  }
  // Read backwards, so each index knows its answer from the ones after it:
  // wk[k] is the `]` at which a target read from k closes, wq[k] the `"` that
  // closes a quoted string read from k.
  const wk = new Int32Array(n + 2).fill(-1);
  const wq = new Int32Array(n + 2).fill(-1);
  const nb = new Int32Array(n + 2).fill(-1);
  const past = (j: number): number => (j < 0 ? -1 : wk[j + 1]!);
  for (let k = n - 1; k >= 0; k--) {
    const c = s.charCodeAt(k);
    wq[k] = c === 92 ? wq[k + 2]! : c === 34 ? k : wq[k + 1]!;
    nb[k] = c === 93 ? k : c === 10 ? -1 : nb[k + 1]!;
    wk[k] = c === 91 ? (s.charCodeAt(k + 1) === 34 ? past(past(wq[k + 2]!)) : past(wk[k + 1]!))
      : c === 93 ? k
      : c === 10 ? -1
      : wk[k + 1]!;
  }
  return { br, lb, pa, wk, nb, off: 0 };
}

// A link label is a bracket-balanced span, so the map restricted to it IS the
// map of the substring — the maps are built ONCE for the whole inline and read
// through an offset by every nesting level, rather than rebuilt per level (which
// at the 100-deep cap would have multiplied a 1 MB line's map memory by 100).
// A partner falling outside the window means "unbalanced here", which is what
// the substring-local scan reported.
function pairEnd(m: Int32Array, p: Pairs, s: string, i: number): number {
  const j = m[p.off + i];
  if (j === undefined || j < 0) return -1;
  const end = j - p.off;
  return end < s.length ? end : -1;
}

// The text between `from` and `to` as it reads with its `{{key}}` marks
// expanded (§4): what a destination, a target, an id or an alt is.
function cut(s: string, from: number, to: number, p: Pairs): string {
  return p.ex === undefined ? s.slice(from, to) : p.ex.s.slice(p.ex.at[p.off + from]!, p.ex.at[p.off + to]!);
}
function expansionOf(s: string, subs: readonly Substitution[]): { s: string; at: Int32Array } {
  const at = new Int32Array(s.length + 1);
  const parts: string[] = [];
  let len = 0, from = 0, k = 0;
  while (k < s.length) {
    if (s.charCodeAt(k) === 0) {
      const close = s.indexOf(MARK, k + 1);
      const sub = close > k + 1 && /^\d+$/.test(s.slice(k + 1, close)) ? subs[Number(s.slice(k + 1, close))] : undefined;
      if (sub !== undefined) {
        parts.push(s.slice(from, k), sub.value);
        for (let j = k; j <= close; j++) at[j] = len;
        len += sub.value.length;
        k = from = close + 1;
        continue;
      }
    }
    at[k++] = len++;
  }
  at[s.length] = len;
  parts.push(s.slice(from));
  return { s: parts.join(""), at };
}

// Read a destination's balanced `(...)` starting at s[i]==='('. Returns content
// and index just past the closing ')', or null if unbalanced or broken by a
// line end (§5.3(3)). Where it closes is read from the text as written; what
// it holds is that text with its `{{key}}` marks expanded.
function readParen(s: string, i: number, p: Pairs): { content: string; end: number } | null {
  if (s[i] !== "(") return null;
  const j = pairEnd(p.pa, p, s, i);
  if (j < 0) return null;
  return s.slice(i + 1, j).includes("\n") ? null : { content: cut(s, i + 1, j, p), end: j + 1 };
}

// Read a link's text or an image's alt, `[...]` starting at s[i]==='[' (§5.3(3)).
function readLabel(s: string, i: number, p: Pairs): { content: string; end: number } | null {
  if (s[i] !== "[") return null;
  const j = pairEnd(p.lb, p, s, i);
  return j < 0 ? null : { content: s.slice(i + 1, j), end: j + 1 };
}

// Read a reference's target, the text after `[[` starting at s[i]. Returns it
// and the index just past the closing `]]`, or null when it is not closed.
function readTarget(s: string, i: number, p: Pairs): { content: string; end: number } | null {
  const j = pairEnd(p.wk, p, s, i);
  return j < 0 || s[j + 1] !== "]" ? null : { content: cut(s, i, j, p), end: j + 2 };
}

// Read a balanced `[...]` starting at s[i]==='['. Returns content and index
// just past the closing ']', or null if unbalanced.
function readBracket(s: string, i: number, p: Pairs): { content: string; end: number } | null {
  if (s[i] !== "[") return null;
  const j = pairEnd(p.br, p, s, i);
  return j < 0 ? null : { content: s.slice(i + 1, j), end: j + 1 };
}

// Where a scan for the `}` that closes an attribute object ends, from every
// index of `s` at once: `end[k]` is that `}` for a scan starting unquoted at k,
// or -1. Built right to left in one pass, with `inq` the same answer for a scan
// already inside quotes. Scanning afresh at every `{` made a paragraph of
// `[a](b){`, none closed, cost the square of its length.
function attrEnds(s: string): Int32Array {
  const end = new Int32Array(s.length + 2).fill(-1);
  const inq = new Int32Array(s.length + 2).fill(-1);
  for (let k = s.length - 1; k >= 0; k--) {
    const c = s[k];
    if (c === "\\" && (s[k + 1] === '"' || s[k + 1] === "\\")) inq[k] = inq[k + 2]!;
    else inq[k] = c === '"' ? end[k + 1]! : inq[k + 1]!;
    end[k] = c === "}" ? k : c === '"' ? inq[k + 1]! : end[k + 1]!;
  }
  return end;
}

// Optional `{…}` attribute object immediately following a construct. §4: it
// closes at the first `}` outside a quoted span, so `{title="a}b"}` is one
// object; with no such `}` there is none and the `{` stays text.
function readAttrs(s: string, i: number, p: Pairs): { attrs: ReturnType<typeof parseAttrs>; end: number } | null {
  if (s[i] !== "{") return null;
  if (p.ab?.s !== s) p.ab = { s, end: attrEnds(s) };
  const k = p.ab.end[i + 1]!;
  return k < 0 ? null : { attrs: parseAttrs(restoreMarks(s.slice(i, k + 1), p.subs)), end: k + 1 };
}

// A phase-A atom in the phase-B sequence, carrying the first and last
// characters of the source span it consumed. Flanking (§5.3) is defined on
// source characters, so a delimiter run that borders an atom is judged against
// the atom's edge — `*` before `[link](x)` sees `[`, after it sees `)`, and a
// hard break's consumed `\n` counts as the whitespace it is.
type AtomPart = { node: Inline; first: string; last: string };

// `lineOf(s, first)(k)`: the 1-based line holding offset `k` of `s`, when `s`
// begins on line `first`. Exported because the `{{key}}` pass over a paragraph
// has the same shape of problem and must answer it the same way.
export function lineOf(s: string, first: number): (k: number) => number {
  const nl: number[] = [];
  for (let k = s.indexOf("\n"); k >= 0; k = s.indexOf("\n", k + 1)) nl.push(k);
  if (nl.length === 0) return () => first;
  return (k) => {
    let lo = 0, hi = nl.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (nl[m]! < k) lo = m + 1; else hi = m; }
    return first + lo;
  };
}

// Phase A: pull out high-priority atoms (escapes, code, math, media, links,
// auto-refs, footnotes, hard breaks). Everything else is left as text runs for
// phase B (emphasis). Children of links are fully re-parsed.
function scanAtoms(s: string, line: number, sink: RefSink, depth: number, p: Pairs): (string | AtomPart)[] {
  const out: (string | AtomPart)[] = [];
  // The line a construct is ON. `line` is where this string starts, and a
  // paragraph or list item arrives here as ONE string with its lines joined, so
  // reporting `line` for everything in it sent a reference on a paragraph's
  // third line to its first — and an author looking there found nothing wrong.
  const at = lineOf(s, line);
  // Literal text is the source between atoms, so it is cut out once, at the
  // next atom or the end, from where the last atom ended.
  let textFrom = 0;
  const flush = (to: number) => { if (to > textFrom) out.push(s.slice(textFrom, to)); };
  // Emit `node` as the atom occupying source span [start, end).
  const atom = (node: Inline, start: number, end: number) => {
    flush(start);
    out.push({ node, first: s[start]!, last: s[end - 1]! });
    textFrom = end;
  };
  let i = 0;

  while (i < s.length) {
    // Only `\`, a backtick, `$`, `[` and `!` can start an atom; anything else is
    // text, passed over by its char code (see pairsOf on why not `s[i]`).
    const code = s.charCodeAt(i);
    if (code !== 92 && code !== 96 && code !== 36 && code !== 91 && code !== 33 && code !== 0) { i++; continue; }
    const c = s[i]!;

    // §4: a `{{key}}` the single pass replaced. Its value is text and nothing
    // else; a delimiter run beside it flanks against the braces that were written.
    if (code === 0) {
      const close = s.indexOf(MARK, i + 1);
      const sub = close > i + 1 && /^\d+$/.test(s.slice(i + 1, close)) ? p.subs?.[Number(s.slice(i + 1, close))] : undefined;
      if (sub === undefined) { i++; continue; }
      flush(i);
      out.push({ node: { type: "text", value: sub.value }, first: "{", last: "}" });
      textFrom = i = close + 1;
      continue;
    }

    // §5.3(1): backslash escape / hard break.
    if (c === "\\") {
      const next = s[i + 1];
      // A `\` that ends a line of prose is a hard break — the last line of a
      // paragraph or a list item too. The end of any other text (a heading's,
      // which folds instead; a table cell's) is no line end, and a `\` there
      // is a backslash: read as a break, a cell `C:\dir\` lost its last character.
      if (next === "\n" || (next === undefined && p.lineEnd === true)) {
        const end = i + (next === undefined ? 1 : 2);
        atom({ type: "break" }, i, end);
        i = end;
        continue;
      }
      if (next !== undefined && /[!-/:-@[-`{-~]/.test(next)) {
        // ASCII punctuation -> literal, emitted as its own text atom so phase B
        // (emphasis) cannot mistake an escaped `*`/`~` for a delimiter (§5.3(1)).
        atom({ type: "text", value: next }, i, i + 2);
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    // §5.3(1): code span — opened by a run of n backticks, closed by the next
    // run of EXACTLY n (findCodeSpanClose); content kept raw.
    if (c === "`") {
      const n = backtickRun(s, i);
      const close = findCodeSpanClose(s, i, n);
      if (close >= 0) {
        atom({ type: "code", value: s.slice(i + n, close) }, i, close + n);
        i = close + n;
        continue;
      }
      i += n;
      continue;
    }

    // §5.3(1): inline math $…$ (raw).
    if (c === "$") {
      const close = s.indexOf("$", i + 1);
      if (close > i + 1) {
        atom({ type: "math", value: s.slice(i + 1, close) }, i, close + 1);
        i = close + 1;
        continue;
      }
      i++;
      continue;
    }

    // Markdown reading: `[[name#frag|alias]]` and `![[…]]` are Obsidian's
    // wikilink and embed, not GEML's reference and projection. The alias is
    // display text; the name is a NOTE name, `.md` implied and found anywhere
    // in the vault (the host's findNote); a heading fragment may be the
    // heading's text; `#^id` is a block marker. And an embed is a link that
    // previews — `![[#Section]]` pulls a section in Obsidian, which GEML's
    // projection rules would refuse twice over (not inline content; a cycle).
    // A name ending in `.geml` is a GEML document and keeps GEML's check.
    if (sink.markdown && (c === "[" ? s[i + 1] === "[" : c === "!" && s[i + 1] === "[" && s[i + 2] === "[")) {
      // On one line, closed as a reference's target is (readTarget).
      const inner = readTarget(s, c === "!" ? i + 3 : i + 2, p);
      if (inner) {
        const bar = inner.content.indexOf("|");
        const dest = (bar < 0 ? inner.content : inner.content.slice(0, bar)).trim();
        const hash = dest.indexOf("#");
        const name = (hash < 0 ? dest : dest.slice(0, hash)).trim();
        const frag = hash < 0 ? undefined : dest.slice(hash + 1).trim();
        // A note name never carries a scheme (Obsidian refuses `:` in one), and
        // the renderer joins the name into an href as written: `[[javascript:…#x]]`
        // made a live `javascript:` link. Such a wikilink stays text, as it does
        // in a `.geml`.
        if ((name !== "" || (frag !== undefined && frag !== "")) && schemeOf(name) === null) {
          const node: Inline = frag !== undefined
            ? { type: "autoref", anchor: frag, ...(name !== "" ? { doc: name } : {}) }
            : { type: "text", value: s.slice(i, inner.end) };
          atom(node, i, inner.end);
          if (/\.geml$/i.test(name)) {
            sink.refs.push({ kind: "cross", doc: name, anchor: frag, line: at(i), ...(node.type === "autoref" ? { node } : {}) });
          } else {
            sink.refs.push({ kind: "wikilink", ...(name !== "" ? { doc: name } : {}), anchor: frag, line: at(i) });
          }
          i = inner.end;
          continue;
        }
      }
    }

    // §5.3(2): image ![alt](src){…}.
    // §5.3 precedence: inline projection `![[…]]` is tried BEFORE the image atom.
    // Otherwise `![[#x]]` reads as an image whose label happens to be `[#x]`, and
    // `![[#x]](y)` would be claimed whole — the parenthesis run has to stay
    // literal text, which is what this ordering pins.
    // (Markdown has neither form: a `[[…]]` there that is no wikilink is text.)
    if (c === "!" && s[i + 1] === "[" && s[i + 2] === "[" && !sink.markdown) {
      const inner = readTarget(s, i + 3, p); // what follows `![[`
      if (inner) {
        const { doc, anchor } = classifyDest(inner.content.trim());
        if (anchor) {
          const node: Extract<Inline, { type: "project" }> = { type: "project", anchor };
          if (doc) node.doc = doc;
          atom(node, i, inner.end);
          // Validated by the same §8 resolver as any reference; the target's TYPE
          // is checked separately, since only inline content can be projected.
          sink.refs.push({ kind: doc ? "cross" : "autoref", doc, anchor, line: at(i), node });
          (sink.projections ??= []).push(doc === undefined ? { anchor, line: at(i) } : { doc, anchor, line: at(i) });
          i = inner.end;
          continue;
        }
      }
    }

    if (c === "!" && s[i + 1] === "[") {
      const label = readLabel(s, i + 1, p);
      const paren = label ? readParen(s, label.end, p) : null;
      if (label && paren) {
        const a = readAttrs(s, paren.end, p);
        const attrObj = a ? a.attrs : { classes: [], attrs: {} };
        // Media src bypasses classifyDest, so guard the scheme here: a disallowed
        // scheme (javascript:, data:text/html, …) is neutralized to an empty src
        // so the HTML sink cannot load/execute it. Relative paths, http(s), and
        // image/* data URIs pass through.
        const rawSrc = paren.content.trim();
        const src = isSafeUrl(rawSrc, true) ? rawSrc : "";
        // A GEML target here means the author wanted a transclusion, which is a
        // block: `=== embed`. Recorded for the caller to report.
        if (/\.geml(#|$)/i.test(src)) (sink.mediaDocTargets ??= []).push({ src, line: at(i) });
        const node: Extract<Inline, { type: "image" }> = {
          type: "image", alt: cut(s, i + 2, label.end - 1, p), src, attrs: attrObj.attrs,
        };
        const as = attrObj.attrs["as"];
        if (typeof as === "string") node.as = as;
        else { const inf = inferAs(node.src); if (inf) node.as = inf; }
        atom(node, i, a ? a.end : paren.end);
        i = a ? a.end : paren.end;
        continue;
      }
    }

    // §5.3(2): auto-reference [[#id]]. In a link's text it is text: a link or a
    // reference never nests in another (§5.3(3)).
    if (c === "[" && s[i + 1] === "[" && p.inLink !== true && !sink.markdown) {
      const inner = readTarget(s, i + 2, p); // what follows `[[`
      if (inner) {
        const target = inner.content.trim();
        const { doc, anchor } = classifyDest(target);
        if (anchor) {
          const node: Extract<Inline, { type: "autoref" }> = { type: "autoref", anchor };
          if (doc) node.doc = doc;
          atom(node, i, inner.end);
          sink.refs.push({ kind: doc ? "cross" : "autoref", doc, anchor, line: at(i), node });
          i = inner.end;
          continue;
        }
      }
    }

    // §5.3(2): footnote reference [^id]. The id is what stands between `[^`
    // and the first `]` on the line, trimmed, whatever it is: one that can
    // name no block is a footnote that does not resolve, never text (§5.2).
    // With nothing there, `[^` is text.
    if (c === "[" && s[i + 1] === "^") {
      const close = pairEnd(p.nb, p, s, i + 2);
      const ref = close < 0 ? "" : cut(s, i + 2, close, p).trim();
      if (ref !== "") {
        atom({ type: "footnote", ref }, i, close + 1);
        sink.refs.push({ kind: "footnote", anchor: ref, line: at(i) });
        i = close + 1;
        continue;
      }
    }

    // §5.3(2): link [text](dest){…}. In another link's text it is text.
    if (c === "[" && p.inLink !== true) {
      const label = readLabel(s, i, p);
      const paren = label ? readParen(s, label.end, p) : null;
      if (label && paren) {
        const a = readAttrs(s, paren.end, p);
        const attrObj = a ? a.attrs : { classes: [], attrs: {} };
        const dest = classifyDest(sink.markdown ? markdownDest(paren.content) : paren.content);
        const node: Extract<Inline, { type: "link" }> = {
          type: "link",
          // The label window starts one character past this `[`, so the shared
          // maps are read at that offset instead of being rebuilt for it.
          children: parseInline(label.content, at(i + 1), sink, depth + 1, { br: p.br, lb: p.lb, pa: p.pa, wk: p.wk, nb: p.nb, off: p.off + i + 1, inLink: true, ex: p.ex, subs: p.subs }),
          attrs: attrObj.attrs,
        };
        if (dest.href) node.href = dest.href;
        if (dest.doc) node.doc = dest.doc;
        if (dest.anchor) node.anchor = dest.anchor;
        if (dest.anchor || dest.doc) {
          sink.refs.push({ kind: dest.doc ? "cross" : "internal", doc: dest.doc, anchor: dest.anchor, line: at(i) });
        }
        atom(node, i, a ? a.end : paren.end);
        i = a ? a.end : paren.end;
        continue;
      }
    }

    i++;
  }
  flush(s.length);
  return out;
}

// Phase B: emphasis / strong / strikethrough over the whole inline sequence
// (§5.3, GEP-0007).
//
// A maximal run of `*` in literal text is an emphasis delimiter (one `*` ->
// emphasis, two -> strong, longer runs pair greedily); a maximal run of two or
// more `~` is a strikethrough delimiter (a lone `~` is literal). Whether a run
// may *open* and/or *close* is fixed by flanking: it must hug a non-space
// character, and on the side facing a punctuation character it must also have
// whitespace or punctuation on the far side (the CommonMark left/right-flanking
// rule). Runs are then paired by a single left-to-right stack scan with the
// rule of three, so nested and adjacent delimiters resolve to exactly one tree
// — no leftmost-regex guesswork. Delimiters pair across phase-A atoms — a pair
// may wrap a code span, math, a link or image — but the atoms themselves are
// opaque: characters inside one are never delimiters, and at an atom boundary
// the flanking test reads the atom's edge source characters (AtomPart). A
// delimiter run never pairs across a block boundary, and any run left unpaired
// is literal text.

// Unicode punctuation, not just ASCII (§5.3). With an ASCII-only test, `“` and
// `，` count as ordinary letters, and a run hugged by CJK punctuation on the
// outside and ASCII punctuation on the inside stops flanking: `“*(foo)*”` loses
// its emphasis. CommonMark's rule is Unicode-wide, and the algorithm here is
// meant to be that rule restricted to `*` and `~~` — not a narrower one.
const PUNCT = /[\p{P}\p{S}]/u;
const isPunct = (c: string | undefined): boolean => c !== undefined && PUNCT.test(c);
const isWS = (c: string | undefined): boolean => c === undefined || /\s/.test(c);

// A delimiter run. Beyond its place in the main list, a delimiter carries a
// SECOND pair of links (`dprev`/`dnext`) threading the delimiters to each other
// and a monotone position `idx`. Both exist for processEmphasis's opener search:
// it must step delimiter-to-delimiter in O(1) rather than walking the text /
// atom / wrap nodes lying between them, and its `bottom` cut-off must be
// comparable even after the delimiter it named has been consumed. Without the
// two, the search degrades to O(n^2) over the delimiter count.
interface DNode {
  t: "delim"; ch: "*" | "~"; n: number; open: boolean; close: boolean;
  idx: number; dprev: DNode | null; dnext: DNode | null;
  prev: ENode | null; next: ENode | null;
}
type ENode =
  | { t: "text"; v: string; prev: ENode | null; next: ENode | null }
  | DNode
  | { t: "atom"; node: Inline; prev: ENode | null; next: ENode | null }
  // `h`: how many levels of inline nesting this span is, itself included.
  | { t: "wrap"; kind: "emph" | "strong" | "strike"; kids: ENode | null; h: number; prev: ENode | null; next: ENode | null };

// How many levels of nesting an inline is: 0 for one that holds no others.
// Walked with its own stack — a link's content is bounded by INLINE_NESTING,
// but nothing here should depend on that.
function inlineHeight(node: Inline): number {
  let max = 0;
  const todo: [Inline, number][] = [[node, 0]];
  while (todo.length > 0) {
    const [n, above] = todo.pop()!;
    const kids = (n as { children?: Inline[] }).children;
    if (!Array.isArray(kids)) continue;
    if (above + 1 > max) max = above + 1;
    for (const k of kids) todo.push([k, above + 1]);
  }
  return max;
}

// Left/right-flanking for a delimiter run, given the chars on either side.
function flank(before: string | undefined, after: string | undefined): { open: boolean; close: boolean } {
  const bWS = isWS(before), aWS = isWS(after), bP = isPunct(before), aP = isPunct(after);
  return { open: !aWS && (!aP || bWS || bP), close: !bWS && (!bP || aWS || aP) };
}

// Split the mixed phase-A sequence into a doubly-linked list of text,
// delimiter-run, and atom nodes. A delimiter run at the edge of a text part
// flanks against the neighboring part's edge character — an atom's recorded
// source edge, or the adjacent char of a neighboring text part — and against
// nothing (whitespace) at the ends of the sequence.
function tokenizeRuns(parts: (string | AtomPart)[]): { head: ENode | null; first: DNode | null } {
  let head: ENode | null = null, tail: ENode | null = null;
  const push = (node: ENode) => { node.prev = tail; if (tail) tail.next = node; else head = node; tail = node; };
  // …and thread every delimiter onto the delimiter-only chain as it is pushed.
  let dhead: DNode | null = null, dtail: DNode | null = null, dn = 0;
  const pushDelim = (d: DNode) => {
    d.idx = dn++;
    d.dprev = dtail;
    if (dtail) dtail.dnext = d; else dhead = d;
    dtail = d;
    push(d);
  };
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k]!;
    if (typeof part !== "string") {
      push({ t: "atom", node: part.node, prev: null, next: null });
      continue;
    }
    const s = part;
    // A text part's neighbors are always atoms (or the sequence edge):
    // scanAtoms flushes buffered text exactly when it emits an atom, so two
    // text parts are never adjacent.
    const before0 = k > 0 ? (parts[k - 1] as AtomPart).last : undefined;
    const after0 = k + 1 < parts.length ? (parts[k + 1] as AtomPart).first : undefined;
    let i = 0;
    while (i < s.length) {
      const c = s[i]!;
      if (c === "*" || c === "~") {
        let j = i; while (s[j] === c) j++;
        const n = j - i;
        if (c === "~" && n < 2) push({ t: "text", v: "~", prev: null, next: null });
        else {
          const f = flank(i > 0 ? s[i - 1] : before0, j < s.length ? s[j] : after0);
          pushDelim({ t: "delim", ch: c, n, open: f.open, close: f.close, idx: 0, dprev: null, dnext: null, prev: null, next: null });
        }
        i = j;
      } else {
        let j = i;
        while (j < s.length) { const d = s.charCodeAt(j); if (d === 42 || d === 126) break; j++; } // `*`, `~`
        push({ t: "text", v: s.slice(i, j), prev: null, next: null });
        i = j;
      }
    }
  }
  return { head, first: dhead };
}

// Rule of three: when either side can also play the other role, a combined
// length that is a multiple of three is only allowed if both lengths are.
function rule3(o: Extract<ENode, { t: "delim" }>, c: Extract<ENode, { t: "delim" }>): boolean {
  if (o.close || c.open) return (o.n + c.n) % 3 !== 0 || (o.n % 3 === 0 && c.n % 3 === 0);
  return true;
}

// Drop a delimiter from the delimiter-only chain. Called for a spent delimiter
// and for every delimiter that a new wrap swallows: the chain must hold exactly
// the delimiters still pairable AT THIS LEVEL, or an opener search would reach
// inside a finished span and splice its own list.
function unlinkDelim(d: DNode): void {
  if (d.dprev) d.dprev.dnext = d.dnext;
  if (d.dnext) d.dnext.dprev = d.dprev;
  d.dprev = null; d.dnext = null;
}

function unlink(node: ENode, head: ENode): ENode {
  if (node.prev) node.prev.next = node.next; else head = node.next!;
  if (node.next) node.next.prev = node.prev;
  if (node.t === "delim") unlinkDelim(node);
  return head;
}

// The CommonMark emphasis algorithm over the delimiter list: scan closers left
// to right, pair each with the nearest eligible opener, wrap the span, and bound
// future searches with `bottom` so the scan stays linear and deterministic.
//
// §9.2: a span that would nest deeper than INLINE_NESTING — counting the
// `level` links it already stands inside — is not made: its closer stays
// literal text and the scan goes on, with `inline-nesting-too-deep` reported
// through `tooDeep`. Without the bound, `*a ` four thousand times over and its
// closers built a tree that deep, and every walk of it by recursion — this
// file's own, the renderer's, the serializer's — overflowed the stack.
function processEmphasis(head: ENode, first: DNode | null, level: number, tooDeep: () => void): ENode {
  // The cut-off is a delimiter POSITION, not a node: the delimiter it names can
  // be consumed and unlinked later on, and a stale node reference would then
  // never be reached — the search would run to the head of the list every time,
  // which is the O(n^2) blowup this map exists to prevent. -1 means "no bound
  // yet" (the whole prefix is searchable), matching an unset entry.
  const bottom = new Map<string, number>();
  let closer = first;
  while (closer) {
    // A `~` run pairs TWO characters at a time, so one leftover character is no
    // longer a delimiter — exactly as a lone `~` was never one (tokenizeRuns).
    // Skipping it here is what keeps `n` from going negative: pairing a spent run
    // again drove `n` past 0, and since the loop only advances on `n === 0` the
    // same closer was re-paired forever, allocating a wrap each time (a hang on
    // `~~~a~~~`) or reaching finalize with n = -1 (`"~".repeat(-1)` threw a
    // RangeError on `~~~~a~~~`).
    if (!closer.close || (closer.ch === "~" && closer.n < 2)) { closer = closer.dnext; continue; }
    const ch = closer.ch;
    const key = `${ch}${closer.open ? 1 : 0}${closer.n % 3}`;
    const stop = bottom.get(key) ?? -1;

    let opener = closer.dprev;
    let found: DNode | null = null;
    while (opener && opener.idx > stop) {
      // …and the same for the opener side: a `~` run down to one character can
      // no longer open, so `use = 2` never takes more than a side has left.
      if (opener.open && opener.ch === ch && (ch !== "~" || opener.n >= 2) && rule3(opener, closer)) { found = opener; break; }
      opener = opener.dprev;
    }

    let height = 1;
    if (found) {
      for (let p = found.next; p && p !== closer; p = p.next) {
        const h = p.t === "wrap" ? p.h : p.t === "atom" ? inlineHeight(p.node) : 0;
        if (h + 1 > height) height = h + 1;
      }
      if (level + height > INLINE_NESTING) {
        // Refused, and treated as a closer with no opener: the cut-off below
        // keeps every later closer of this kind from reaching the same opener
        // — its span would hold this one, and be at least as deep — so the
        // spans measured for refusals never overlap, and the scan stays linear.
        tooDeep();
        found = null;
      }
    }

    if (found) {
      const use = ch === "~" ? 2 : (found.n >= 2 && closer.n >= 2 ? 2 : 1);
      const kind = ch === "~" ? "strike" : use === 2 ? "strong" : "emph";
      // Gather and detach the nodes strictly between opener and closer. Any
      // delimiter among them is now inside the new span — unpaired and literal —
      // so it leaves the delimiter chain with them.
      let kidsHead: ENode | null = null, kidsTail: ENode | null = null;
      for (let p = found.next; p && p !== closer; ) {
        const q = p.next;
        if (p.t === "delim") unlinkDelim(p);
        p.prev = kidsTail; p.next = null;
        if (kidsTail) kidsTail.next = p; else kidsHead = p;
        kidsTail = p; p = q;
      }
      const wrap: ENode = { t: "wrap", kind, kids: kidsHead, h: height, prev: found, next: closer };
      found.next = wrap; closer.prev = wrap;
      found.n -= use; closer.n -= use;
      if (found.n === 0) head = unlink(found, head);
      if (closer.n === 0) { const after = closer.dnext; head = unlink(closer, head); closer = after; }
      // else: keep the same closer (it still has delimiter characters left).
    } else {
      // Nothing before this closer can open for this key, so no later closer
      // with the same key need look past the delimiter just before it either.
      bottom.set(key, closer.dprev ? closer.dprev.idx : -1);
      closer = closer.dnext;
    }
  }
  return head;
}

// Linked list of (possibly nested) nodes -> Inline[]; unpaired delimiters and
// empty text vanish into literal text, with adjacent text runs merged. An
// escaped-punctuation atom is a text Inline, so it folds into its neighbors —
// the emitted sequence is canonical with no adjacent text nodes at any level.
function finalize(head: ENode | null): Inline[] {
  const out: Inline[] = [];
  const pushText = (v: string) => {
    const last = out[out.length - 1];
    if (last && last.type === "text") last.value += v;
    else if (v) out.push({ type: "text", value: v });
  };
  for (let n = head; n; n = n.next) {
    if (n.t === "text") pushText(n.v);
    else if (n.t === "delim") pushText(n.ch.repeat(n.n));
    else if (n.t === "atom") { if (n.node.type === "text") pushText(n.node.value); else out.push(n.node); }
    else out.push({ type: n.kind, children: finalize(n.kids) } as Inline);
  }
  return out;
}

function emphasize(parts: (string | AtomPart)[], level: number, tooDeep: () => void): Inline[] {
  const { head, first } = tokenizeRuns(parts);
  return head ? finalize(processEmphasis(head, first, level, tooDeep)) : [];
}

// `pairs` is internal: the bracket/paren partner maps of the WHOLE inline, with
// the offset of this call's window into them. Only the recursive link-label call
// supplies it; every external caller omits it and gets the maps built here.
//
// `lineEnd` says the text ends where a line of prose ends — a paragraph's or a
// list item's — so a `\` closing it is a hard break (§5.1).
const MARKUP = /[\\`$[*~\u0000]/;
export function parseInline(s: string, line: number, sink: RefSink, depth = 0, pairs?: Pairs, lineEnd = false): Inline[] {
  const tooDeep = (): void => {
    const diags = (sink as unknown as { diags?: Diagnostic[] }).diags;
    if (Array.isArray(diags) && !diags.some((d) => d.code === "inline-nesting-too-deep"))
      diags.push({ severity: "error", code: "inline-nesting-too-deep", message: `inline nesting too deep (max ${INLINE_NESTING})`, line });
  };
  if (depth > INLINE_NESTING) {
    // Pathological nesting (thousands of nested link labels) would overflow the
    // call stack (R2-7). Degrade the over-deep content to text — emphasis only,
    // no further link recursion — and flag it; never throw RangeError. The
    // emphasis there is counted from its own top, so it is bounded too.
    tooDeep();
    return emphasize([s], 0, tooDeep);
  }
  // Text with none of the characters an atom or a delimiter run starts with
  // is one text node: the scan below would find nothing in it. Most inline
  // text is this — every plain cell of a table — and is settled here.
  if (pairs === undefined && !MARKUP.test(s)) return s === "" ? [] : [{ type: "text", value: s }];
  let p = pairs;
  if (p === undefined) {
    p = pairsOf(s);
    if (lineEnd) p.lineEnd = true;
    if (sink.interp !== undefined && s.includes(MARK)) { p.subs = sink.interp; p.ex = expansionOf(s, sink.interp); }
  }
  return emphasize(scanAtoms(s, line, sink, depth, p), depth, tooDeep);
}
