// A SECOND, INDEPENDENT GEML implementation — clean-room, written only from the
// spec (GEML-spec.md §2.1 lists, §3.1 grammar, §5.3 emphasis). It imports NOTHING
// from the reference parser (../../dist). It builds the spec document model for
// the unfenced-block and inline subset the conformance suite exercises, so the
// shared projection (_project.mjs) can compare it, case for case, against the
// reference.
//
// Its agreement with the reference across the whole suite is the acceptance test
// for "the spec is precise enough that two implementations cannot diverge."

// ---------------------------------------------------------------------------
// Inline — §5.3
// ---------------------------------------------------------------------------

// §5.1 escapes are ASCII-only; §5.3 flanking is Unicode-wide.
const ASCII_PUNCT = /[!-\/:-@\[-`{-~]/;
const PUNCT = /[\p{P}\p{S}]/u;
const isPunct = (c) => c !== undefined && PUNCT.test(c);
const isSpace = (c) => c === undefined || /\s/.test(c);
// §9: only four URL schemes may become a live destination. Everything else —
// `javascript:`, `data:text/html`, `vbscript:`, `file:` — is dropped, so a
// document cannot make the processor emit an executable or file-reading link.
// Written from the spec, like the rest of this file: the point of the safety
// conformance cases is that an implementation reading only the prose arrives
// here too. Without this, this implementation passed every other case while
// carrying the exact XSS the reference has a regression test for.
const SAFE_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
// The scheme is read AFTER stripping C0 controls and spaces, because a browser
// drops those before acting on a URL: `java<TAB>script:` would otherwise pass
// this check and still execute.
const schemeOf = (url) => {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(String(url).replace(/[\x00-\x20]/g, ""));
  return m ? m[1].toLowerCase() : null;
};
const isSafeDest = (d) => {
  const s = schemeOf(d);
  return s === null || SAFE_SCHEMES.has(s);   // no scheme = a relative path or #anchor
};
// Media may additionally be a `data:image/…` URI: it is inline, so it loads no
// resource and runs nothing.
const isSafeMedia = (d) => isSafeDest(d) || /^data:image\//i.test(String(d).replace(/[\x00-\x20]/g, ""));

// §5.3(1): a code span opened by the run of n backticks at i closes at the next
// run of EXACTLY n (CommonMark); -1 when there is none and the run is literal.
function codeSpanClose(s, i, n) {
  let j = i + n;
  while (j < s.length) {
    const k = s.indexOf("`", j);
    if (k < 0) return -1;
    let m = 0; while (s[k + m] === "`") m++;
    if (m === n) return k;
    j = k + m;
  }
  return -1;
}

function readBracket(s, i) {
  if (s[i] !== "[") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "[") depth++;
    else if (s[j] === "]" && --depth === 0) return { content: s.slice(i + 1, j), end: j + 1 };
  }
  return null;
}
// §5.2: a reference's target, read from s[i] just past `[[`. It is on one
// line; its brackets nest; and the quoted string that opens a coordinate step
// (`["…"]`) runs to its closing quote whatever it holds. Returns the target
// and the index past the `]]` that closes it, or null when none does.
function readTarget(s, i) {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (c === "\n") return null;
    if (c === "[") {
      depth++;
      if (s[j + 1] === '"') {
        let k = j + 2;
        while (k < s.length && s[k] !== '"') k += s[k] === "\\" ? 2 : 1;
        if (k >= s.length) return null;
        j = k;
      }
    } else if (c === "]") {
      if (depth === 0) return s[j + 1] === "]" ? { content: s.slice(i, j), end: j + 2 } : null;
      depth--;
    }
  }
  return null;
}
// §5.3(3): a destination balances its parentheses on one line, a `\\` and the
// character after it not counting.
function readParen(s, i) {
  if (s[i] !== "(") return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "\n") return null;
    if (s[j] === "\\") { j++; continue; }
    if (s[j] === "(") depth++;
    else if (s[j] === ")" && --depth === 0) return { content: s.slice(i + 1, j), end: j + 1 };
  }
  return null;
}
// §5.3(3): a link's text or an image's alt balances only the brackets outside a
// code span, inline math and a backslash escape (CommonMark's rule).
function readLabel(s, i) {
  if (s[i] !== "[") return null;
  let depth = 0;
  for (let j = i; j < s.length;) {
    const c = s[j];
    if (c === "\\" && /[!-/:-@[-`{-~]/.test(s[j + 1] ?? "")) { j += 2; continue; }
    if (c === "`") {
      let n = 0; while (s[j + n] === "`") n++;
      const close = codeSpanClose(s, j, n);
      j = close >= 0 ? close + n : j + n;
      continue;
    }
    if (c === "$") {
      const close = s.indexOf("$", j + 1);
      j = close > j + 1 ? close + 1 : j + 1;
      continue;
    }
    if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return { content: s.slice(i + 1, j), end: j + 1 };
    j++;
  }
  return null;
}
// §4: an attribute object after a link or an image closes at the first `}`
// outside a quoted span; with none it is no object, and the `{` is text.
const skipAttrs = (s, i) => {
  if (s[i] !== "{") return i;
  let quoted = false;
  for (let k = i + 1; k < s.length; k++) {
    if (quoted && s[k] === "\\" && (s[k + 1] === '"' || s[k + 1] === "\\")) { k++; continue; }
    if (s[k] === '"') { quoted = !quoted; continue; }
    if (!quoted && s[k] === "}") return k + 1;
  }
  return i;
};

function classify(dest) {
  const d = dest.trim();
  // Safety BEFORE shape. Checking the shape first is the trap: `java<TAB>script:`
  // does not match SCHEME (the tab breaks the run), so it would fall through to
  // the "no scheme, therefore a relative path" branch and carry the payload out
  // as a DOCUMENT reference instead. schemeOf strips the control characters a
  // browser would strip, so the scheme is recognised before it is judged.
  if (!isSafeDest(d)) return {};
  if (SCHEME.test(d)) return { href: d };
  const h = d.indexOf("#");
  if (h === 0) return { anchor: d.slice(1) };
  if (h > 0) return { doc: d.slice(0, h), anchor: d.slice(h + 1) };
  if (d) return { doc: d };
  return {};
}

// Phase 1: pull out atoms (escapes, code, math, image, auto-ref, footnote, link);
// everything else is left as literal-text strings for phase 2. Each atom records
// the first/last characters of its consumed source span: §5.3 flanking is
// defined on source characters, so a delimiter run bordering an atom is judged
// against the atom's edge (`[` opens a link, `)` closes it, a hard break ends in
// the `\n` it consumed).
function atoms(s, inLink = false, lineEnd = false) {
  const out = [];
  let buf = "";
  const flush = () => { if (buf) { out.push(buf); buf = ""; } };
  const atom = (node, start, end) => { flush(); out.push({ node, first: s[start], last: s[end - 1] }); };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    // §4: a value `{{key}}` was replaced by — text, flanked by the braces that were written.
    if (c === "\u0000") {
      const m = /^\u0000(\d+)\u0000/.exec(s.slice(i, i + 24));
      if (m && VALUES[Number(m[1])] !== undefined) { flush(); out.push({ node: { type: "text", value: VALUES[Number(m[1])] }, first: "{", last: "}" }); i += m[0].length; continue; }
    }
    if (c === "\\") {
      const nx = s[i + 1];
      // §5.1: a `\` that ends a line of prose is a hard break, the last line of
      // a paragraph or a list item included; the end of any other text is no line end.
      if (nx === "\n" || (nx === undefined && lineEnd)) { const end = i + (nx === undefined ? 1 : 2); atom({ type: "break" }, i, end); i = end; continue; }
      if (nx !== undefined && ASCII_PUNCT.test(nx)) { atom({ type: "text", value: nx }, i, i + 2); i += 2; continue; }
      buf += c; i++; continue;
    }
    if (c === "`") {
      // §5.3(1): the closer is the next run of EXACTLY n backticks; another length is content.
      let n = 0; while (s[i + n] === "`") n++;
      const close = codeSpanClose(s, i, n);
      if (close >= 0) { atom({ type: "code", value: s.slice(i + n, close) }, i, close + n); i = close + n; continue; }
      buf += "`".repeat(n); i += n; continue;
    }
    if (c === "$") {
      const close = s.indexOf("$", i + 1);
      if (close > i + 1) { atom({ type: "math", value: s.slice(i + 1, close) }, i, close + 1); i = close + 1; continue; }
      buf += c; i++; continue;
    }
    // §5.3: inline projection is tried before the image atom, so `![[#x]]` is a
    // projection and a `(…)` run after it stays literal text.
    if (c === "!" && s[i + 1] === "[" && s[i + 2] === "[") {
      const inner = readTarget(s, i + 3);
      if (inner) {
        const d = classify(valuesIn(inner.content).trim());
        if (d.anchor) {
          const node = { type: "project", anchor: d.anchor };
          if (d.doc) node.doc = d.doc;
          atom(node, i, inner.end);
          i = inner.end;
          continue;
        }
      }
    }
    if (c === "!" && s[i + 1] === "[") {
      const lab = readLabel(s, i + 1);
      const par = lab ? readParen(s, lab.end) : null;
      if (lab && par) {
        // §9: an unsafe media scheme loses the src, keeping the alt — the same
        // rule links follow, with data:image additionally allowed (inline, no
        // network, nothing executable).
        const raw = valuesIn(par.content).trim();
        const end = skipAttrs(s, par.end);
        atom({ type: "image", src: isSafeMedia(raw) ? raw : "" }, i, end);
        i = end; continue;
      }
    }
    // §5.3(3): in a link's text an auto-ref and a link are literal text.
    if (c === "[" && s[i + 1] === "[" && !inLink) {
      const inner = readTarget(s, i + 2);
      if (inner) {
        const d = classify(valuesIn(inner.content).trim());
        if (d.anchor) { const node = { type: "autoref", anchor: d.anchor }; if (d.doc) node.doc = d.doc; atom(node, i, inner.end); i = inner.end; continue; }
      }
    }
    // §5.2: a footnote's id runs from `[^` to the first `]` on the line, and is
    // whatever stands there, trimmed; with nothing there, `[^` is text.
    if (c === "[" && s[i + 1] === "^") {
      let j = i + 2;
      while (j < s.length && s[j] !== "]" && s[j] !== "\n") j++;
      const ref = s[j] === "]" ? valuesIn(s.slice(i + 2, j)).trim() : "";
      if (ref !== "") { atom({ type: "footnote", ref }, i, j + 1); i = j + 1; continue; }
    }
    if (c === "[" && !inLink) {
      const lab = readLabel(s, i);
      const par = lab ? readParen(s, lab.end) : null;
      if (lab && par) {
        const d = classify(valuesIn(par.content));
        const node = { type: "link", children: inline(lab.content, true) };
        if (d.href) node.href = d.href;
        if (d.doc) node.doc = d.doc;
        if (d.anchor) node.anchor = d.anchor;
        const end = skipAttrs(s, par.end);
        atom(node, i, end); i = end; continue;
      }
    }
    buf += c; i++;
  }
  flush();
  return out;
}

// Phase 2: emphasis / strong / strikethrough over the WHOLE inline sequence, by
// delimiter-run flanking with the rule of three (§5.3). Atoms are opaque single
// units a pair may wrap; a run at a text edge flanks against the neighboring
// part's edge character (an atom's recorded source edge). Linked-list of nodes.
function emphasis(parts) {
  const list = [];
  for (let k = 0; k < parts.length; k++) {
    const part = parts[k];
    if (typeof part !== "string") { list.push({ k: "a", node: part.node }); continue; }
    const text = part;
    // a text part's neighbors are always atoms (or the sequence edge): atoms()
    // flushes buffered text exactly when it emits an atom
    const before0 = k > 0 ? parts[k - 1].last : undefined;
    const after0 = k + 1 < parts.length ? parts[k + 1].first : undefined;
    let i = 0;
    while (i < text.length) {
      const c = text[i];
      if (c === "*" || c === "~") {
        let j = i; while (text[j] === c) j++;
        const n = j - i;
        if (c === "~" && n < 2) { list.push({ k: "t", v: "~".repeat(n) }); i = j; continue; }
        const before = i > 0 ? text[i - 1] : before0, after = j < text.length ? text[j] : after0;
        const bws = isSpace(before), aws = isSpace(after), bp = isPunct(before), ap = isPunct(after);
        list.push({ k: "d", ch: c, n, open: !aws && (!ap || bws || bp), close: !bws && (!bp || aws || ap) });
        i = j;
      } else {
        let j = i; while (j < text.length && text[j] !== "*" && text[j] !== "~") j++;
        list.push({ k: "t", v: text.slice(i, j) });
        i = j;
      }
    }
  }
  for (let z = 0; z < list.length; z++) { list[z].prev = list[z - 1] ?? null; list[z].next = list[z + 1] ?? null; }
  let head = list[0] ?? null;

  const nextD = (node) => { for (let p = node; p; p = p.next) if (p.k === "d") return p; return null; };
  const prevD = (node) => { for (let p = node; p; p = p.prev) if (p.k === "d") return p; return null; };
  const rule3 = (o, c) => (o.close || c.open ? (o.n + c.n) % 3 !== 0 || (o.n % 3 === 0 && c.n % 3 === 0) : true);
  const drop = (node) => { if (node.prev) node.prev.next = node.next; else head = node.next; if (node.next) node.next.prev = node.prev; };

  const bottom = new Map();
  let closer = nextD(head);
  while (closer) {
    // A `~` run spent down to one character is no longer a delimiter (a lone `~`
    // never was), on both sides: skipping it keeps `use = 2` from taking more
    // than a side has left, which otherwise re-paired forever (`~~~a~~~`) or
    // drove `n` to -1 (`~~~~a~~~`, a `"~".repeat(-1)` throw). §5.3.
    if (!closer.close || (closer.ch === "~" && closer.n < 2)) { closer = nextD(closer.next); continue; }
    const key = `${closer.ch}${closer.open ? 1 : 0}${closer.n % 3}`;
    const stop = bottom.has(key) ? bottom.get(key) : null;
    let opener = prevD(closer.prev), found = null;
    while (opener && opener !== stop) {
      if (opener.k === "d" && opener.open && opener.ch === closer.ch && (closer.ch !== "~" || opener.n >= 2) && rule3(opener, closer)) { found = opener; break; }
      opener = prevD(opener.prev);
    }
    if (found) {
      const use = closer.ch === "~" ? 2 : found.n >= 2 && closer.n >= 2 ? 2 : 1;
      const kind = closer.ch === "~" ? "strike" : use === 2 ? "strong" : "emph";
      let kHead = null, kTail = null;
      for (let p = found.next; p && p !== closer;) {
        const q = p.next; p.prev = kTail; p.next = null;
        if (kTail) kTail.next = p; else kHead = p; kTail = p; p = q;
      }
      const wrap = { k: "w", kind, kids: kHead, prev: found, next: closer };
      found.next = wrap; closer.prev = wrap;
      found.n -= use; closer.n -= use;
      if (found.n === 0) drop(found);
      if (closer.n === 0) { const after = closer.next; drop(closer); closer = nextD(after); }
    } else {
      bottom.set(key, closer.prev);
      closer = nextD(closer.next);
    }
  }
  return build(head);
}

function build(head) {
  const out = [];
  const text = (v) => { const last = out[out.length - 1]; if (last && last.type === "text") last.value += v; else if (v) out.push({ type: "text", value: v }); };
  for (let n = head; n; n = n.next) {
    if (n.k === "t") text(n.v);
    else if (n.k === "d") text(n.ch.repeat(n.n));
    else if (n.k === "a") { if (n.node.type === "text") text(n.node.value); else out.push(n.node); }
    else out.push({ type: n.kind, children: build(n.kids) });
  }
  return out;
}

function inline(s, inLink = false, lineEnd = false) {
  return emphasis(atoms(s, inLink, lineEnd));
}

// ---------------------------------------------------------------------------
// The data value domain — §3.2
// ---------------------------------------------------------------------------

// §9.2's `data-depth`, from the specification's table of fixed bounds.
export const DATA_DEPTH = 200;

// A `data` body is JSON read under the value tree's limits (§3.2): a member
// name may not occur twice in one object, a string may not hold a lone
// surrogate, a number must have a finite binary64 value, and no array or object
// sits inside DATA_DEPTH others. Read by a parser of its own, not JSON.parse,
// which keeps the last of two equal names without a word.
// §3.2 `csv` / `tsv`: a table's data form (§6) with nothing to set. Every
// non-blank line is a row, split on the delimiter and on nothing else, each
// cell trimmed of White_Space; the first row is the header, and each later
// row is a map from the header's cells to its own — strings, all of them. A
// header naming a column twice, or a row of another width, is no value.
function readDelimited(body, sep) {
  const trim = (t) => t.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  const rows = body.filter((l) => trim(l) !== "").map((l) => l.split(sep).map(trim));
  if (rows.length === 0) return [];
  const [header, ...rest] = rows;
  if (new Set(header).size !== header.length) throw new Error("the header names a column twice");
  return rest.map((cells) => {
    if (cells.length !== header.length) throw new Error("a row is not as wide as the header");
    const record = {};
    header.forEach((k, c) => Object.defineProperty(record, k, { value: cells[c], enumerable: true, writable: true, configurable: true }));
    return record;
  });
}

function readIJson(text) {
  let i = 0;
  let depth = 0;
  const enter = () => { if (++depth > DATA_DEPTH) fail(`a container inside ${DATA_DEPTH} others`); };
  const fail = (why) => { throw new Error(`${why} at offset ${i}`); };
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const ESC = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
  const string = () => {
    i++;
    let out = "";
    for (;;) {
      const c = text[i];
      if (c === undefined) fail("unterminated string");
      if (c === '"') { i++; break; }
      if (c < " ") fail("raw control character in a string");
      if (c !== "\\") { out += c; i++; continue; }
      const e = text[i + 1];
      if (e in ESC) { out += ESC[e]; i += 2; continue; }
      const hex = text.slice(i + 2, i + 6);
      if (e !== "u" || !/^[0-9a-fA-F]{4}$/.test(hex)) fail("bad escape");
      out += String.fromCharCode(parseInt(hex, 16));
      i += 6;
    }
    // Escapes may spell half a pair; only a whole pair is a character.
    for (let k = 0; k < out.length; k++) {
      const u = out.charCodeAt(k);
      if (u >= 0xd800 && u <= 0xdbff) {
        const v = out.charCodeAt(k + 1);
        if (v >= 0xdc00 && v <= 0xdfff) { k++; continue; }
        fail("lone surrogate");
      }
      if (u >= 0xdc00 && u <= 0xdfff) fail("lone surrogate");
    }
    return out;
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '"') return string();
    if (c === "{") {
      i++;
      enter();
      const o = {};
      const names = new Set();
      ws();
      if (text[i] === "}") { i++; depth--; return o; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("expected a member name");
        const k = string();
        if (names.has(k)) fail("a member name occurs twice");
        names.add(k);
        ws();
        if (text[i] !== ":") fail("expected `:`");
        i++;
        Object.defineProperty(o, k, { value: value(), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; depth--; return o; }
        fail("expected `,` or `}`");
      }
    }
    if (c === "[") {
      i++;
      enter();
      const a = [];
      ws();
      if (text[i] === "]") { i++; depth--; return a; }
      for (;;) {
        a.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; depth--; return a; }
        fail("expected `,` or `]`");
      }
    }
    for (const [word, v] of [["true", true], ["false", false], ["null", null]]) {
      if (text.startsWith(word, i)) { i += word.length; return v; }
    }
    const m = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    m.lastIndex = i;
    const n = m.exec(text);
    if (!n) fail("expected a value");
    const x = Number(n[0]);
    if (!Number.isFinite(x)) fail("a number past binary64's range");
    i += n[0].length;
    return x;
  };
  const v = value();
  ws();
  if (i !== text.length) fail("text after the value");
  return v;
}

// ---------------------------------------------------------------------------
// Metadata interpolation — §4
// ---------------------------------------------------------------------------

// §3: the body modes that are FLOW — the only bodies a nested block may live
// in. A raw or data body is opaque, which is what makes a `=== meta` shown as
// an EXAMPLE inside a longer-fenced `==== code` content rather than a
// definition. A flat scan for `=== meta` reads those examples as real metadata.
const FLOW_TYPES = new Set(["note", "text"]);

// Pre-scan every `=== meta` block and merge its `key = val` lines (a later
// block may satisfy an earlier `{{key}}`). Quoted values lose their quotes;
// everything is kept as a string for substitution. The walk descends into flow
// bodies only, so an example inside a raw body never defines anything.
function collectMeta(lines) {
  const meta = new Map();
  const walk = (ls, depth) => {
    for (let i = 0; i < ls.length; i++) {
      const f = FENCE.exec(ls[i]);
      if (!f) continue;
      const len = f[1].length;
      const close = new RegExp(`^={${len}}[ \\t]*$`);
      let j = i + 1;
      while (j < ls.length && !close.test(ls[j])) j++;
      if (f[2] === "meta") {
        for (let k = i + 1; k < j; k++) {
          const eq = ls[k].indexOf("=");
          if (eq <= 0) continue;
          const v = ls[k].slice(eq + 1).trim();
          const q = /^"(.*)"$/.exec(v);
          const key = ls[k].slice(0, eq).trim();
          // §4: across meta blocks the FIRST definition of a key wins.
          // §3.1: inside a quoted string `\"` and `\\` are the two escapes.
          if (!meta.has(key)) meta.set(key, q ? q[1].replace(/\\(["\\])/g, "$1") : v);
        }
      } else if (FLOW_TYPES.has(f[2]) && depth < 256) {
        walk(ls.slice(i + 1, j), depth + 1);
      }
      i = j;
    }
  };
  walk(lines, 0);
  return meta;
}

// §4: replace `{{key}}` with its meta value in flow source text. The scan
// honors the §5.3(1) verbatim atoms — a reference inside a code span or
// inline math is untouched, and an escaped `\{{key}}` stays literal. An
// unknown key is kept as literal text (diagnostics are out of scope here).
// §4: a substituted value is never rescanned. So the value is kept out of the
// text the inline reader scans: where it goes stands U+0000, the value's number
// in VALUES, U+0000 (§0.5 leaves no U+0000 in a document). The reader makes a
// text atom of it, and what is cut out of the text — a destination, a target,
// an id — is put back together with `valuesIn`.
let VALUES = [];
const valuesIn = (s) => (s.includes("\u0000") ? s.replace(/\u0000(\d+)\u0000/g, (m, n) => VALUES[Number(n)] ?? m) : s);
function interp(s, meta) {
  if (!s.includes("{{")) return s;
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) { out += s.slice(i, i + 2); i += 2; continue; }
    if (c === "`") {
      let n = 0;
      while (s[i + n] === "`") n++;
      const close = codeSpanClose(s, i, n); // §5.3(1)
      if (close >= 0) { out += s.slice(i, close + n); i = close + n; continue; }
      out += s.slice(i, i + n); i += n; continue;
    }
    if (c === "$") {
      const close = s.indexOf("$", i + 1);
      if (close > i + 1) { out += s.slice(i, close + 1); i = close + 1; continue; }
      out += c; i++; continue;
    }
    if (c === "{" && s[i + 1] === "{") {
      const m = /^\{\{\s*([\p{L}\p{M}\p{N}_-]+)\s*\}\}/u.exec(s.slice(i)); // the key is a NAME (§4)
      if (m && meta.has(m[1])) { out += "\u0000" + (VALUES.push(String(meta.get(m[1]))) - 1) + "\u0000"; i += m[0].length; continue; }
    }
    out += c; i++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Blocks — §2 / §2.1
// ---------------------------------------------------------------------------

const HEADING = /^(#{1,6})[ \t]+(.*?)[ \t]*(?:\{[^}]*\})?[ \t]*$/;
// The FULL open-fence production (§3): attributes braced or absent, end
// anchored. The whitespace after the `=` run is OPTIONAL (§3.1:
// `fence , [ SP ] , type`) — `===note {#a}` and `=== note {#a}` are one block.
// A fence-like line with bare attributes (`=== embed src=#a`) is
// NOT a fence — it degrades to paragraph text, and both implementations must
// agree on that degradation (the reference parser additionally warns;
// diagnostics are not part of the projection).
const FENCE = /^(={3,})[ \t]*([A-Za-z][A-Za-z0-9_-]*)[ \t]*(\{.*\})?[ \t]*$/;

function marker(line) {
  const m = /^([ \t]*)(?:([-*])|(\d+)\.)[ \t]+(.*)$/.exec(line);
  if (!m) return null;
  return { indent: m[1].length, ordered: m[3] !== undefined, start: m[3] !== undefined ? parseInt(m[3], 10) : undefined, rest: m[4] };
}

function makeItem(m, meta) {
  let text = interp(m.rest, meta);
  // The task marker lives on the item's FIRST line; a `[x]` on a §2.2
  // continuation line is content.
  const nl = text.indexOf("\n");
  const first = nl === -1 ? text : text.slice(0, nl);
  const task = /^\[([ xX])\](?:[ \t]+(.*))?$/.exec(first);
  const item = { text: "", inlines: [] };
  if (task) { item.checked = task[1] !== " "; text = (task[2] ?? "") + (nl === -1 ? "" : text.slice(nl)); }
  item.text = valuesIn(text);
  item.inlines = inline(text, false, true);
  return item;
}

// Recursive-by-indent list reader (a different shape from the reference's stack,
// same indentation rule). §2.2: a list goes on through item lines at or below
// its indentation, so the OUTERMOST list keeps an item indented less than its
// first as a sibling — there is no enclosing list for it to close back to.
function readList(lines, i, indent, meta, outermost = false) {
  const first = marker(lines[i]);
  const list = { kind: "list", ordered: first.ordered, items: [] };
  if (first.ordered) list.start = first.start;
  let prevBlank = false;
  while (i < lines.length) {
    if (lines[i].trim() === "") { prevBlank = true; i++; continue; }
    const m = marker(lines[i]);
    if (!m || (m.indent < indent && !outermost)) break;
    if (m.indent > indent) {
      const parent = list.items[list.items.length - 1];
      if (!parent) break;
      const sub = readList(lines, i, m.indent, meta);
      (parent.children ??= []).push(sub.block);
      i = sub.next;
      prevBlank = false;
      continue;
    }
    // A marker-type change (bullet ↔ ordered) at the same level ends the list;
    // blocks() then opens a fresh one at this marker (CommonMark §5.3).
    if (m.ordered !== list.ordered) break;
    if (prevBlank && list.items.length > 0) list.loose = true;
    prevBlank = false;
    // §2.2 continuation lines: non-blank, not an item line, not a
    // `%%` comment, indented past this item's marker — joined as a soft wrap.
    let j = i + 1;
    while (j < lines.length) {
      const cand = lines[j];
      const body = cand.trim();
      const ind = /^[ \t]*/.exec(cand)[0].length;
      if (body === "" || body.startsWith("%%") || marker(cand) !== null || ind <= m.indent) break;
      m.rest += "\n" + body;
      j++;
    }
    list.items.push(makeItem(m, meta));
    i = j;
  }
  return { block: list, next: i };
}

// §3.1: a MATCHED pair of ``` lines shields what lies between them — nothing in
// there is a construct, the region stays flow text. Unmatched shields nothing,
// and the pairing is per body (this function is called once per body).
// The pair (§3.1): an OPENING line — indentation, a run of n >= 3 backticks,
// then text that holds no backtick — and the first later line that is nothing
// but a run of at least n backticks.
function ticksOpen(line) {
  const m = /^[ \t]*(`{3,})([^`]*)$/.exec(line);
  return m ? m[1].length : 0;
}
function ticksClose(line, n) {
  const t = line.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  return t.length >= n && /^`+$/.test(t);
}
function shield(lines) {
  const out = new Set();
  // The body is walked as the scan below walks it: a block that opens outside
  // a pair is taken whole, so a ``` line inside it — a raw body is opaque, a
  // flow body has a shield of its own — pairs with none outside.
  for (let i = 0; i < lines.length; ) {
    const n = ticksOpen(lines[i]);
    if (n > 0) {
      let k = i + 1;
      while (k < lines.length && !ticksClose(lines[k], n)) k++;
      if (k >= lines.length) { i++; continue; } // unmatched: shields nothing
      for (let j = i + 1; j < k; j++) out.add(j);
      i = k + 1;
      continue;
    }
    const f = FENCE.exec(lines[i]);
    if (f) {
      const close = new RegExp(`^={${f[1].length}}[ \\t]*$`);
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j])) j++;
      i = j < lines.length ? j + 1 : j;
      continue;
    }
    i++;
  }
  return out;
}

// §4: a fence or heading line that ends with `\` goes on with the next one.
// The backslash, the newline and the white space on either side of them
// become one space; the fold repeats while the line it took in ends with `\`
// too, and a line that ends with one and has none after it folds with nothing.
function fold(lines, i) {
  const first = lines[i];
  if (!(first.endsWith("\\") && (first.startsWith("#") || first.startsWith("===")))) return { line: first, used: 1 };
  let line = first.slice(0, -1).trimEnd();
  let used = 1;
  while (i + used < lines.length) {
    const next = lines[i + used].trim();
    used++;
    if (next.endsWith("\\")) { line += " " + next.slice(0, -1).trimEnd(); continue; }
    line += " " + next;
    break;
  }
  return { line, used };
}

function blocks(lines, meta) {
  const out = [];
  const hid = shield(lines);
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === "") { i++; continue; }
    const folded = fold(lines, i);
    const h = hid.has(i) ? null : HEADING.exec(folded.line);
    if (h) { const t = interp(h[2], meta); out.push({ kind: "heading", level: h[1].length, text: valuesIn(t), inlines: inline(t) }); i += folded.used; continue; }
    const f = hid.has(i) ? null : FENCE.exec(line);
    if (f) {
      const len = f[1].length;
      let j = i + 1;
      while (j < lines.length && !new RegExp(`^={${len}}[ \\t]*$`).test(lines[j])) j++;
      // §4: a block may carry an attribute object. Only `src` is read here —
      // it is the whole meaning of a transclusion, so the conformance projection
      // shows it, and a block whose target were dropped would compare equal to
      // one pointing somewhere else.
      const attrs = {};
      // The end-anchored FENCE consumes the whole line, so the attribute
      // object now arrives as its own capture group instead of a tail slice.
      const obj = f[3] ? /\{([^}]*)\}/.exec(f[3]) : null;
      if (obj) {
        const src = /(?:^|\s)src\s*=\s*("([^"]*)"|'([^']*)'|([^\s}]+))/.exec(obj[1]);
        if (src) {
          // §9: a transclusion target names a document to READ, so an unsafe
          // scheme is blanked here rather than at the sink — the attribute must
          // not carry it into the model at all.
          const raw = src[2] ?? src[3] ?? src[4];
          attrs.src = isSafeDest(raw) ? raw : "";
        }
      }
      const blk = { kind: "block", type: f[2], attrs };
      // GEP-0005: a `data` block's meaning is its parsed value — the projection
      // shows it, so this implementation must run the format engine too. The
      // formats every processor reads alike are the ones read here — json,
      // jsonl, csv and tsv (§3.2); anything else (yaml/toml/unknown) keeps the
      // body unparsed, and a body the engine rejects simply carries no value
      // (diagnostics are not part of the projection).
      if (f[2] === "data") {
        const body = lines.slice(i + 1, j < lines.length ? j : lines.length);
        const fm = obj ? /(?:^|\s)format\s*=\s*("([^"]*)"|([^\s}]+))/.exec(obj[1]) : null;
        const format = fm ? (fm[2] ?? fm[3]) : "json";
        try {
          if (format === "json") blk.value = readIJson(body.join("\n"));
          else if (format === "jsonl") blk.value = body.filter((l) => l.trim() !== "").map(readIJson);
          else if (format === "csv" || format === "tsv") blk.value = readDelimited(body, format === "tsv" ? "\t" : ",");
        } catch { /* no value */ }
      }
      out.push(blk);
      i = j < lines.length ? j + 1 : j;
      continue;
    }
    // §4 comment-line = indent , "%%" , [ SP , text ] — leading indentation is
    // part of the grammar, so an indented `%%` is still a comment, not prose.
    if (line.trimStart().startsWith("%%")) {
      out.push({ kind: "hidden", text: line.trimStart().slice(2).replace(/^ /, "") });
      i++;
      continue;
    }
    if (!hid.has(i) && marker(line)) { const r = readList(lines, i, marker(line).indent, meta, true); out.push(r.block); i = r.next; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() !== "" && (hid.has(i) ||
           (!HEADING.test(lines[i]) && !FENCE.test(lines[i]) && !marker(lines[i])
            && !lines[i].trimStart().startsWith("%%")))) {
      para.push(lines[i]); i++;
    }
    const text = interp(para.join("\n"), meta);
    out.push({ kind: "paragraph", text: valuesIn(text), inlines: inline(text, false, true) });
  }
  return out;
}

export function parse2(src) {
  // §0.5, after decoding: one leading U+FEFF goes, every line ending becomes
  // U+000A, and U+0000 becomes U+FFFD — in that order.
  VALUES = [];
  const normalized = src.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(/\u0000/g, "�");
  const lines = normalized.split("\n");
  return { kind: "document", children: blocks(lines, collectMeta(lines)) };
}
