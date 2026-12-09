// GEML reference parser — Markdown → GEML conversion.
//
// Markdown's inline syntax (emphasis/strong/strike, code, links, images,
// footnotes) is already a subset of GEML's (§5), so inline text passes through
// unchanged. The work is mapping block constructs onto GEML's single typed-block
// primitive (§3):
//
//   YAML frontmatter      -> === meta            (data)
//   ``` fenced code        -> === code {lang=…}   (raw)
//   $$ … $$ math block     -> === math            (raw)
//   > blockquote           -> === note            (flow)
//   GFM pipe table         -> === table           (visual body, §6)
//   setext heading         -> ATX heading (§1: GEML headings are ATX-only)
//   thematic break (---/***) -> dropped           (§1: not part of GEML)
//
// Anything else (ATX headings, lists, paragraphs) is already valid GEML.

import { META_REF_SRC, backtickRun, findCodeSpanClose } from "./inline.js";

export interface ConvertResult {
  geml: string;
  notes: string[]; // non-fatal remarks (dropped constructs, raw HTML, …)
}

// Pick a fence length longer than any run of `=` that appears alone on a body
// line (leading indentation included), so the close fence stays unambiguous
// (§3 equal-length close rule) and the body's own `=` fences nest safely.
function fenceFor(body: string[]): string {
  let max = 2;
  for (const l of body) {
    const m = /^\s*(=+)\s*$/.exec(l);
    if (m) max = Math.max(max, m[1]!.length);
  }
  return "=".repeat(Math.max(3, max + 1));
}

// Emit a typed block, auto-assigning a stable `#type-N` id (so converted blocks
// are referenceable) unless one was already supplied or the block is `meta`.
function emitBlock(out: string[], type: string, attrs: string, body: string[], ids?: Record<string, number>): void {
  if (ids && type !== "meta" && !attrs.includes("#")) {
    const n = (ids[type] = (ids[type] ?? 0) + 1);
    const idAttr = `#${type}-${n}`;
    attrs = attrs ? attrs.replace(/^\{/, `{${idAttr} `) : `{${idAttr}}`;
  }
  const fence = fenceFor(body);
  out.push(attrs ? `${fence} ${type} ${attrs}` : `${fence} ${type}`);
  out.push(...body);
  out.push(fence);
}

// Fenced-code info strings that denote a diagram DSL (§7) rather than code.
const DIAGRAM_LANGS = new Set(["mermaid", "graphviz", "dot", "d2", "plantuml"]);

// `key: value` (YAML-ish) -> `key=value`, quoting values that need it.
function metaLine(line: string): string | null {
  const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
  if (!m) return null;
  let v = m[2]!.trim();
  if (v === "") return `${m[1]}=""`;
  // Strip existing YAML quotes; re-quote only when the bare value would be
  // re-tokenized (contains whitespace or a quote).
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
  const bareSafe = /^[^\s"]+$/.test(v);
  // No backslash escape here — a `data` block value is read by `coerce`, which
  // simply strips the outer quotes (§4); GEML defines no `\"` escape at all.
  // Emitting one wrote the backslash into the parsed value, so `a"b` came back
  // as `a\"b`. Quoting the value verbatim round-trips instead: coerce keeps
  // everything between the first and last quote, embedded quotes included.
  return bareSafe ? `${m[1]}=${v}` : `${m[1]}="${v}"`;
}

// The plain text of a YAML scalar as `--to md` writes one: bare, or a JSON
// string when quoting was needed (frontmatter() in to-md.ts).
function yamlScalar(v: string): string {
  v = v.trim();
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try { return String(JSON.parse(v)); } catch { return v.slice(1, -1); }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1);
  return v;
}

// Rewrite Markdown autolinks `<https://…>` / `<mailto:…>` into GEML links
// `[url](url)` (GEML has no autolink syntax). Inline code spans are left intact.
function autolinks(s: string): string {
  return s
    .split(/(`[^`]*`)/)
    .map((seg, i) =>
      i % 2 === 1
        ? seg
        : seg
            .replace(/<((?:https?|ftp):\/\/[^>\s]+)>/g, "[$1]($1)")
            .replace(/<mailto:([^>\s]+)>/g, "[$1](mailto:$1)"),
    )
    .join("");
}

// A literal `{{name}}` in Markdown prose is plain text (Markdown has no
// metadata interpolation), but converted GEML flow text would read it as a §4
// reference — an unknown key fails `geml check`, and a key that happens to
// exist in the generated `=== meta` block substitutes silently. Escape it to
// `\{{name}}`, skipping the spans GEML interpolation itself leaves verbatim
// (inline code, inline math) and already-escaped characters.
const META_REF_Y = new RegExp(META_REF_SRC, "yu");
function escMetaRefs(s: string): string {
  if (!s.includes("{{")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\" && i + 1 < s.length) { out += s.slice(i, i + 2); i += 2; continue; }
    if (c === "`") {
      const n = backtickRun(s, i);
      const close = findCodeSpanClose(s, i, n); // §5.3(1), as the parser reads one
      if (close >= 0) { out += s.slice(i, close + n); i = close + n; continue; }
      out += s.slice(i, i + n);
      i += n;
      continue;
    }
    if (c === "$") {
      const close = s.indexOf("$", i + 1);
      if (close > i + 1) { out += s.slice(i, close + 1); i = close + 1; continue; }
      out += c;
      i++;
      continue;
    }
    if (c === "{" && s[i + 1] === "{") {
      META_REF_Y.lastIndex = i;
      if (META_REF_Y.test(s)) { out += "\\{"; i++; continue; }
    }
    out += c;
    i++;
  }
  return out;
}

// GitHub-style heading anchor: drop code backticks (keep content), lowercase,
// strip punctuation except `-`/`_`, collapse whitespace to hyphens. Used to keep
// converted headings' ids in sync with Markdown TOC links.
function githubSlug(text: string): string {
  return text
    .replace(/`/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

const FENCE = /^(\s*)(`{3,}|~{3,})(.*)$/;
const SETEXT_UL = /^=+\s*$/;
const SETEXT_DASH = /^-+\s*$/;
const THEMATIC = /^\s*([-*_])(\s*\1){2,}\s*$/;

// CommonMark: a closing fence is indented at most 3 spaces, uses the same
// marker, and is at least as long as the opener. A more-indented run of the
// same character is content — this is what lets a document *show* nested ```
// fences without ending the block early.
function closesFence(raw: string, marker: string): boolean {
  const indent = raw.length - raw.trimStart().length;
  const c = raw.trimEnd().trimStart();
  return indent <= 3 && c.length >= marker.length && c[0] === marker[0]! && /^[`~]+$/.test(c);
}

// Whether the body, from line `from` on, holds a level-1 heading — ATX `# …`
// or a `===` setext underline — outside fenced code. These are the tests the
// conversion loop below applies, so the two cannot disagree about a heading.
function hasLevelOneHeading(lines: readonly string[], from: number): boolean {
  let fence: string | null = null;
  for (let k = from; k < lines.length; k++) {
    const line = lines[k]!;
    if (fence !== null) { if (closesFence(line, fence)) fence = null; continue; }
    const f = FENCE.exec(line);
    if (f) { fence = f[2]!; continue; }
    if (/^#\s+/.test(line)) return true;
    if (line.trim() !== "" && !THEMATIC.test(line) && SETEXT_UL.test(lines[k + 1] ?? "")) return true;
  }
  return false;
}
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

// A GEML typed block the Markdown already carries (§3's open fence, as the
// parser reads one) and the line that closes it: a bare `=` run of the same
// length, or a labeled close naming its id. -1 when it never closes.
const GEML_OPEN = /^(={3,})[ \t]*([A-Za-z][A-Za-z0-9_-]*)[ \t]*(?:(\{.*\})[ \t]*)?$/;
//
// Every line that can close one is indexed once — bare runs by their length,
// labeled closes by the id they name — and a block's close is the first such
// line after its open. Looked for line by line from each open, a block that
// never closes read to the end of the file, and a file of such opens cost the
// square of its length.
interface Closers { bare: Map<number, number[]>; labeled: Map<string, number[]> }
function closersOf(lines: readonly string[]): Closers {
  const bare = new Map<number, number[]>();
  const labeled = new Map<string, number[]>();
  const add = <K>(m: Map<K, number[]>, k: K, j: number): void => { const at = m.get(k); if (at) at.push(j); else m.set(k, [j]); };
  for (let j = 0; j < lines.length; j++) {
    if (lines[j]!.charCodeAt(0) !== 61 /* = */) continue;
    const l = lines[j]!.replace(/[ \t]+$/, "");
    if (/^={3,}$/.test(l)) add(bare, l.length, j);
    else { const m = /^={3,}[ \t]*#(.*)$/.exec(l); if (m) add(labeled, m[1]!, j); }
  }
  return { bare, labeled };
}
/** The first entry of an ascending list that is greater than `i`, or -1. */
function firstAfter(at: number[] | undefined, i: number): number {
  if (at === undefined) return -1;
  let lo = 0, hi = at.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid]! > i) hi = mid; else lo = mid + 1; }
  return lo < at.length ? at[lo]! : -1;
}
function gemlClose(closers: Closers, i: number, len: number, attrs: string | undefined): number {
  const id = /(?:^|[{\s])#([^\s}]+)/.exec(attrs ?? "")?.[1];
  const bare = firstAfter(closers.bare.get(len), i);
  const labeled = id === undefined ? -1 : firstAfter(closers.labeled.get(id), i);
  if (bare < 0) return labeled;
  return labeled < 0 ? bare : Math.min(bare, labeled);
}

export function mdToGeml(source: string): ConvertResult {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  const notes: string[] = [];
  const ids: Record<string, number> = {}; // per-type id counters for auto-ids
  let closers: Closers | undefined;        // built at the first GEML open, if there is one
  let i = 0;

  // YAML frontmatter (must be the very first line).
  let fmTitle: string | undefined;
  if (lines[0] === "---") {
    let j = 1;
    const meta: string[] = [];
    while (j < lines.length && lines[j] !== "---" && lines[j] !== "...") {
      const ml = metaLine(lines[j]!);
      if (ml) meta.push(ml);
      else if (lines[j]!.trim() !== "") notes.push(`frontmatter line not converted: ${lines[j]}`);
      const t = /^title\s*:\s*(.*)$/.exec(lines[j]!);
      if (t && fmTitle === undefined) fmTitle = yamlScalar(t[1]!).trim();
      j++;
    }
    if (j < lines.length) { // closing marker found -> it was frontmatter
      emitBlock(out, "meta", "", meta, ids);
      out.push("");
      i = j + 1;
    } else fmTitle = undefined;
  }

  // `--to md` writes the meta title as the `h1` and moves the body's headings
  // down one level (doc-title.ts). The return trip recognises exactly that
  // shape — frontmatter `title`, then a level-1 heading reading the same words
  // — drops the echo and moves the headings back up, so the title lives in
  // `=== meta` again and every heading is a section, as the spec's §4 style
  // note has it. Any other opening is left alone: a heading that merely
  // resembles the title is content.
  let promote = false;
  if (fmTitle !== undefined && fmTitle !== "") {
    let k = i;
    while (k < lines.length && lines[k]!.trim() === "") k++;
    const h1 = /^#\s+(.*?)\s*$/.exec(lines[k] ?? "");
    const words = h1?.[1]!.replace(/\\([\\`*_[\]])/g, "$1").trim();
    if (h1 && words === fmTitle) { promote = true; i = k + 1; }
    // The other shape a Markdown title takes: Jekyll, Hugo and Docusaurus show
    // the frontmatter `title` as the page's h1, and the author starts the
    // sections at `##` under it. Those sections move up one level too, or the
    // projection's own shift would push a `## Intro` down to h3. What decides it
    // is only that the body has no level-1 heading at all — which heading is
    // the title is still never guessed.
    else if (!hasLevelOneHeading(lines, i)) promote = true;
  }
  const level = (n: number): number => {
    if (!promote) return n;
    if (n === 1) notes.push("heading could not move above level 1 once the title was lifted into meta; kept at level 1");
    return Math.max(1, n - 1);
  };

  while (i < lines.length) {
    const line = lines[i]!;

    // A GEML block already here is GEML: copied through to its close, as it
    // stands. Read line by line, its last line over its close was a setext
    // heading, and the close was gone.
    const g = GEML_OPEN.exec(line);
    if (g) {
      const close = gemlClose(closers ??= closersOf(lines), i, g[1]!.length, g[3]);
      if (close > i) {
        notes.push(`line ${i + 1} opens a GEML fence and was kept as one (escape it as \\=== to keep it prose): ${line.trim().slice(0, 40)}`);
        for (let k = i; k <= close; k++) out.push(lines[k]!);
        i = close + 1;
        continue;
      }
    }

    // Fenced code block.
    const f = FENCE.exec(line);
    if (f) {
      const marker = f[2]!;
      const info = f[3]!.trim().split(/\s+/)[0] ?? "";
      const body: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const raw = lines[j]!;
        if (closesFence(raw, marker)) break;
        body.push(raw);
      }
      if (DIAGRAM_LANGS.has(info)) emitBlock(out, "diagram", `{format=${info}}`, body, ids);
      else emitBlock(out, "code", info ? `{lang=${info}}` : "", body, ids);
      i = j < lines.length ? j + 1 : j;
      continue;
    }

    // Display math $$ … $$.
    if (line.trim() === "$$") {
      const body: string[] = [];
      let j = i + 1;
      for (; j < lines.length && lines[j]!.trim() !== "$$"; j++) body.push(lines[j]!);
      emitBlock(out, "math", "", body, ids);
      i = j < lines.length ? j + 1 : j;
      continue;
    }

    // Setext heading: a text line followed by `===` or `---` underline. Checked
    // before the thematic-break drop so dash underlines aren't lost.
    if (line.trim() !== "" && !THEMATIC.test(line) && i + 1 < lines.length) {
      const nxt = lines[i + 1]!;
      if (SETEXT_UL.test(nxt)) { out.push(`${"#".repeat(level(1))} ${escMetaRefs(line.trim())}`); i += 2; continue; }
      if (SETEXT_DASH.test(nxt)) { out.push(`${"#".repeat(level(2))} ${escMetaRefs(line.trim())}`); i += 2; continue; }
    }

    // Thematic break (---, ***, ___) -> dropped (not a GEML construct). Any
    // dash underline has already been consumed by the setext check above.
    if (THEMATIC.test(line)) {
      notes.push(`dropped thematic break at line ${i + 1}`);
      i++;
      continue;
    }

    // Footnote definition `[^id]: body` -> a flow `=== note {#id}` block so the
    // matching `[^id]` reference resolves at build time (§5.2). Continuation
    // lines (indented) are folded into the body.
    const fn = /^\[\^([^\]]+)\]:\s?(.*)$/.exec(line);
    if (fn) {
      const body = fn[2]!.trim() ? [fn[2]!.trim()] : [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        if (/^\s{2,}\S/.test(lines[j]!)) body.push(lines[j]!.replace(/^\s+/, ""));
        else if (lines[j]!.trim() === "") break;
        else break;
      }
      emitBlock(out, "note", `{#${fn[1]!.trim()}}`, body.map((l) => escMetaRefs(autolinks(l))), ids);
      i = j;
      continue;
    }

    // Blockquote -> === note (flow). Strips one `>` level per line.
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) {
        body.push(escMetaRefs(lines[i]!.replace(/^\s*>\s?/, "")));
        i++;
      }
      emitBlock(out, "note", "", body, ids);
      continue;
    }

    // GFM pipe table -> === table (visual body).
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && line.trim() !== "") {
      const body: string[] = [line];
      let j = i + 1;
      body.push(lines[j]!); // separator
      j++;
      while (j < lines.length && lines[j]!.includes("|") && lines[j]!.trim() !== "") { body.push(lines[j]!); j++; }
      emitBlock(out, "table", "", body, ids);
      i = j;
      continue;
    }

    // ATX heading: pin an explicit id when it contains inline code. GEML's slug
    // rule (§4) drops code-span content, but a Markdown TOC was authored against
    // GitHub-style anchors (which keep it), so headings like `## 3. \`.x\` 文档`
    // would otherwise break their links. Pinning the GitHub slug keeps both sides
    // in agreement.
    const atx = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (atx && atx[2]!.includes("`") && !/\{[^}]*\}\s*$/.test(atx[2]!)) {
      const id = githubSlug(atx[2]!);
      if (id) { out.push(`${"#".repeat(level(atx[1]!.length))} ${escMetaRefs(atx[2]!)} {#${id}}`); i++; continue; }
    }

    // Inline pass: rewrite autolinks to GEML links, escape literal `{{name}}`
    // (both outside code spans).
    const text0 = escMetaRefs(autolinks(line));
    const text = atx && promote ? "#".repeat(level(atx[1]!.length)) + text0.slice(atx[1]!.length) : text0;

    // Raw HTML note — ignore `<…>` that sits inside an inline code span.
    if (/<[a-zA-Z/]/.test(text.replace(/`[^`]*`/g, ""))) {
      notes.push(`raw HTML kept as text at line ${i + 1}: ${line.trim().slice(0, 40)}`);
    }

    // Everything else (ATX headings, lists, paragraphs, blanks) is valid GEML.
    // Two of those spellings mean nothing in Markdown and something in GEML: a
    // line opening with `===` is a fence, a line opening with `%%` is hidden.
    // They pass through — a Markdown file may already carry GEML blocks, and
    // that is the promise this converter keeps — but silently is how a prose
    // line became a live `=== meta` that swallowed the rest of the document.
    // Said in the notes, where a caller deciding whether to trust the result
    // can see that structure was made out of text.
    if (/^\s*={3,}(?:[ \t]|$)/.test(text)) notes.push(`line ${i + 1} opens a GEML fence and was kept as one (escape it as \\=== to keep it prose): ${text.trim().slice(0, 40)}`);
    else if (/^\s*%%/.test(text)) notes.push(`line ${i + 1} is a GEML hidden line and was kept as one (escape it as \\%% to keep it prose): ${text.trim().slice(0, 40)}`);
    out.push(text);
    i++;
  }

  let geml = out.join("\n");
  if (!geml.endsWith("\n")) geml += "\n";
  return { geml, notes };
}
