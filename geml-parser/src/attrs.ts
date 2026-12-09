// Shared attribute-object and value typing (§4), used by the block scanner
// and the inline parser.

export type Value = string | number | boolean;

export interface Attrs {
  id?: string;
  classes: string[];
  attrs: Record<string, Value>;
  // Names written in the document that are not NAMEs (§4). Reported by the
  // caller that has a line number; `parseAttrs` stays pure. See `odd`.
  odd?: { kind: "id" | "class" | "flag" | "key"; name: string }[];
  // Names written more than once in ONE object. Reported by the caller, like
  // `odd`. See `duplicateNames` for why a class and a key of the same name
  // count as one name.
  dup?: string[];
}

// §4: NAME = NAME-CHAR+, NAME-CHAR = LETTER | MARK | DIGIT | "-" | "_", LETTER
// being any Unicode letter and MARK any combining mark (General Category M):
// a name written in NFD carries its diacritics as marks, and §4 makes that
// spelling the same name as the precomposed one, so it has to be a NAME too.
// Ids, classes and attribute keys are all NAMEs; only VALUES may hold anything
// else.
const NAME = /^[\p{L}\p{M}\p{N}_-]+$/u;

// Why this is worth a diagnostic: the attribute object is whitespace-separated,
// so `{#Trade-offs & Laws}` parses as the id `Trade-offs` plus two boolean flags
// named `&` and `Laws` — a legal parse of a document nobody meant to write, and
// silent, because a bare word IS how a flag is spelled. The id you addressed is
// then not the id you have. Naming what cannot be a NAME turns that into a
// question the author can answer.
export function oddNames(a: Attrs): { kind: "id" | "class" | "flag" | "key"; name: string }[] {
  const odd: { kind: "id" | "class" | "flag" | "key"; name: string }[] = [];
  if (a.id !== undefined && !NAME.test(a.id)) odd.push({ kind: "id", name: a.id });
  for (const c of a.classes) if (!NAME.test(c)) odd.push({ kind: "class", name: c });
  for (const [k, v] of Object.entries(a.attrs)) {
    if (NAME.test(k)) continue;
    odd.push({ kind: v === true ? "flag" : "key", name: k });
  }
  return odd;
}

/**
 * Names written more than once in one attribute object, in the order their
 * repeat was reached.
 *
 * §4 promises that **attribute order is insignificant**. A repeated name breaks
 * that promise and breaks it SILENTLY — measured:
 *
 *   {#a .link link=http://x link}  ->  classes ["link"], attrs {link: true}
 *   {#a link .link link=http://x}  ->  classes ["link"], attrs {link: "http://x"}
 *
 * Same parts, different order, different document. So this is not a style rule;
 * it is what makes §4's own sentence true.
 *
 * One name, not three: `.link`, `link=…` and a bare `link` all write the name
 * `link`. A bare flag already IS `link=true` in the model, and a class is the
 * same name in the free half of the same space, which is why `{.link link=x}`
 * counts. `#id` does NOT take part — it is the primary key, a different key
 * from the rest, exactly as `id` and `class` are different attributes in HTML.
 */
export function duplicateNames(a: Attrs): string[] {
  // `parseAttrs` counted the written TOKENS, which is the only place a repeat is
  // still visible: two `caption=` collapse into one entry of `attrs`, and by the
  // time this sees the object the second one is gone. Recomputing from the
  // collapsed model would therefore miss key-vs-key entirely.
  if (a.dup !== undefined) return a.dup;
  // An Attrs built by hand (no `dup` field) still shows the one repeat that
  // survives collapsing: the same name as both a class and a key.
  const keys = new Set(Object.keys(a.attrs));
  return [...new Set(a.classes.filter((c) => keys.has(c)))];
}

// §4 value typing: quoted -> string, true/false -> boolean, integer/float
// syntax -> number, any other bare word -> string. No arrays/dates/tables.
// §4: inside a quoted value, `\"` is a quote and `\\` is a backslash — the only
// two escapes the grammar has. Any other `\x` is not an escape-seq (the grammar
// admits no bare backslash there), and is kept as written rather than dropped.
export function unescapeQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c === "\\" && i + 1 < inner.length && (inner[i + 1] === '"' || inner[i + 1] === "\\")) { out += inner[i + 1]; i++; continue; }
    out += c;
  }
  return out;
}

export function coerce(raw: string): Value {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return unescapeQuoted(t.slice(1, -1)); // quoted -> always string
  }
  if (t === "true") return true;
  if (t === "false") return false;
  // A number is finite (§3.2: this value domain has no infinity). Text that
  // spells one past binary64's range — `1e3080`, four hundred digits — is not
  // a number: read as Infinity it sorted, summed and compared as one.
  if (/^[+-]?\d+$/.test(t)) { const n = parseInt(t, 10); return Number.isFinite(n) ? n : t; }
  if (/^[+-]?(\d+\.\d*|\.\d+|\d+)([eE][+-]?\d+)?$/.test(t) && /[.eE]/.test(t)) { const n = parseFloat(t); return Number.isFinite(n) ? n : t; }
  return t; // bare word -> string
}

// §4, reading an attribute object: White_Space separates items, except inside a
// quoted span — a `"` anywhere in an item opens one and the next unescaped `"`
// closes it, so `src=#t[1]["Q 1"]` is one item. An escaped
// quote (§4 `\"`) does not end the span — it used to, and `caption="a \"b\""`
// then split into three tokens; the serializer, having no way to write a quote,
// emitted one unescaped and the round trip changed the block's attributes.
const WHITE_SPACE = /^\p{White_Space}$/u;
export function tokenize(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (inQuote && ch === "\\" && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === "\\")) {
      cur += ch + s[i + 1]!;
      i++;
    } else if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
    } else if (!inQuote && WHITE_SPACE.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// Parse `{#id .class key=val key2="a b"}` (braces included).
export function parseAttrs(src: string): Attrs {
  const inner = src.trim().replace(/^\{/, "").replace(/\}$/, "");
  const out: Attrs = { classes: [], attrs: {} };
  // A key written twice collapses in `attrs` (last wins), and a class written
  // twice does not collapse at all — so the repeat has to be counted HERE,
  // while the tokens are still a sequence, not after they became a map.
  const written = new Map<string, number>();
  const count = (name: string): void => void written.set(name, (written.get(name) ?? 0) + 1);
  for (const tok of tokenize(inner)) {
    if (tok.startsWith("#")) {
      // §4: of two ids, or two items naming one key, the first is the one read.
      if (out.id === undefined) out.id = tok.slice(1);
    } else if (tok.startsWith(".")) {
      out.classes.push(tok.slice(1));
      count(tok.slice(1));
    } else {
      const eq = tok.indexOf("=");
      const key = eq > 0 ? tok.slice(0, eq) : tok;
      if (!Object.hasOwn(out.attrs, key)) out.attrs[key] = eq > 0 ? coerce(tok.slice(eq + 1)) : true; // a bare word is a flag (`hidden`)
      count(key);
    }
  }
  const dup = [...written].filter(([, n]) => n > 1).map(([name]) => name);
  if (dup.length > 0) out.dup = dup;
  return out;
}

// ── NFD in time linear in the text ──────────────────────────────────────────
//
// §4 compares NAMEs after NFD, and a heading's id starts from its NFD text.
// The platform's `normalize` puts a run of combining marks in canonical order
// by insertion, so a run of n marks costs n² — an id of forty thousand of them
// took 1.4 s for one comparison, and nothing bounds an id's length. A run that
// long is sorted here instead; any other text goes to the platform unchanged.

const LONG_MARK_RUN = /\p{M}{33,}/u;

/** `s.normalize("NFD")`, whatever `s` holds. */
export function nfd(s: string): string {
  return LONG_MARK_RUN.test(s) ? nfdSorted(s) : s.normalize("NFD");
}

// NFD by its definition (UAX #15): each character's canonical decomposition,
// then every maximal run of non-starters stably sorted by combining class.
// The classes themselves are not something the platform hands out, so they
// are read off what `normalize` does to two characters: it swaps `a b` exactly
// when ccc(a) > ccc(b) > 0. U+0334 (class 1) and U+0345 (class 240) on either
// side tell a non-starter from a starter.
function nfdSorted(s: string): string {
  const cps: string[] = [];
  for (const ch of s) for (const d of ch.normalize("NFD")) cps.push(d);
  const swaps = (a: string, b: string): boolean => a !== b && (a + b).normalize("NFD") === b + a;
  const rank = new Map<string, number>(); // 0: a starter
  for (const c of cps) if (!rank.has(c)) rank.set(c, swaps(c, "\u0334") || swaps("\u0345", c) ? 1 : 0);
  const marks = [...rank].filter(([, r]) => r > 0).map(([c]) => c)
    .sort((a, b) => (swaps(a, b) ? 1 : swaps(b, a) ? -1 : 0));
  let r = 0;
  marks.forEach((c, k) => { if (k === 0 || swaps(c, marks[k - 1]!)) r++; rank.set(c, r); });
  let out = "";
  for (let i = 0; i < cps.length; ) {
    if (rank.get(cps[i]!) === 0) { out += cps[i++]; continue; }
    let j = i;
    while (j < cps.length && rank.get(cps[j]!) !== 0) j++;
    out += cps.slice(i, j).sort((a, b) => rank.get(a)! - rank.get(b)!).join("");
    i = j;
  }
  return out;
}
