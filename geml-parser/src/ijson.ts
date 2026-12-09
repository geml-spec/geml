// GEML reference parser — the value domain's limits (§3.2).
//
// A `data` block's value tree is JSON's value domain as I-JSON (RFC 7493)
// draws it. Plain JSON leaves three things to the reader, and two processors
// reading one body could build two trees from them:
//
//   · a member name that repeats in one object (JSON.parse keeps the last;
//     another reader keeps the first, or refuses);
//   · a string holding a lone surrogate (`"\ud800"` — a JS string carries it,
//     a UTF-8 string cannot);
//   · a number past binary64's range (`1e400` — JSON.parse makes it Infinity,
//     which JSON itself then writes as `null`).
//
// Each is a parse error here, so a body means one tree in every processor. A
// number inside the range is its nearest binary64 value, which is what every
// reader computes — so `1.0` and `1` are one value, and an integer past 2^53
// is rounded rather than refused.

import { DATA_DEPTH } from "./bounds.js";

// Under the `u` flag a paired surrogate is one astral code point, so only a
// lone one is in category Cs.
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The offset of the bracket that opens level DATA_DEPTH + 1, or -1. Strings are skipped.
 * JSON.parse takes fifty thousand levels in a hundred kilobytes, and the first
 * recursive reader after it — a coordinate, the serializer — then overflows
 * the stack; the yaml and edn readings stop at the same depth.
 */
export function tooDeep(text: string): number {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') { i++; while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1; continue; }
    if (c === "{" || c === "[") { if (++depth > DATA_DEPTH) return i; continue; }
    if (c === "}" || c === "]") depth--;
  }
  return -1;
}

/** What a JSON text the JSON grammar accepts breaks of I-JSON, and where. */
export interface DomainFault { why: string; offset: number }

/**
 * Scan a text JSON.parse already ACCEPTED for what I-JSON forbids. It reads
 * tokens only — the grammar was checked by the parse — so it never decides
 * whether the text is JSON, only which valid JSON is outside the domain.
 */
export function iJsonFault(text: string): DomainFault | null {
  // One frame per open object, holding the names seen so far; `null` for an array.
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "{") { stack.push(new Set()); expectKey = true; i++; continue; }
    if (c === "[") { stack.push(null); expectKey = false; i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); expectKey = false; i++; continue; }
    if (c === ",") { expectKey = stack[stack.length - 1] instanceof Set; i++; continue; }
    if (c === ":") { expectKey = false; i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const s = JSON.parse(text.slice(i, j + 1)) as string;
      if (LONE_SURROGATE.test(s)) return { why: "a string holds a lone surrogate, which no Unicode text can carry", offset: i };
      const names = stack[stack.length - 1];
      if (expectKey && names instanceof Set) {
        if (names.has(s)) return { why: `the member name ${JSON.stringify(s)} occurs twice in one object`, offset: i };
        names.add(s);
      }
      i = j + 1;
      continue;
    }
    if (c === "-" || (c >= "0" && c <= "9")) {
      const m = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i))!;
      if (!Number.isFinite(Number(m[0]))) return { why: `the number ${m[0]} is past the range of a binary64 value`, offset: i };
      i += m[0].length;
      continue;
    }
    i++; // whitespace, or a letter of true / false / null
  }
  return null;
}

/**
 * The decimal number a literal writes — sign, significant digits, exponent — so
 * that `0.10` and `0.1` compare equal, and `1e2` and `100`. `null` for text
 * that is not a decimal literal.
 */
function decimalOf(literal: string): string | null {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(literal);
  if (!m || (m[2]! + (m[3] ?? "")) === "") return null;
  const all = m[2]! + (m[3] ?? "");
  const lead = all.replace(/^0+/, "");
  if (lead === "") return "0";
  // By a loop, not `/0+$/`: unanchored at its start, that pattern is tried
  // from every `0` of the literal and fails at the first other digit, so
  // `0.1000…0001` cost the square of its length.
  let end = lead.length;
  while (end > 0 && lead.charCodeAt(end - 1) === 48) end--;
  const digits = lead.slice(0, end);
  const exp = BigInt(m[4] ?? "0") - BigInt((m[3] ?? "").length) + BigInt(lead.length - digits.length);
  return `${m[1] === "-" ? "-" : ""}${digits}e${exp}`;
}

/**
 * §3.2: a number is its nearest binary64 value. When that value, written back
 * the shortest way, is not the number the literal wrote — an integer past
 * 2^53, more significant digits than binary64 holds, a magnitude below its
 * smallest — the text it reads back as; `null` when the literal is exact. A
 * hexadecimal or octal literal (YAML's core schema) compares as an integer.
 */
export function inexactNumber(literal: string, value: number): string | null {
  if (!Number.isFinite(value)) return null; // past the range: refused elsewhere
  const shown = String(value);
  const radix = /^([+-]?)(0[xo][0-9a-fA-F]+)$/.exec(literal);
  if (radix) {
    const exact = Number.isInteger(value) && BigInt(radix[2]!) * (radix[1] === "-" ? -1n : 1n) === BigInt(value);
    return exact ? null : shown;
  }
  const written = decimalOf(literal);
  return written === null || written === decimalOf(shown) ? null : shown;
}

/** The number literals of a JSON text, with their offsets; strings are skipped. */
export function numberLiterals(text: string): { literal: string; offset: number }[] {
  const out: { literal: string; offset: number }[] = [];
  const NUM = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      i = j;
      continue;
    }
    if (c === "-" || (c >= "0" && c <= "9")) {
      NUM.lastIndex = i;
      const m = NUM.exec(text);
      if (m) {
        out.push({ literal: m[0], offset: i });
        i += m[0].length - 1;
      }
    }
  }
  return out;
}

/**
 * The same limits over a tree another engine built (yaml, edn), where there
 * is no JSON text to point into. A repeated key never reaches a tree — the
 * engine refuses it while building — so this checks the other two.
 */
//
// `inside` counts the sequences and maps around `v`. §3.2's depth bound holds
// for these trees as it does for JSON text, and it is what stops this walk: a
// reader supplied for the run can hand back a tree of any depth, and one a
// few thousand deep overflowed the stack here, outside any `try`.
/** What `valueFault` answers for a tree nested past §3.2's bound: its own diagnostic, not an I-JSON one. */
export const DEPTH_FAULT = "nesting past the depth bound";
export function valueFault(v: unknown, inside = 0): string | null {
  if (typeof v === "number") return Number.isFinite(v) ? null : "a number has no finite value";
  if (typeof v === "string") return LONE_SURROGATE.test(v) ? "a string holds a lone surrogate, which no Unicode text can carry" : null;
  if (v === null || typeof v !== "object") return null;
  if (inside >= DATA_DEPTH) return DEPTH_FAULT;
  if (Array.isArray(v)) {
    for (const x of v) { const f = valueFault(x, inside + 1); if (f) return f; }
    return null;
  }
  for (const [k, x] of Object.entries(v)) {
    if (LONE_SURROGATE.test(k)) return "a key holds a lone surrogate, which no Unicode text can carry";
    const f = valueFault(x, inside + 1);
    if (f) return f;
  }
  return null;
}

/**
 * The 1-based line an offset of `text` is on, for offsets asked in ascending
 * order: the text is walked once however many are asked. (Counting the lines
 * before each number of a body, from the top every time, cost the square of
 * the body's length.)
 */
export function lineCounter(text: string): (offset: number) => number {
  let at = 0;
  let line = 1;
  return (offset) => {
    if (offset < at) { at = 0; line = 1; }
    const end = Math.min(offset, text.length);
    for (; at < end; at++) if (text.charCodeAt(at) === 10) line++;
    return line;
  };
}

// ── The order a map's keys were written in ─────────────────────────────────
//
// §6.1 reads a record array's columns in the order the body first writes
// each key. A JS object keeps insertion order for every key but one kind: a
// key that spells an array index — `"2024"` — is enumerated first and
// ascending, whatever was written, so `Segment,2024,2023` would come back as
// `2023, 2024, Segment`. An engine therefore notes the written order of a
// map that holds such a key; every other map's own order is the written one.

const WRITTEN_KEYS = new WeakMap<object, readonly string[]>();
const INDEX_KEY = /^(?:0|[1-9]\d*)$/;

/** Whether a JS object would move this key out of the order it was set in. */
export const isIndexKey = (k: string): boolean => INDEX_KEY.test(k);

/** Record `keys` as the order `map`'s keys were written in. */
export function noteKeys(map: object, keys: readonly string[]): void {
  if (keys.some(isIndexKey)) WRITTEN_KEYS.set(map, keys);
}

/** A map's keys in the order its body wrote them. */
export const writtenKeys = (map: object): readonly string[] => WRITTEN_KEYS.get(map) ?? Object.keys(map);

/**
 * The member names of each object that stands `depth` containers deep in a
 * JSON text, in the order written: depth 0 is the text's own value, depth 1
 * an element of its top-level array. The text has already parsed.
 */
export function memberNames(text: string, depth: number): string[][] {
  const out: string[][] = [];
  // One frame per open container: an object's names so far, `null` for an array.
  const stack: (string[] | null)[] = [];
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === "{") {
      const names: string[] = [];
      if (stack.length === depth) out.push(names);
      stack.push(names);
      expectKey = true;
      i++;
      continue;
    }
    if (c === "[") { stack.push(null); expectKey = false; i++; continue; }
    if (c === "}" || c === "]") { stack.pop(); expectKey = false; i++; continue; }
    if (c === ",") { expectKey = Array.isArray(stack[stack.length - 1]); i++; continue; }
    if (c === ":") { expectKey = false; i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const names = stack[stack.length - 1];
      if (expectKey && Array.isArray(names) && stack.length === depth + 1) names.push(JSON.parse(text.slice(i, j + 1)) as string);
      i = j + 1;
      continue;
    }
    i++; // whitespace, a number, or a letter of true / false / null
  }
  return out;
}

const isMap = (v: unknown): v is { [k: string]: unknown } => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Note the written key order of each record in `records` that holds an index
 * key, from the JSON `text` they were parsed out of, where a record stands
 * `depth` containers deep.
 */
export function noteRecordKeys(records: readonly unknown[], text: string, depth: number): void {
  const maps = records.filter(isMap);
  if (!maps.some((r) => Object.keys(r).some(isIndexKey))) return;
  // One name list per record, in the same order: at depth 1 the objects are
  // the top-level array's own elements, at depth 0 the text's own value.
  const names = memberNames(text, depth);
  maps.forEach((r, i) => noteKeys(r, names[i]!));
}

/** A value's JSON text with no whitespace and each map's keys in UTF-16 code unit order (§6.1). */
export function sortedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(sortedJson).join(",")}]`;
  if (isMap(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${sortedJson(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
