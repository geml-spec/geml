#!/usr/bin/env node
import { checkForm } from "./form-check.js";
import { checkMedia } from "./media-check.js";
import { checkStatechart } from "./statechart-check.js";
import { PROFILES, declaredVocabularies, type ProfileCheck, type ProfileDiagnostic, type ProfileIO } from "./profiles.js";

/**
 * 哪份 profile 有自己的检查器。住在 CLI 侧而不是注册表里，理由是打包：注册表被
 * geml.ts 引，而 geml.ts 是浏览器包的入口——把 checkMedia 放进去，就把它的文件
 * IO 一路拖进扩展的构建。
 *
 * `geml style check` 不在这里，而且那是对的：它吃两份角色不同的文件（样式表 +
 * 语料），输入不是「这份文档」，所以它该留作独立动词。
 */
const PROFILE_CHECKS: Record<string, ProfileCheck> = {
  "geml-form/v1": checkForm,
  "geml-media/v1": checkMedia,
  "geml-statechart/v1": checkStatechart,
};

/**
 * 词汇表贡献的 CLI 动词：名字 → 实现。
 *
 * 分派此前是三个写死的 `else if`（media / style / codemap），所以核心的命令行
 * 按名字认识三份词汇表。名字由注册表声明（`ProfileDef.verbs`），实现住在这里
 * —— 和 PROFILE_CHECKS 同一个切分，同一个理由：注册表被 geml.ts 引，而 geml.ts
 * 是浏览器包的入口。
 *
 * `history` 不在这张表里：它是核心 VERB_FLAGS 里的动词，走的是核心那条路径。
 * 它在注册表里仍然登记为 geml-history/v1 的动词，因为那是事实——登记与分派是
 * 两件事，而这里只管分派。
 */
const PROFILE_VERBS: Record<string, (argv: string[]) => void> = {
  media: runMedia,
  style: runStyle,
  // codemap 不做 flag 检查：它转发给自己的工具箱，子命令自己管自己的 flag。
  codemap: runCodemap,
};

/** `--severity` 只认已注册词汇表定义过的码（核心的级别由附录 A 固定）。 */
function knownProfileCode(code: string): boolean {
  return Object.values(PROFILES).some((d) => d.diagnostics !== undefined && code in d.diagnostics);
}
import { promptTextOf } from "./media-check.js";
import { todo as mediaTodo, report as mediaReport, exportTimeline, lay as mediaLay, buildPlan, composePlan, appendLog, genLogSpan, importPlan, importKindOf, importSubtitles, assetBlockFor, idFromFile, idsTaken, loadProject, type ExportFormat, type ManifestItem } from "./media-verbs.js";
import { confinedFile, profileIoFor } from "./host-fs.js";
// The GEML command line. Split out of geml.ts so that file can be what the
// viewer imports: a parser LIBRARY. Everything CLI-side lives here — argv
// dispatch, file and stdin I/O, stdout and the exit codes, spawning
// `codemap`/`mcp`, and `skill install`. The VERBS themselves — what `get`,
// `set`, `add`… do to a document's text — are the pure functions of verbs.ts,
// so the stdio MCP server (and any other host) runs the same code in-process
// instead of driving this program. The browser bundle never reaches this
// module, so a new node:* import here can no longer break the extension build
// (it did three times in one day: node:os for homedir, pageAssets, renameSync).

import { readFileSync, writeFileSync, realpathSync, statSync, existsSync, mkdirSync, readdirSync, copyFileSync, renameSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { expandCorpus, loadStylesheet, resolveStyle, type StyleLoadOptions } from "./style-resolve.js";
import { basename, dirname, isAbsolute, join, relative, sep, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

import {
  type Diagnostic, type UnitPart,
  PARSER_VERSION, VERSION, parse, historyPathFor, sliceUnit, metaOf, isMarkdownPath } from "./geml.js";
import { parseSelector } from "./selector.js";
import { parseAttrs } from "./attrs.js";
import { save, restore, verify, isCurrent, listRevisions, resolveContent, firstChangedContent } from "./history.js";
import {
  type Content, type DocOpts, type FindHit, type HistoryReader, type InFmt, type OutFmt, type VerbContext,
  VerbError, add, check, del, findInSource, formatFindRows, get, list, rename, replace, reportMatches,
  revert, selectUnits, set, transform, unitNode,
} from "./verbs.js";
import { docOptsFor, fsFiles, gemlFilesUnder, historyError, obsidianVaultAbove, resolverFor } from "./host-fs.js";
import { liftReaderFlags, loadReaders, readerFlagFromGlob } from "./readers-node.js";
import type { FormatReader } from "./geml.js";

const USAGE = `geml — GEML reference CLI

Usage:
  geml <file.geml|-> [--to <fmt>] [--from <fmt>] [--root d] [-o out]   transform a document (default: --to json)
                                             (--root widens cross-doc resolution to dir d, as on check — an
                                              === embed whose target sits above the file's own directory
                                              needs it, or it renders unresolved)
                                             --to  <output>: json | html | md | geml
                                               --to md    -> Markdown (lossy)
                                               --to html  -> self-contained HTML
                                               --to html --fragment -> body-only markup, no page shell
                                                            (embed in your own layout; assets via pageAssets)
                                               --to geml  -> canonical re-format
                                               --to json  -> document-model JSON (default)
                                             --from <input>: geml | md | json   (overrides extension; html is output-only)
                                               geml notes.md                -> GEML   (md inferred from extension)
                                               geml model.json --to geml    -> GEML   (round-trips a prior --to json)
                                               geml - --from md             read Markdown on stdin
  geml list   <file.geml|-> [--within <sel>] [--json]  list every addressable block: address, kind, lines
                                             (call this first — its addresses are what every verb below takes)
  geml find   <pattern> [<file|dir> …] [--within <sel>] [--json] [--case] [--head]   search block content -> file#address
                                             (an address, not a line number, so a hit pastes into get/set;
                                              a named file is searched whatever its extension, a dir walks
                                              the formats the parser reads — *.geml and *.md; exit 1 when
                                              nothing matched)
  geml get    <file.geml|-> [#id] [--json] [--head|--intro|--body]   with #id: print that block
                                             (a heading id = its whole section; --head = head line;
                                             --json = model node). Without #id: list all addressable
                                             ids (--json = array). A selector may also be a POSITION,
                                             'L27' or 'L27-58' — the smallest block containing those
                                             lines, which is how a grep hit or a stack trace becomes
                                             an address.
  geml set    <file.geml|-> #id [--head|--intro|--body] [--in f[#src]|-] [-o f]   replace ONE block by id
  geml replace <file.geml|-> <old> <new> [--within <selector>] [-o f]   EXPERIMENTAL: swap a literal string, checked and reported
                                             (--in F takes F's block #id, F#src takes #src, else stdin raw;
                                              default = whole block · --head = head line · --body = body)
  geml add    <file.geml|-> (--append | --before <sel> | --after <sel>) [--in f[#src]|-] [-o f]   insert a fragment
                                             (1+ blocks and/or prose; content keeps its own ids, a clash is refused)
  geml delete <file.geml|-> <sel> [<sel2> …] [-o f]   remove every block the selectors name
                                             (a selector naming nothing is skipped; a filter removes every block it matches;
                                              a dangling reference is a warning, not a refusal)
  geml rename <file.geml|-> #old #new [-o f]   rename an id and every reference to it (id-boundary safe)
  geml revert <file.geml> #id [--rev <sel>] [--head]   undo one block to a past revision (splice / resurrect / remove)
                                             (sel: 0 | -N | id-prefix | changed; default -1)
  geml check  <file.geml|-> [--root d] [--reader m]… [--json] [--severity c=lvl]… [--only pat]   validate only: diagnostics + exit code
                                             (--root widens cross-doc refs to dir d, e.g. the repo root;
                                              every read and write verb takes it. A write is REFUSED when
                                              the result would not parse, so a document whose ../x.md
                                              links only resolve from the repo root needs --root to be
                                              editable at all — otherwise the guard reads its own blind
                                              spot as breakage)
  geml style check <stylesheet.geml> <corpus…> [--json] [--components=a,b] [--handlers=x,y]   resolve a geml-style sheet against content
                                             (EXPERIMENTAL. An application-layer profile, not part of the
                                              GEML spec: rules select into documents they never modify.
                                              Only the subset codemap's display knobs use — style-rule,
                                              match=, attribute pass-through and the rest of the profile's
                                              §0.1 "held" column — is stable; the rest of the
                                              vocabulary moves with the first real use case. --json prints
                                              the view model — bindings, states, screens — which is the
                                              profile's conformance surface.
                                              See spec/profiles/geml-style/)
  geml history <save|get|restore|verify> <file.geml> [...]   .gemlhistory version sidecar
                                             (save = append the file as a revision · get = list revisions, or
                                              print one · restore = overwrite the file with one · verify = rebuild
                                              and re-hash the whole chain)
  geml codemap <build|verify|render|serve|refresh|find> [...]       code-graph toolkit (alias: codegraph)
  geml media  <todo|report|export|build|lay|compose|log|import> [...]   geml-media profile verbs (see 'geml media --help')
  geml mcp    --root <dir> [--graph <dir>] [--no-history]   serve documents (and the code graph) over MCP (stdio)
                                             (11 tools, each geml_ + its CLI command path: list/find/get/check/history/to +
                                              set/add/delete/rename/revert; every write is validated before it
                                              reaches disk. A code graph under --root adds four read-only
                                              geml_codemap_* tools to the same server)
  geml skill  install [--dest <dir>] [--no-global] [--no-mcp]   set up GEML for your agent tools, user-global
                                             (authoring skill -> ~/.claude/skills/geml, CLI -> npm i -g,
                                              MCP server registered at user scope; touches no settings.json,
                                              installs no hooks; idempotent — re-run to update.
                                              Gemini, Qwen and AGENTS.md are picked up BY DETECTION —
                                              see 'geml skill --help')
  geml --help | --version [--json]

Use '-' as the file to read from stdin.
Mutations (set/add/delete/rename) write the whole updated document in place for a
file, or to stdout for '-' input; -o redirects it (-o - = stdout).
Exit codes:
  0 ok
  1 document/operation error
  2 command usage error.
`;

// One-line usage for each subcommand — the single source for both the error
// shown on misuse and the `<cmd> --help` text.
const SUBHELP = {
  get: "usage: geml get <file.geml|-> [<selector>] [--within <selector>] [--head|--intro|--body] [--view [--root <dir>]] [--json]  (selector = a filter over blocks: #id | '## Heading' (its whole section) | '=== type' (every block of that type — N matches print N contents, count on stderr) | '=== type@<hex>[~n]' or '@<hex>[~n]' (content address, for blocks with no #id) | L<n> or L<n>-<m> (position — the smallest block that fully contains those lines, so the `L27-58` the listing prints pastes straight back, and a line number from an editor, a linter or a diff hunk becomes a block) | <block>[2][\"name\"] (a unit INSIDE a block, GEP 0011: a table's rows, cells and columns, a `data` block's value tree, and `meta`'s keys as `#meta[\"title\"]` — answered from the model, so it names no span and `--head`/`--body` do not apply); `#id` and `@<hex>` are the short spellings of the brace keys `{#id}` and `{@<hex>}`, which are equally legal with or without a `=== type` in front — the type is then a check, and a wrong one is refused; any OTHER keys in braces filter by attributes — '=== code {lang=py}', '{.warn}', '{#id .warn}': a block or heading matches when its attribute object carries every key given with the same value, 0..N matches, and a `@<hex>` beside other keys is one more condition, so '=== note@<hex> {#id}' names #id only while its content is unchanged; --within <selector> = keep only the matches inside the blocks that selector names (a heading names its whole section); a section cuts three ways — --head = the heading line, --intro = its opening region: everything under it up to its FIRST SUBHEADING (empty when one follows immediately, the whole body when none does; a block has no intro and is refused), --body = everything under it; --view = read THROUGH an `embed` to the entity block it stands for, following a chain to its end (the identity on any other block, and on a section selector — it never splices two documents' bytes together); provenance goes to stderr as `view: <sel> -> <doc>[#<id>]`; read-only, `set` refuses it; chain reads are confined to --root (default: the document's own directory) and never fetched over the network; without a selector: list every addressable block with its shortest unique address, --json = array; a read ends with `read <n> of <file size> (<pct>)` on stderr, in UTF-8 bytes — not for the listing, --json or --view)",
  set: "usage: geml set <file.geml|-> <selector> [--head|--intro|--body] [--in F | --in F#src | --in -] [-o out.geml] [--root d]  (selector as in `get`, but it must match exactly ONE block — '=== type' matching several is refused; content: --in F takes F's block #id, --in F#src takes #src, else stdin raw; default = whole block, --head = head line — both normalize the id when the target has one — --body = body, --intro = a heading's opening region up to its first subheading (an empty region INSERTS there); guarded splice, refused if it breaks the doc — but a replacement that REMOVES blocks is carried out and reported on stderr, named ones and unnamed alike, with `geml revert` as the way back (the same stance `delete` takes; the ordinary read-edit-write cycle removes nothing, since `get` handed those blocks over); writing through an @<hex> address prints the new address on stderr; the `wrote` line says how many bytes changed and how many of the file's were left untouched, and stands alone on stderr when the document goes to stdout; a coordinate into a `data` block with `src=` rewrites THAT file instead — only a value already there, read back through the same reader (--reader) and refused unless it reads back as exactly the text written — and -o then steers the file's new text)",
  add: "usage: geml add <file.geml|-> (--append | --before <sel> | --after <sel>) [--in F | --in F#src | --in -] [-o out.geml] [--root d]  (insert a GEML fragment — 1+ blocks and/or prose — at a position; --in F takes all of F, --in F#src takes #src, else stdin raw; content keeps its own ids, a collision is refused)",
  delete: "usage: geml delete <file.geml|-> <sel> [<sel2> …] [-o out.geml] [--root d]  (remove every block the selectors name, each with the blank line that separated it, so a delete undoes an add byte for byte; a selector naming nothing is skipped with a note, not an error; a filter removes every block it matches; a reference left dangling is a warning, not a refusal — delete never fails on a live reference)",
  rename: "usage: geml rename <file.geml|-> #old #new [-o out.geml] [--root d]  (rewrite an id's declaration AND every reference — [[#id]], [text](#id), chart data=#id, footnote [^id] — id-boundary safe, skipping raw block bodies; #new must be free; refused if it breaks the doc)",
  list: "usage: geml list <file.geml|-> [--within <selector>] [--json]  (list every addressable block with its shortest unique address, its kind and its line range; --within lists only what is inside the blocks that selector names — the same listing `geml get <file>` prints with no selector, under the name the MCP surface already uses. Call it FIRST: the addresses it prints are what get/set/add/delete/rename/revert all take)",
  find: "usage: geml find <pattern> [<file|dir> …] [--within <selector>] [--json] [--case] [--head]  (search block CONTENT; --within searches only the lines inside the blocks that selector names, and skips a file where it names none and print `<file>TAB<address>` per hit — an address, never a line number, so a hit is `geml get <file> '<address>'` with no editing. The address is the INNERMOST block holding the match, never its enclosing section, and a block is reported once however many lines in it matched. Substring, case-insensitive unless --case; a file you NAME is searched whatever its extension, including Markdown, while a directory is walked for the two formats the parser reads from a path, *.geml and *.md (a `.gemlhistory` sidecar is neither, and stays out); no path = the current directory; --head adds the matching line as a third column; a pattern or path that starts with `-` goes after `--` (`geml find -- '- list item' notes.md`), and everything after `--` is taken as text, flags included. Exit 1 when nothing matched, so `if geml find …` works in a script)",
  replace: "usage: geml replace <file.geml|-> <old> <new> [--within <selector>] [-o out.geml] [--root d]  (EXPERIMENTAL — this verb MAY BE WITHDRAWN in a later release; it is here to find out whether an addressed, checked replacement earns its place beside `sed`, and if it does not, it goes. Build nothing on it you cannot change, and say so in a discussion if it is doing real work for you. Swaps a LITERAL string — never a pattern, that is what `sed` is for and where the footguns are. Without --within the whole document; with it, only inside the blocks that selector matches, and unlike `set` it may match several: `--within '=== table'` means every table. What this buys over `sed -i`, at the same cost of two short strings and nothing read: the result is re-parsed and refused if it would break the document, the blocks it touched are NAMED on stderr, and the write lands in .gemlhistory where `revert` can undo it. An id is not text — a replacement that would rename one is refused and points at `geml rename`, which fixes every reference too. Exit 1 when nothing matched, so `if geml replace …` works in a script)",
  check: "usage: geml check <file.geml|-> [--root <dir>] [--reader <module>]… [--json] [--severity <code>=<level>]… [--only <pattern>]  (--root: resolve cross-doc refs within <dir> instead of the file's own directory. --reader: a format reader module for a `data` block's `src=` file whose extension no built-in format claims (spec §3.2) — every command that reads documents takes it, `set` included; a document never names one. A document whose `=== meta` declares a vocabulary this processor recognizes also gets that vocabulary's own checks, reported by ADDRESS rather than by line — they are cross-document, so there is no one line to name. --severity re-levels ONE such code: error | warning | info, and info is the floor, because a level that silences is what --only is for. It takes profile codes only; the core catalogue's severities are fixed by Appendix A and a processor that moved one would not conform. --only keeps just the profile codes matching a `*` pattern, as in --only 'media-stale-*')",
  revert: "usage: geml revert <file.geml> #id [--rev <sel>] [--append|--before <sel>|--after <sel>] [--head] [--dry-run] [-o out] [--root d]  (reconcile #id to a revision: splice / resurrect / remove; sel: 0 | -N | id-prefix | changed; default -1)",
  history: `usage: geml history save    <file.geml> [-m <msg>]      append the working file as a new revision (identical to the tip = no-op)
       geml history get     <file.geml> [<rev>] [--json]   NO <rev>: every revision, newest first, first column = the selector; WITH <rev>: that revision's full text
       geml history restore <file.geml> <rev> [--force]    overwrite the working file with a revision (--force discards unsaved changes)
       geml history verify  <file.geml>                    rebuild and re-hash every revision in the chain
       (<rev>: 0 = the tip | -N = N revisions back | an unambiguous revision id — the strings 'get' prints.
        All four take --history <path> to point at a sidecar other than <file>.gemlhistory.)`,
  codemap: `usage: geml codemap build  [--root <repo>] [--exclude <glob>]… [--no-gitignore]   # auto-detect languages, run the indexer(s), and merge into one codemap (--root defaults to the current directory)
       geml codemap build  (--db <graph.db> | --adapter joern|scip --raw <in> [--remap <virtual-dir>])+ [--root <repo>] [--repo-name <name>] [--out .geml/codemap] [--build <out>/_build] [--container module|dir|file] [--lang <JAVASRC|NEWC|…>] [--joern <path>] [--exclude <glob>]… [--no-gitignore] [--history [-m msg]]
       geml codemap verify [dir]                 geml check + profile reference checks
       geml codemap render [dir]                 every doc -> sibling .html (open index.html from disk)
       geml codemap serve  [dir] [--port 8140] [--watch] [--background|--stop]   live viewer: pages render from .geml on request; --watch re-runs the recipe when sources change
       geml codemap refresh [dir] [--force] [--commit] [--background|--hook]   re-run the recorded build recipe (_index/refresh.json); --commit lands it as its own commit
       geml codemap find <name> [dir]            locate a symbol by substring name -> doc#id + src (stdout, no browser)
       (<dir> for verify/render/serve/refresh/find defaults to ./.geml/codemap; codegraph and code-graph are accepted as aliases of codemap)`,
  mcp: `usage: geml mcp --root <dir> [--graph <dir>] [--no-history]

  Serve GEML document CRUD over the MCP stdio transport (JSON-RPC 2.0).
  Every tool is geml_ + its CLI COMMAND PATH, so the terminal and the assistant
  share one vocabulary — geml_history mirrors the "geml history" command group,
  whose read verb (get) is the only one of the four served here.
  Eleven tools: geml_list · geml_find · geml_get · geml_check · geml_history
                geml_to · geml_set · geml_add · geml_delete · geml_rename
                geml_revert
  With a code graph under --root, four more (read-only), so one client entry
  covers both: geml_codemap_search · geml_codemap_callchain
               geml_codemap_list · geml_codemap_node

  --root <dir>        REQUIRED. Root holding the .geml documents. Every path a
                      client names is confined here; a client cannot widen it.
  --graph <dir>       Code-graph directory, inside --root. Defaults to
                      <root>/.geml/codemap when it holds an index.geml; with
                      no graph the four graph tools are not served at all.
  --no-history        Skip the .gemlhistory revision saved before each write
                      (default: save one, so geml_revert always has a revision
                      to undo to).
  --reader <module>   A format reader for \`data\` blocks whose \`src=\` file no
                      built-in format reads (spec §3.2); repeatable. The
                      server's own argument — a document never names one.

  Register with a client:
    claude mcp add geml -- geml mcp --root /abs/path/to/repo`,
  style: "usage: geml style check <stylesheet.geml> <corpus…> [--json] [--components=a,b] [--handlers=x,y]  (EXPERIMENTAL: resolve a geml-style sheet against content documents it never modifies; exit codes as `check` — error 1, warning 0, usage 2; --json prints the view model — bindings, states, screens; --components/--handlers declare the host's registry so style-unknown-component / style-unknown-handler can fire. See spec/profiles/geml-style/)",
  skill: `usage: geml skill install [--dest <skillsDir>] [--no-global] [--no-mcp] [--dry-run]

  One command, three things, all user-global — so any Claude Code session can
  author, validate, and blockwise-edit GEML:
    1. the authoring skill -> <skillsDir>/geml   (default ~/.claude/skills/geml)
    2. the geml CLI        -> npm i -g @geml/geml@<this version>   (skipped when PATH already has it)
    3. the MCP server      -> claude mcp add --scope user geml -- npx -y @geml/geml mcp --root .
  Touches no settings.json and installs no hooks. Idempotent — and it is the
  whole upgrade: a re-run refreshes the skill text AND brings the global CLI to
  the version that text documents, so "npx -y @geml/geml skill install" is one
  step, not two.

  --dest <dir>   install the skill under <dir> instead of ~/.claude/skills
  --no-global    leave the global CLI alone — no install, no version change
  --no-mcp       skip the MCP server registration
  --dry-run      report what would be written, change nothing

  Other agent tools are installed by DETECTION: a tool's own context file gets
  the skill text inside a marker pair (refreshed on a re-run, nothing else in
  the file touched) when its directory is already there — ~/.gemini, ~/.qwen,
  and an AGENTS.md in the current project. A tool that is not installed is
  skipped and named; no tool directory is ever created for you.`,
};

// Set from argv at dispatch time; when true, errors are emitted as a JSON
// envelope so an agent that standardizes on --json never has to parse text.
let jsonMode = false;

// Clean one-line error + non-zero exit — never a raw Node stack trace. `code`
// is the process exit status: 2 for a usage error (the default), 1 for a
// document/operation error. `--json` wraps it in the same {error, code} envelope.
// Which flags each verb owns — the allowlist rejectUnknownFlags() enforces.
// For years every positional scanner just stepped over dash-arguments, so an
// unknown flag was silently ignored on every verb: `geml check f --wat`
// exited 0, a mistyped `--josn` fell back to the other output format, and a
// selector typed as `-hi` instead of `#hi` quietly turned `get` into `list`.
// codemap is absent on purpose: it forwards argv to its own toolkit, whose
// subcommands own their (many, evolving) flags. `set` lists --view only to
// reach its own, better refusal ("set refuses --view").
// `operands` marks a verb that honours `--`: everything after it is an operand,
// however dash-shaped. Only a verb whose operands are free text needs it —
// find's pattern is whatever the caller is looking for, and a Markdown list
// item's own text begins `- `.
interface FlagTable { bool: readonly string[]; valued: readonly string[]; operands?: true }

const VERB_FLAGS: Record<string, FlagTable> = {
  get: { bool: ["--json", "--head", "--body", "--intro", "--view"], valued: ["--root", "--within"] },
  list: { bool: ["--json"], valued: ["--root", "--within"] },
  find: { bool: ["--json", "--case", "--head"], valued: ["--root", "--within"], operands: true },
  set: { bool: ["--head", "--body", "--intro", "--view"], valued: ["--in", "-o", "--out", "--root"] },
  replace: { bool: [], valued: ["--within", "-o", "--out", "--root"] },
  add: { bool: ["--append"], valued: ["--in", "--before", "--after", "-o", "--out", "--root"] },
  delete: { bool: [], valued: ["-o", "--out", "--root"] },
  rename: { bool: [], valued: ["-o", "--out", "--root"] },
  revert: {
    bool: ["--dry-run", "--head", "--append"],
    valued: ["--rev", "--before", "--after", "-o", "--out", "--history", "--root"],
  },
  check: { bool: ["--json"], valued: ["--root", "--severity", "--only"] },
  history: {
    bool: ["--json", "--head", "--body", "--intro", "--force"],
    valued: ["-m", "--message", "--at", "--author", "--history"],
  },
  mcp: { bool: ["--no-history"], valued: ["--root", "--graph", "--reader"] },
  skill: {
    bool: ["--no-global", "--no-mcp", "--dry-run", "--no-audit", "--no-fund", "-y", "-g"],
    valued: ["--dest", "--version", "--scope", "--root"],
  },
  // The transform entry (`geml <file> …`) — the verb is the file itself.
  convert: { bool: [], valued: ["--to", "--from", "-o", "--out", "--fragment", "--root"] },
};

// Nothing dash-shaped may go unclaimed. Exemptions that are arguments, not
// flags: `-` (stdin) and `-N` (a history revision selector — the first column
// `history get` prints). `--help`/`-h` answer with the verb's own usage.
// A bare `--` ends the options of a verb that honours it (`operands`); every
// other verb refuses it with the working alternative, because their positional
// scanners step over dash-arguments and would drop the marker silently.
// `table` is a parameter so a verb dispatched OUTSIDE the core table can still
// use this: `media` is a vocabulary's verb (PROFILE_VERBS), so it never reaches
// VERB_FLAGS, and for want of a table it had no flag checking at all.
function rejectUnknownFlags(verb: string, args: string[], table: FlagTable | undefined = VERB_FLAGS[verb]): void {
  if (!table) return;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("-") || a === "-" || /^-\d+$/.test(a)) continue;
    if (a === "--help" || a === "-h") {
      console.log((SUBHELP as Record<string, string>)[verb] ?? USAGE);
      process.exit(0);
    }
    if (a === "--") {
      if (table.operands) return;
      fail(`'--' is not supported; write a dash-leading path as ./<name>`);
    }
    // `--json` is read at dispatch, before any verb: it switches errors to the
    // JSON channel, and the MCP layer passes it to every verb it drives.
    if (a === "--json") continue;
    // `--name=value`: check the name and let the VERB judge the form — history
    // rejects `--at=…` with its own migration message, which must keep firing.
    const eq = a.indexOf("=");
    const name = eq > 1 ? a.slice(0, eq) : a;
    if (table.valued.includes(name)) { if (eq < 0) i++; continue; }
    if (table.bool.includes(name)) continue;
    // A verb with free-text operands cannot tell a typo from text that merely
    // starts with `-`, so it says both: what the flags are, and where text goes.
    fail(
      verb === "convert"
        ? `unknown flag '${name}'. Run 'geml --help'.`
        : `unknown flag '${name}' for '${verb}'. Run 'geml ${verb} --help', or 'geml --help' for the verb list.` +
          (table.operands ? ` Text that starts with '-' goes after '--': geml ${verb} -- '${a}' …` : "")
    );
  }
}

// The part of a verb's arguments that is OPTIONS: for a verb that honours `--`,
// what precedes it; for every other verb, all of them. The dispatcher reads
// `--help` and `--json` through this, so neither switch fires on an operand.
function optionArgs(verb: string | undefined, args: string[]): string[] {
  const honours = verb !== undefined && Object.hasOwn(VERB_FLAGS, verb) && VERB_FLAGS[verb]!.operands;
  const at = honours ? args.indexOf("--") : -1;
  return at < 0 ? args : args.slice(0, at);
}

function fail(msg: string, code = 2, reason?: string): never {
  if (jsonMode) console.error(JSON.stringify({ error: msg, code, ...(reason === undefined ? {} : { reason }) }));
  else console.error(`error: ${msg}`);
  process.exit(code);
}

// Refuse a mutation whose RESULT would be broken (the pre-write check every
// mutation runs). Prose mode is the long-standing wording: the first error,
// phrased by the call site. `--json` additionally carries the FULL diagnostic
// list with the stable codes of spec Appendix A, so a programmatic caller —
// `geml mcp` above all — reports what actually broke instead of re-parsing
// English out of stderr.
function refuseBroken(prose: string, errs: Diagnostic[]): never {
  if (jsonMode) {
    console.error(JSON.stringify({ error: prose, code: 1, reason: "broken-result", diagnostics: errs }));
    process.exit(1);
  }
  fail(prose, 1);
}

// Read a file, or stdin when the path is "-". On failure emit a clean error.
function readInput(file: string): string {
  try {
    return readFileSync(file === "-" ? 0 : file, "utf8");
  } catch {
    fail(file === "-" ? "cannot read stdin" : `cannot read ${file}`);
  }
}

// The root that cross-document references resolve against for the rest of this
// process, taken from `--root` by whichever verb is running.
//
// Why a module-level value rather than a parameter: the verbs re-parse through
// a dozen call sites, and threading a root through those signatures would
// deliver the same value to the same place by a longer route. It is safe to
// hold here because a verb is one process: the verbs themselves receive it
// through the context `ctxFor()` builds, and never read it from here.
let CLI_ROOT: string | undefined;

// Read `--root` and make it this process's root. Verbs call this before they
// parse anything; `--root` present with no directory is a usage error, the same
// as it is on `check`.
function useRoot(args: string[]): string | undefined {
  const r = flag(args, "--root");
  if (args.includes("--root") && r === undefined) fail("--root needs a directory", 2);
  CLI_ROOT = r;
  return r;
}

// The format readers `--reader` handed this run (§3.2), loaded once before any
// verb runs. A document never names one: they come from the command line only.
let CLI_READERS: readonly FormatReader[] | undefined;

function docOpts(file: string, root = CLI_ROOT): DocOpts {
  const o = docOptsFor(file, root);
  return CLI_READERS === undefined ? o : { ...o, readers: CLI_READERS };
}

// The verbs' view of this process: cross-document resolution under CLI_ROOT
// (or an explicit root), side remarks to stderr, and confined sibling reads for
// `--view` and the Markdown export.
function ctxFor(): VerbContext {
  return {
    docOpts: (file, root) => docOpts(file, root),
    note: (line) => console.error(line),
    files: fsFiles,
  };
}

// Run a verb, mapping its refusal onto the CLI's channels: a guarded write's
// diagnostics travel on the `--json` refusal frame, everything else is the
// one-line error with the verb's exit status. Anything that is not a VerbError
// is a bug and keeps its stack.
function verb<T>(run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (e instanceof VerbError) {
      if (e.diagnostics) refuseBroken(e.message, e.diagnostics);
      fail(e.message, e.exit, e.reason);
    }
    throw e;
  }
}

// The content channel of `set`/`add`: stdin bytes, or `--in F[#src]` — a file
// the verb opens through `read`, at the moment the CLI always did, so a missing
// file is reported after the selector is resolved, not before.
function contentFrom(from: string | undefined): Content {
  if (from === undefined || from === "-") return { kind: "raw", text: readInput("-") };
  return {
    kind: "file",
    spec: from,
    read: (path) => {
      try { return readFileSync(path, "utf8"); }
      catch { throw new VerbError(`cannot read ${path}`, 1, "bad-content"); }
    },
  };
}

// `geml check <file>` — validate only: diagnostics + exit code, no document
// dump (cheap for agents). `--json` prints the diagnostics array for machines.
const MEDIA_HELP = [
  "usage: geml media <verb>",
  "",
  "  todo   <entry.geml> [--root d] [--json] [--check]",
  "                                                 待办：没产出的提示词、没配音的台词；--check：有待办时以 1 退出，",
  "                                                 入口读不了、在根外或不是 geml-media 文档时以 2 退出",
  "  report <entry.geml> --kind cast|stats [-o f]   跨文档聚合成 CSV",
  "  export <cut.geml> --to player|preview|srt|edl|otio|json [-o f]",
  "                     player=整条时间线合成一个能播的面（不编码，双击就看）· preview=一刀一个小播放器",
  "  build  <cut.geml> --out <file.mp4> [--burn-subs [--font 'Microsoft YaHei']]",
  "                                                 ffmpeg 出片；字幕默认另出 .srt，--burn-subs 才烧进画面",
  "  lay    <cut.geml> --over '#c03' [--gap 0.2]    按配音时长给出 offset/dur 的初值",
  "  compose <script.geml#comp> --out <file.png> [--log <library.geml> [--as '#id']]",
  "                                                 ffmpeg 把一个 media-comp 的层合成一张图；--log 才登记素材与记录",
  "  log    <library.geml> --output '#id' --model m --mode x [--prompt ref] [--input ref]… [--seed n] [--params json]",
  "  import <file|dir> --into <目标文档>           按后缀分派：",
  "           .json            生成清单 → 素材块 + 日志记录",
  "           .srt / .vtt      字幕 → 台词块（加 --cut <cut.geml> 连字幕轨片段一起）",
  "           媒体文件 / 目录  → 素材块（哈希去重，有 ffprobe 就带上时长）",
  "",
  "  --root <dir>  跨文档解析的根，缺省是入口文档自己的目录",
].join("\n");

// `geml media` 这一族自己的 flag 表。入口文档的定位和未知 flag 的拒绝都从这**一张**
// 表来：各写各的一份，正是「schema 提供了一个值、检查却不认」那一类 bug 的温床。
const MEDIA_FLAGS: FlagTable = {
  bool: ["--burn-subs", "--check", "--json"],
  valued: [
    "--as", "--cut", "--font", "--fontsdir", "--gap", "--input", "--into", "--kind", "--log", "--mode",
    "--model", "-o", "--out", "--output", "--over", "--params", "--prefix", "--prompt", "--root",
    "--seed", "--speaker", "--to", "--track",
  ],
};

/**
 * 入口文档：第一个既不是 flag、也不是某个 flag 的值的位置参数。
 *
 * 以前这里挑的是「第一个不以 `-` 开头、且不等于 --root/-o/--into 三者之值的参数」。
 * 别的带值 flag 全在射程内：`geml media export --to json` 于是把 `json` 当成了入口
 * 文档，读不到、什么都不输出、退出 0 —— 该拒绝的时候静默成功。按值比较还会误伤：
 * 一个恰好与某个 flag 值同名的文件会被当成那个值跳过。
 *
 * 改成按位置扫：遇到带值的 flag 就连它的值一起跳过，`--name=value` 自带值不跳。
 */
function mediaEntry(rest: string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    if (!a.startsWith("-")) return a;
    const eq = a.indexOf("=");
    const name = eq > 1 ? a.slice(0, eq) : a;
    if (eq < 0 && MEDIA_FLAGS.valued.includes(name)) i++;
  }
  return undefined;
}

/** 在 PATH 上找一个可执行程序；找不到返回 null（可选依赖，缺了降级）。 */
function whichBin(bin: string): string | null {
  const win = process.platform === "win32";
  const exts = win ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of (process.env["PATH"] ?? "").split(win ? ";" : ":")) {
    if (dir === "") continue;
    for (const e of exts) {
      const p = join(dir, bin + e);
      try { if (statSync(p).isFile()) return p; } catch { /* 下一个 */ }
    }
  }
  return null;
}

/** ffprobe 读时长。可选依赖：没装就不写 duration=，不猜。 */
function probeDuration(abs: string): number | undefined {
  const ff = whichBin("ffprobe");
  if (ff === null) return undefined;
  const r = spawnSync(ff, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", abs], { encoding: "utf8" });
  if (r.status !== 0) return undefined;
  const n = Number((r.stdout ?? "").trim());
  return Number.isFinite(n) ? n : undefined;
}

/** 目录里认得出的媒体文件，深度优先、按名排序，跳过隐藏目录与 node_modules。 */
function mediaFilesUnder(dir: string, out: string[]): void {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) mediaFilesUnder(p, out);
    else if (importKindOf(e.name) === "asset") out.push(p);
  }
}

// 媒体计划交给 ffmpeg 的每个 `-i file:<路径>` 都必须是媒体根目录里的普通文件，链接按实际
// 指向判断（规范 §9.4）：这些路径来自文档。换成核对过的实际路径再交出去，核对和打开之间
// 不留一个可以换掉链接的空当。
function confineInputs(args: string[], root: string): void {
  for (let k = 0; k + 1 < args.length; k++) {
    if (args[k] !== "-i" || !args[k + 1]!.startsWith("file:")) continue;
    const rel = args[k + 1]!.slice("file:".length);
    const real = confinedFile(root, rel);
    if (real === null) fail(`素材 \`${rel}\` 不是媒体根目录里的文件，不交给 ffmpeg`);
    args[k + 1] = "file:" + real;
  }
}

/**
 * 往素材库追加记录的三处 —— log、import 清单、compose --log —— 都要一个收了栏的
 * `.gen-log` 块。缺了就在动手之前一行拒绝：compose 在跑 ffmpeg 之前，import 在建素材块
 * 之前。以前是 appendLog 的 Error 带着堆栈甩出来，compose 那时产出已经写在盘上、没登记。
 */
function needGenLog(source: string, shown: string): void {
  const span = genLogSpan(source);
  if (typeof span === "string") {
    fail(shown + "：" + span + "。先在里面加一个空的：\n  === data {#gen-log .gen-log format=jsonl}\n  ===");
  }
}

/**
 * 为什么 `todo --check` 不能照入口去数：它是流程的闸，读不到的入口数出零件待办、
 * 以 0 退出 —— 拼错一个字母就过了闸。所以入口读不了、在 --root 之外、或不是
 * geml-media 文档（meta 的 profile 没有声明它），都说清楚并以 2 退出；目录要在根里，
 * 下面至少有一份 geml-media 文档（别的 .geml 不挡路）。没有问题返回 undefined。
 */
function todoSeedProblem(shown: string, rel: string, root: string, isDir: boolean, seeds: string | string[], io: ProfileIO): string | undefined {
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return `${shown} 在 --root ${root} 之外`;
  const declaresMedia = (src: string): boolean => declaredVocabularies(metaOf(src)).includes("geml-media/v1");
  if (isDir) {
    const found = (Array.isArray(seeds) ? seeds : [seeds]).some((seed) => { const src = io.readDoc(seed); return src !== null && declaresMedia(src); });
    return found ? undefined : `目录 ${shown} 下没有 geml-media 文档`;
  }
  const src = io.readDoc(rel);
  if (src === null) return `${shown} 读不了：不存在、不是文件，或链接到 --root ${root} 之外`;
  return declaresMedia(src) ? undefined : `${shown} 不是 geml-media 文档：它的 meta 没有声明 profile = "geml-media/v1"`;
}

function mediaRootOf(file: string, root: string | undefined): { root: string; rel: string } {
  const r = root ?? dirname(resolvePath(file));
  return { root: r, rel: relative(r, resolvePath(file)).split(sep).join("/") };
}

// `geml media …` —— 这份 profile 自己的动词（spec/profiles/geml-media §6）。七个，
// 不是十四个：check 并进了核心 `geml check`（文档自己在 meta 里声明了 profile，不该
// 再要求调用者换命令名），prompt 并进了 `get --resolved` 的位置，stale 是 check 的一个
// 过滤，预览与出片分家（依赖、失败模式、产物类型全不同），cast/stats 合成 report。
function runMedia(args: string[]): void {
  const verb = args[0];
  if (verb === undefined) fail(MEDIA_HELP);
  if (verb === "--help" || verb === "-h") { console.log(MEDIA_HELP); return; }
  const rest = args.slice(1);
  // `geml media <verb> --help` 也是求助，不是用法错误：帮助进 stdout，退出 0。
  if (rest.includes("--help") || rest.includes("-h")) { console.log(MEDIA_HELP); return; }
  rejectUnknownFlags("media", rest, MEDIA_FLAGS);
  // `--to=json` 这类等号写法：flag() 只认空格分隔的那一种，读不到就当成"没给"——
  // 于是 --to 悄悄退回默认值、--out 悄悄变成写标准输出。读不了就明说，不要读成别的。
  // 布尔旗标同理：`--json=yes` 从来不是 `--json`，以前照样当"没给"，悄悄输出给人看的文本。
  for (const a of rest) {
    const eq = a.startsWith("-") ? a.indexOf("=") : -1;
    if (eq > 1 && MEDIA_FLAGS.valued.includes(a.slice(0, eq))) {
      fail(`${a.slice(0, eq)} 的值要另起一个参数：写成 ${a.slice(0, eq)} ${a.slice(eq + 1)}`);
    }
    if (eq > 1 && MEDIA_FLAGS.bool.includes(a.slice(0, eq))) {
      fail(`${a.slice(0, eq)} 不带值：写成 ${a.slice(0, eq)}`);
    }
  }
  // --check 只属于 todo：别的动词收下它却不照做，就是「该拒绝的时候静默成功」。
  if (verb !== "todo" && rest.includes("--check")) fail("--check 只给 todo 用：有待办时以 1 退出");
  const root = flag(rest, "--root");
  const out = flag(rest, "-o") ?? flag(rest, "--out");
  const into = flag(rest, "--into");
  const entryArg = mediaEntry(rest);
  if (entryArg === undefined) fail(MEDIA_HELP);
  // compose 的入口带块 id（`script.geml#s05-comp`）；别的动词不带，带了也只拿文件那一半。
  const hashAt = entryArg.indexOf("#");
  const file = hashAt < 0 ? entryArg : entryArg.slice(0, hashAt);
  const entryId = hashAt < 0 ? undefined : entryArg.slice(hashAt + 1);
  const { root: mr, rel } = mediaRootOf(file, root);
  const io = profileIoFor(mr);
  // 项目级的动词收一个目录：引用是有方向的，从剧本出发看不见素材库的日志。
  const isDir = ((): boolean => { try { return statSync(resolvePath(file)).isDirectory(); } catch { return false; } })();
  const seeds = ((): string | string[] => {
    if (!isDir) return rel;
    const found: string[] = [];
    gemlFilesUnder(resolvePath(file), found, true);
    return found.map((p) => relative(mr, p).split(sep).join("/"));
  })();
  const emit = (text: string): void => {
    if (out === undefined) process.stdout.write(text);
    else { writeFileSync(resolvePath(mr, out), text, "utf8"); console.error("wrote " + out); }
  };

  if (verb === "todo") {
    if (rest.includes("--check")) {
      const problem = todoSeedProblem(entryArg, rel, mr, isDir, seeds, io);
      if (problem !== undefined) fail("todo --check：" + problem);
    }
    const items = mediaTodo(seeds, io);
    // --check：清单照常打印，有待办时以 1 退出，和 `geml check` 有错误时一样 —— 流程的命令信号读的就是这个退出码。
    const failing = rest.includes("--check") && items.length > 0;
    if (rest.includes("--json")) { console.log(JSON.stringify(items, null, 2)); if (failing) process.exit(1); return; }
    if (items.length === 0) { console.error("todo: 没有待办"); return; }
    const word = { voice: "配音", composite: "合成", generate: "生成" };
    for (const it of items) console.log(word[it.kind] + "  " + it.address + "  (" + it.mode + ")");
    if (failing) process.exit(1);
    return;
  }
  if (verb === "report") {
    const kind = flag(rest, "--kind") ?? "stats";
    if (kind !== "cast" && kind !== "stats") fail("--kind 只能是 cast 或 stats");
    emit(mediaReport(seeds, kind, io));
    return;
  }
  if (verb === "export") {
    const to = flag(rest, "--to") ?? "preview";
    if (!["preview", "player", "srt", "edl", "otio", "json"].includes(to)) fail("--to 只能是 preview | player | srt | edl | otio | json");
    emit(exportTimeline(rel, to as ExportFormat, io));
    return;
  }
  if (verb === "lay") {
    const over = flag(rest, "--over");
    if (over === undefined) fail("lay 需要 --over 指出锚在哪个主轨片段上");
    const gap = Number(flag(rest, "--gap") ?? "0.2");
    console.log(JSON.stringify(mediaLay(rel, over, io, Number.isFinite(gap) ? gap : 0.2), null, 2));
    return;
  }
  if (verb === "build") {
    if (out === undefined) fail("build 需要 --out <file.mp4>");
    const outAbs = resolvePath(mr, out);
    const srtPath = outAbs.replace(/\.[^.]+$/, "") + ".srt";
    const srtRel = relative(mr, srtPath).split(sep).join("/");
    // 烧字幕是**交付**时的选择，不是剪辑的属性：默认另出 srt（谁都能关掉），
    // --burn-subs 才把它烧进像素（烧了就再也拆不开）。
    const burning = rest.includes("--burn-subs");
    const font = flag(rest, "--font") ?? (process.platform === "win32" ? "Microsoft YaHei" : "sans-serif");
    // fontsdir 默认不给：这个 ffmpeg 构建的 filtergraph 解析器吃不下带盘符的路径
    // （ 和加引号都报 No option name），libass 走系统字体表即可。
    const fontsdir = flag(rest, "--fontsdir");
    const plan = buildPlan(rel, outAbs, io, burning
      ? { burn: { file: srtRel, fontsdir, style: "FontName=" + font + ",FontSize=18,Outline=1,Shadow=0,MarginV=40" } }
      : {});
    for (const n of plan.notes) console.error("note: " + n);
    if (plan.srt !== null) {
      writeFileSync(srtPath, plan.srt, "utf8");
      console.error("wrote " + basename(srtPath)
        + (burning ? "（同时烧进画面，--burn-subs）" : "（字幕另出，不烧进画面；要烧加 --burn-subs）"));
    } else if (burning) {
      console.error("note: 这条时间线没有字幕轨，--burn-subs 没有东西可烧");
    }
    confineInputs(plan.args, mr);
    const ff = whichBin("ffmpeg");
    if (ff === null) {
      console.error("ffmpeg 不在 PATH 上；下面是本该跑的命令，装好后可直接执行：");
      console.log(["ffmpeg", ...plan.args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" "));
      return;
    }
    const r = spawnSync(ff, plan.args, { cwd: mr, encoding: "utf8" });
    if (r.status !== 0) fail("ffmpeg 失败（exit " + String(r.status ?? "?") + "）：\n" + (r.stderr ?? "").split("\n").slice(-12).join("\n"), 1);
    console.error("wrote " + out + "  ·  " + plan.duration.toFixed(2) + "s");
    return;
  }
  if (verb === "compose") {
    if (entryId === undefined) fail("compose 的入口要带块 id：写成 script.geml#s05-comp");
    if (out === undefined) fail("compose 需要 --out <file.png>");
    const outAbs = resolvePath(mr, out);
    const outRel = relative(mr, outAbs).split(sep).join("/");
    const compRef = rel + "#" + entryId;
    const plan = composePlan(compRef, outAbs, io);
    for (const n of plan.notes) console.error("note: " + n);
    // 连接引不到点就是文档坏了：拒绝，不悄悄把那一层放到 (0,0) 再登记一条看似正常的记录。
    if (plan.broken.length > 0) fail("compose 拒绝：连接 " + plan.broken.join("、") + " 引不到层或点（立绘重出后点要重标）；先 geml check " + rel);
    if (plan.args.length === 0) fail("compose 没有可执行的命令：" + plan.notes.join("；"));
    const logTarget = flag(rest, "--log");
    if (logTarget !== undefined) needGenLog(readInput(resolvePath(mr, logTarget)), logTarget);
    confineInputs(plan.args, mr);
    const ff = whichBin("ffmpeg");
    if (ff === null) {
      console.error("ffmpeg 不在 PATH 上；下面是本该跑的命令，装好后可直接执行：");
      console.log(["ffmpeg", ...plan.args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" "));
      if (logTarget !== undefined) fail("--log 没有产出可登记：ffmpeg 没跑，" + outRel + " 不存在", 1);
      return;
    }
    const r = spawnSync(ff, plan.args, { cwd: mr, encoding: "utf8" });
    if (r.status !== 0) fail("ffmpeg 失败（exit " + String(r.status ?? "?") + "）：\n" + (r.stderr ?? "").split("\n").slice(-12).join("\n"), 1);
    console.error("wrote " + outRel);
    if (logTarget === undefined) return;
    // --log：登记产出素材（没有就新建，有就只换哈希）并追加一条 composite 记录。
    // inputs 的唯一正确来源是 comp 块本身，让 agent 再手抄一遍等于制造漏记（设计记录 §16.3）。
    const libAbs = resolvePath(mr, logTarget);
    const libDir = dirname(libAbs);
    const id = (flag(rest, "--as") ?? idFromFile(outRel)).replace(/^#/, "");
    const sha = io.hashFile(outRel);
    if (sha === null) fail("产出 " + outRel + " 读不到，不登记", 1);
    let text = readFileSync(libAbs, "utf8");
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    if (idsTaken(text, [id]).length === 0) {
      const src = relative(libDir, outAbs).split(sep).join("/");
      const block = ("=== media-asset {#" + id + " src=" + src + " sha256=" + sha + " kind=image origin=generated role=first-frame}\n===\n\n").replace(/\n/g, nl);
      text = text.replace(/(={3,}\s+data\s*\{[^}]*\.gen-log)/, block + "$1");   // 有没有日志块，跑 ffmpeg 前就查过了
    }
    // 引用从素材库出发写：同一份文档就是 `#id`，别的文档带相对路径。
    const refFrom = (key: string): string => {
      const h = key.indexOf("#");
      const docAbs = resolvePath(mr, key.slice(0, h));
      if (docAbs === libAbs) return key.slice(h);
      return relative(libDir, docAbs).split(sep).join("/") + key.slice(h);
    };
    const promptText = promptTextOf(compRef, "", io);
    const rec: Record<string, unknown> = {
      output: "#" + id, "output-sha256": sha, model: "ffmpeg-overlay", mode: "composite",
      prompt: refFrom(compRef), at: new Date().toISOString(),
    };
    if (promptText !== null) rec["prompt-sha256"] = io.hashText(promptText);
    rec["inputs"] = plan.layers.map((l) => (l.sha256 === undefined ? { ref: refFrom(l.ref) } : { ref: refFrom(l.ref), sha256: l.sha256 }));
    writeFileSync(libAbs, appendLog(text, rec, { id, sha256: sha }), "utf8");
    console.error("logged #" + id + " → " + logTarget);
    return;
  }
  if (verb === "log") {
    const outputId = flag(rest, "--output");
    const model = flag(rest, "--model");
    const mode = flag(rest, "--mode");
    if (outputId === undefined || model === undefined || mode === undefined) fail("log 需要 --output --model --mode");
    const rec: Record<string, unknown> = { output: outputId, model, mode, at: new Date().toISOString() };
    const proj = loadProject(rel, io);
    const hit = proj.assets.get(rel + "#" + outputId.replace(/^#/, ""));
    let assetSha: { id: string; sha256: string } | undefined;
    if (hit !== undefined) {
      const p2 = String(hit.b.attrs["src"] ?? "");
      const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      const h = io.hashFile(dir === "" ? p2 : dir + "/" + p2);
      // log 同时更新素材块的 sha256 —— 只追加记录会让库里继续声称一个文件已经没有的
      // 哈希，下一次 check 就是 media-hash-mismatch（第一个真实用例挖出的缺口）。
      if (h !== null) { rec["output-sha256"] = h; assetSha = { id: outputId.replace(/^#/, ""), sha256: h }; }
    }
    const promptRef = flag(rest, "--prompt");
    if (promptRef !== undefined) {
      rec["prompt"] = promptRef;
      const t = promptTextOf(promptRef, rel, io);
      if (t !== null) rec["prompt-sha256"] = io.hashText(t);
    }
    const inputs: { ref: string; sha256?: string }[] = [];
    for (let i = 0; i < rest.length; i++) if (rest[i] === "--input" && rest[i + 1] !== undefined) inputs.push({ ref: rest[i + 1] as string });
    if (inputs.length > 0) {
      rec["inputs"] = inputs.map((x) => {
        const b = proj.block(x.ref, rel);
        const h = b === null ? "" : String(b.b.attrs["sha256"] ?? "");
        return h === "" ? x : { ref: x.ref, sha256: h };
      });
    }
    const seed = flag(rest, "--seed");
    if (seed !== undefined) rec["seed"] = Number(seed);
    // 开放 map 本来就是 JSON；`k=v` 装不下嵌套（抠像的键色、容差，写实风合成器的一串参数）。
    const params = flag(rest, "--params");
    if (params !== undefined) {
      try { rec["params"] = JSON.parse(params) as unknown; } catch { fail("--params 要是一段 JSON（开放 map），读不成：" + params); }
    }
    const libText = readInput(file);
    needGenLog(libText, file);
    writeFileSync(resolvePath(file), appendLog(libText, rec, assetSha), "utf8");
    console.error("logged " + outputId + " → " + file);
    return;
  }
  if (verb === "import") {
    // 后缀说了算：调用者手上有什么就给什么，不必先回答"这是什么格式"。
    const kind = isDir ? "asset" : importKindOf(file);
    if (kind === "timeline") {
      fail("import 不接 " + basename(file) + "：剪辑软件的时间线回写（OTIO / FCPXML / EDL）是设计稿 §13 的待讨论项，"
        + "v1 只往外导（geml media export --to otio），不往回读 —— 回读要能把别人改过的时间安全地并回锚定模型，那是另一件事。");
    }
    if (kind === "unknown") {
      fail("认不出 " + basename(file) + " 是什么。import 按后缀分派：.json = 生成清单，.srt/.vtt = 字幕，媒体文件或目录 = 素材。");
    }
    if (into === undefined) fail("import 需要 --into <目标文档>");
    const target = mediaRootOf(into, root);
    const io2 = profileIoFor(target.root);
    const targetAbs = resolvePath(target.root, target.rel);
    let text = readFileSync(targetAbs, "utf8");
    const nl = text.includes("\r\n") ? "\r\n" : "\n";
    // 新块插在日志块前面（素材库），没有日志块就接在文末（剧本、时间线）。
    const put = (blocks: string): void => {
      const b = blocks.replace(/\n/g, nl);
      if (/={3,}\s+data\s*\{[^}]*\.gen-log/.test(text)) text = text.replace(/(={3,}\s+data\s*\{[^}]*\.gen-log)/, b + "$1");
      else text = text.replace(/\s*$/, nl) + nl + b;
    };
    // id 撞了就停。import 是往别人的文档里写，覆盖一个已有的块比少导一次严重得多。
    const guard = (inText: string, ids: string[]): void => {
      const dup = idsTaken(inText, ids);
      if (dup.length > 0) fail("目标文档里已经有这些 id：" + dup.join(" ") + "  （换个 --prefix 再来，不覆盖已有的块）");
    };

    if (kind === "manifest") {
      const items = JSON.parse(readInput(file)) as ManifestItem[];
      const plan = importPlan(target.rel, items, io2);
      for (const n of plan.notes) console.error("note: " + n);
      if (plan.records.length > 0) needGenLog(text, into);
      guard(text, plan.newAssets.map((a) => a.id));
      for (const a of plan.newAssets) {
        put("=== media-asset {#" + a.id + " src=" + a.src + " sha256=" + a.sha256 + " kind=" + a.kind + " origin=generated}\n===\n\n");
      }
      for (const r of plan.records) text = appendLog(text, r);
      writeFileSync(targetAbs, text, "utf8");
      console.error("imported " + String(plan.records.length) + " 条记录，新建 " + String(plan.newAssets.length) + " 个素材块 → " + into);
      return;
    }

    if (kind === "subtitles") {
      const cutArg = flag(rest, "--cut");
      const prefix = flag(rest, "--prefix") ?? "l";
      const trackName = flag(rest, "--track") ?? "subtitle";
      const cut = cutArg === undefined ? null : mediaRootOf(cutArg, root);
      if (cut !== null && resolvePath(cut.root) !== resolvePath(target.root)) {
        fail("--cut 与 --into 落在两个根下；用 --root 指一个共同的根");
      }
      const cutAbs = cut === null ? null : resolvePath(cut.root, cut.rel);
      // 台词块写进 --into，字幕片段的 src= 要从 cut 出发指回去；同一份文档时就是裸 #id。
      const srcDoc = cutAbs === null || cutAbs === targetAbs ? ""
        : relative(dirname(cutAbs), targetAbs).split(sep).join("/");
      const sub = importSubtitles(readInput(file),
        { idPrefix: prefix, srcDoc, cutEntry: cut === null ? null : cut.rel, track: trackName, speaker: flag(rest, "--speaker") }, io2);
      for (const n of sub.notes) console.error("note: " + n);
      if (sub.lines === "") fail("没有可导入的台词");
      const lineIds = sub.ids.filter((x) => !x.startsWith("sub-"));
      guard(text, lineIds);
      put(sub.lines);
      writeFileSync(targetAbs, text, "utf8");
      console.error("imported " + String(lineIds.length) + " 条台词 → " + into);
      if (sub.clips === null || cutAbs === null) return;
      let ct = readFileSync(cutAbs, "utf8");           // 与 --into 同一份时，这里读到的是刚写完的
      const cnl = ct.includes("\r\n") ? "\r\n" : "\n";
      guard(ct, sub.ids.filter((x) => x.startsWith("sub-")));
      const declared = /^\s*tracks\s*=\s*"([^"]*)"/m.exec(ct);
      const names = declared === null ? [] : (declared[1] as string).split(/\s+/).map((t) => t.split(":")[0]);
      if (!names.includes(trackName)) {
        console.error("note: cut 的 meta 里没声明 " + trackName + " 轨，补一条 " + trackName + ":prose 进 tracks=，否则 check 会报未声明的轨");
      }
      ct = ct.replace(/\s*$/, cnl) + cnl + sub.clips.replace(/\n/g, cnl);
      writeFileSync(cutAbs, ct, "utf8");
      console.error("imported " + String(sub.ids.length - lineIds.length) + " 个字幕片段 → " + cutArg);
      return;
    }

    // kind === "asset"：一个文件或一整个目录。哈希去重与清单导入同一条规则。
    const files: string[] = [];
    if (isDir) mediaFilesUnder(resolvePath(file), files); else files.push(resolvePath(file));
    if (files.length === 0) fail("目录里没有认得出的媒体文件");
    const proj = loadProject(target.rel, io2);
    const byHash = new Map<string, string>();
    for (const [key, a] of proj.assets) {
      const h = a.b.attrs["sha256"];
      if (typeof h === "string") byHash.set(h, key.slice(key.indexOf("#") + 1));
    }
    const ids: string[] = [];
    const blocks: string[] = [];
    for (const f of files) {
      const shown = relative(target.root, f).split(sep).join("/");
      const sha = io2.hashFile(shown);
      if (sha === null) { console.error("note: " + shown + " 在根之外或读不到，跳过"); continue; }
      const seen = byHash.get(sha);
      if (seen !== undefined) { console.error("note: " + shown + " 的哈希与既有的 #" + seen + " 相同，复用它而不新建"); continue; }
      const id = idFromFile(f.split(sep).join("/"));
      byHash.set(sha, id);
      ids.push(id);
      blocks.push(assetBlockFor(relative(dirname(targetAbs), f).split(sep).join("/"), id, sha, probeDuration(f)));
    }
    if (blocks.length === 0) { console.error("没有要新建的素材块"); return; }
    guard(text, ids);
    for (const b of blocks) put(b + "\n");
    writeFileSync(targetAbs, text, "utf8");
    console.error("imported " + String(blocks.length) + " 个素材块 → " + into);
    return;
  }
  fail(MEDIA_HELP);
}

function runCheck(args: string[]): void {
  const json = args.includes("--json");
  const root = flag(args, "--root");
  const file = args.find((a) => a === "-" || (!a.startsWith("-") && a !== root));
  if (!file) fail(SUBHELP.check);
  // A mistyped --root must be a usage error (exit 2), not a wall of misleading
  // "cannot resolve document" errors from a resolver confined to nothing.
  if (root !== undefined) {
    let isDir = false;
    try { isDir = statSync(root).isDirectory(); } catch { /* missing -> not a dir */ }
    if (!isDir) fail(`--root ${root} is not a directory`);
  }
  const source = readInput(file);
  const doc = verb(() => check(source, file, ctxFor(), root));
  // 文档在 `=== meta` 里声明了哪些词汇表，就多跑哪几趟它们自己的检查。挂在
  // `geml check` 上而不是每份 profile 另起一个动词 —— 要不要按某份词汇表的规则
  // 查，是文档说了算的，不该再要求调用者换命令名。范围由 --root 限定（默认这份
  // 文档自己的目录），因为这类检查是跨文档的。
  const profileRoot = root ?? dirname(resolvePath(file === "-" ? "." : file));
  let profileDiags: ProfileDiagnostic[] = [];
  if (file !== "-") {
    const rel = relative(profileRoot, resolvePath(file)).split(sep).join("/");
    const io = profileIoFor(profileRoot);
    for (const name of declaredVocabularies(metaOf(source))) {
      const run = PROFILE_CHECKS[name];
      if (run === undefined) continue;
      profileDiags = profileDiags.concat(verb(() => run(rel, io)));
    }
  }
  profileDiags = applySeverity(profileDiags, args);
  const only = flag(args, "--only");
  const shown = only === undefined ? profileDiags : profileDiags.filter((d) => globMatch(only, d.code));
  if (json) {
    console.log(JSON.stringify(shown.length === 0 ? doc.diagnostics : { core: doc.diagnostics, profile: shown }, null, 2));
  } else {
    for (const d of doc.diagnostics) console.error(`${d.severity}: ${d.message} (line ${d.line})`);
    rootHint(doc.diagnostics, root);
    // profile 的诊断按**地址**报，不按行号：它们跨文档，没有单一行号可言。
    for (const d of shown) console.error(`${d.severity}: ${d.code}: ${d.message} (${d.doc}${d.id === undefined ? "" : "#" + d.id})`);
    const all = [...doc.diagnostics, ...shown];
    const errs = all.filter((d) => d.severity === "error").length;
    const warns = all.filter((d) => d.severity === "warning").length;
    const infos = all.filter((d) => d.severity === "info").length;
    const parts = [errs ? `${errs} error(s)` : "", warns ? `${warns} warning(s)` : "", infos ? `${infos} info` : ""].filter(Boolean);
    console.error(parts.length ? parts.join(", ") : "ok: no diagnostics");
    // A note linking across its vault reads as "no such note" when the base is
    // a subfolder of it. Say where the vault is; the base is the user's to move.
    if (file !== "-" && doc.diagnostics.some((d) => d.code === "markdown-unresolved-wikilink")) {
      const vault = obsidianVaultAbove(file, root);
      if (vault !== null) {
        const shown = relative(process.cwd(), vault) || ".";
        const arg = /\s/.test(shown) ? `"${shown}"` : shown;
        console.error(`note: ${file} is in the Obsidian vault at ${shown}; --root ${arg} resolves [[links]] across it`);
      }
    }
  }
  if ([...doc.diagnostics, ...shown].some((d) => d.severity === "error")) process.exit(1);
}

/**
 * `--severity <code>=<level>`，可重复。只对 **profile** 的码成立：核心的码与级别
 * 由附录 A 规定，而那是规范性的——「处理器必须以本附录指派的代码与严重级别报告
 * 诊断」，一个改核心级别的开关会让本程序不合规。
 *
 * 可以升也可以降，但**降不到静默**：最低是 info。「我知道这批素材没 license，
 * 别拦我」是真实需求，而「让它彻底消失」是 `--only` 的事——两者的区别是，降级
 * 之后那条诊断仍然出现在输出和 --json 里，只是不再决定退出码。
 */
function applySeverity(diags: ProfileDiagnostic[], args: string[]): ProfileDiagnostic[] {
  const overrides = new Map<string, ProfileDiagnostic["severity"]>();
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--severity") continue;
    const spec = args[i + 1];
    if (spec === undefined) fail("--severity needs <code>=<error|warning|info>", 2);
    const eq = spec.lastIndexOf("=");
    if (eq <= 0) fail(`--severity: expected <code>=<level>, got \`${spec}\``, 2);
    const code = spec.slice(0, eq), level = spec.slice(eq + 1);
    if (level !== "error" && level !== "warning" && level !== "info") {
      fail(`--severity ${code}: level must be error, warning or info (info is the floor — use --only to hide)`, 2);
    }
    if (!knownProfileCode(code)) {
      fail(`--severity: \`${code}\` is not a code any declared vocabulary defines; core severities are fixed by Appendix A`, 2);
    }
    overrides.set(code, level);
  }
  if (overrides.size === 0) return diags;
  return diags.map((d) => (overrides.has(d.code) ? { ...d, severity: overrides.get(d.code)! } : d));
}

/** `*` 通配的前缀/后缀匹配，够 `--only 'media-stale-*'` 用，不引入正则的坑。 */
function globMatch(pattern: string, code: string): boolean {
  const parts = pattern.split("*").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join(".*")}$`).test(code);
}

// Subcommand, file and revision, read positionally around the options —
// `--history <path>` and `-m <msg>` may sit anywhere, and the old args[0..2]
// indexing read `--history` itself as the file.
//
// The generic `positionals()` cannot be reused: it drops every `-`-leading token,
// and a revision selector `-N` LOOKS exactly like a flag. That is the whole point
// of the first column `history get` prints, so `-N` is admitted and every other
// `-`-leading token is treated as an option.
function historyPositionals(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--history" || a === "-m" || a === "--message") { i++; continue; } // flag AND its value
    if (a.startsWith("-") && !/^-\d+$/.test(a)) continue;                        // --json, --force, …
    out.push(a);
  }
  return out;
}

function runHistory(args: string[]): void {
  const [sub, file, rev, ...extra] = historyPositionals(args);
  if (!sub || !file) fail(SUBHELP.history);
  const historyPath = flag(args, "--history") ?? historyPathFor(file);
  const json = args.includes("--json");

  try {
    if (sub === "save") {
      // design §3.1/§9-Q4: `--author` and `--at` were withdrawn from the CLI (nothing
      // outside tests ever passed either). Refusing beats ignoring for the same
      // reason the retired verbs above refuse: a silently dropped `--author
      // alice` discards precisely the value the caller went out of their way to
      // type. Both stay on the library API (save({ author, at })).
      for (const gone of ["--author", "--at"]) {
        if (args.some((a) => a === gone || a.startsWith(`${gone}=`))) {
          fail(`${gone} is no longer accepted by 'geml history save' — the only option is -m/--message. (Both remain on the library API, save({ author, at }), for embedders and for tests that pin a revision id.)`);
        }
      }
      // design §3.1: an empty save is a NO-OP. `save` is the one non-idempotent verb,
      // so an agent retrying a save it is unsure landed must not lengthen the
      // chain by a revision with no ops. `geml mcp` already gated its
      // pre-write snapshot on this exact predicate (mcp.ts snapshot()); this is
      // the same `isCurrent()`, not a second hash comparison.
      if (existsSync(historyPath) && isCurrent(historyPath, file)) {
        console.log(`already saved as ${listRevisions(historyPath)[0]!.id} (no changes)`);
        return;
      }
      const r = save({
        gemlPath: file,
        historyPath,
        summary: flag(args, "-m") ?? flag(args, "--message") ?? "",
      });
      console.log(`saved ${r.id}`);
    } else if (sub === "get") {
      // Three tiers, split by how many addresses were given — the same rule the
      // top-level `geml get` follows (design §1.2). Tier 2 takes a BLOCK
      // selector inside the revision and reuses the top-level grammar verbatim
      // (§10.1): a revision rebuilt is just a document's text, so there is no
      // new algorithm here, and the two selector namespaces cannot collide —
      // position is fixed and the lexis does not overlap (§10.2).
      if (extra.length > 1) {
        fail(`history get takes ONE revision selector and ONE block selector; got ${extra.length + 1} positionals after the file`, 2);
      }
      if (rev === undefined) {
        // Newest-first, with each row's selector in the first column (`0` for
        // the tip, then `-1`, `-2`, …) so the output is copy-paste into `get`,
        // `restore` and `revert --rev` alike.
        const revs = listRevisions(historyPath);
        if (json) {
          console.log(JSON.stringify(revs, null, 2));
        } else {
          for (const r of revs) {
            const sel = r.current ? "0" : `-${r.offset}`;
            console.log(`${sel.padEnd(7)} ${r.id}  ${r.author ?? "-"}  ${r.summary ?? ""}`.trimEnd());
          }
        }
      } else {
        // resolveContent() routes through the ONE selector grammar
        // (resolveRevision) that the list above prints — see its comment for
        // what happened the last time that was written twice.
        const { id, text } = resolveContent(historyPath, rev);
        const blockSel = extra[0];
        if (blockSel === undefined) {
          if (json) console.log(JSON.stringify({ id, text }, null, 2));
          else process.stdout.write(text);
        } else {
          // Tier 2 (§10.1). Cardinality and the flag rules are the top-level
          // ones, checked here because this tier has its own argument list.
          const headOnly = args.includes("--head");
          const bodyOnly = args.includes("--body");
          const introOnly = args.includes("--intro");
          const named = [headOnly && "--head", introOnly && "--intro", bodyOnly && "--body"].filter(Boolean) as string[];
          const part: UnitPart = headOnly ? "head" : bodyOnly ? "body" : introOnly ? "intro" : "whole";
          if (named.length > 1) fail(`${named.join(" and ")} are mutually exclusive — they name different parts of one block`, 2);
          if (json && named.length > 0) {
            fail(`--json cannot be combined with ${named[0]} — --json returns the model node, which has no sub-node for one part of a block`, 2);
          }
          const { units, all } = verb(() => selectUnits(text, file, blockSel, `revision ${id}`, ctxFor()));
          if (json) {
            // §3.2's tier table: the revision id travels with the block, so the
            // caller can tell WHICH version it is holding.
            const nodes = verb(() => units.map((u) => unitNode(text, file, u, all, ctxFor())));
            console.log(JSON.stringify({ id, block: units.length === 1 ? nodes[0] : nodes }, null, 2));
          } else {
            if (units.length > 1) reportMatches(units[0]!.type ?? "", units, ctxFor());
            for (const u of units) process.stdout.write(sliceUnit(text, u.span, part, { markdown: isMarkdownPath(file) }));
          }
        }
      }
    } else if (sub === "restore") {
      if (!rev) fail("usage: geml history restore <file.geml> <revision> [--force]");
      restore({ historyPath, gemlPath: file, revision: rev, write: true, force: args.includes("--force") });
      console.log(`restored ${file} to ${rev}`);
    } else if (sub === "verify") {
      const res = verify(historyPath, file);
      for (const e of res.errors) console.error(`error: ${e}`);
      for (const w of res.warnings) console.error(`warning: ${w}`);
      console.log(`verify: ${res.ok ? "OK" : "FAILED"} (${res.checked} revisions reconstructed & hashed)`);
      if (!res.ok) process.exit(1);
    } else {
      fail(`unknown history subcommand: ${sub}. Run 'geml --help'.`);
    }
  } catch (e) {
    fail(historyError(e, file, historyPath));
  }
}

// `geml <file.geml|-> [--to <fmt>] [--from <fmt>] [--root d] [-o out]` — the ONE transform
// entry, reached whenever the first argument is a file (or `-`) rather than a
// known subcommand. It subsumes the former render/export/fmt/convert verbs and
// the bare parse: any input format (geml | md) × any output (json | html | md |
// geml).
//
// Direction is inferred from the INPUT (`--from` overrides > extension > geml),
// and the TARGET from `--to` (default: a geml input -> json, a md input ->
// geml). `-o` only names the output path — the format's single source is `--to`.
// Diagnostics go to stderr and any error exits 1 — the render/export/fmt
// contract, now uniform across all four targets.
function runTransform(argv: string[]): void {
  const out = flag(argv, "-o") ?? flag(argv, "--out");
  const fromRaw = flag(argv, "--from");
  const toRaw = flag(argv, "--to");
  // `--to html --fragment`: body-only markup for embedding in an existing
  // layout (library parity: RenderOptions.fragment). Consumed here so it can
  // be rejected on any other target — a discarded flag is a silent lie.
  const fragIdx = argv.indexOf("--fragment");
  const fragment = fragIdx >= 0;
  if (fragment) argv.splice(fragIdx, 1);
  // Same `--root` as `check`, and for the same reason: cross-document resolution is
  // fail-closed at the document's own directory, so a reference that climbs out of
  // it needs the tree's root named. Without this the transform silently ignored the
  // flag — a document whose embeds `check --root .` validated still rendered with
  // every one of them unresolved, which reads as "transclusion does not work".
  const root = flag(argv, "--root");
  if (argv.includes("--root") && root === undefined) fail("--root needs a directory", 2);
  // Dispatch only lands here when argv[0] is `-` or carries a path character,
  // and `positionals` keeps both — so there is always a file. A guard for the
  // empty case would read as a possibility that does not exist; a caller who
  // writes `geml --to md` is told `unknown command '--to'` at the door.
  const file = positionals(argv, ["-o", "--out", "--from", "--to", "--root"])[0]!;
  // A bare `--to`/`--from` (no following value) is a mistyped flag, not a
  // silent fall-through to the default — flag() would return undefined and we
  // must not quietly ignore it.
  if (argv.includes("--from") && fromRaw === undefined) fail("--from needs a format (geml | md | json)", 2);
  if (argv.includes("--to") && toRaw === undefined) fail("--to needs a format (json | html | md | geml)", 2);

  // Input format: an explicit --from wins (for any input, file or stdin), else
  // the file extension, else GEML (covers .geml, unknown extensions, and stdin).
  let inFmt: InFmt;
  if (fromRaw !== undefined) {
    if (fromRaw !== "geml" && fromRaw !== "md" && fromRaw !== "json") {
      fail(`--from: unknown input format '${fromRaw}' (want geml | md | json)`, 2);
    }
    inFmt = fromRaw;
  } else if (/\.(md|markdown)$/i.test(file)) {
    inFmt = "md";
  } else if (/\.json$/i.test(file)) {
    inFmt = "json";
  } else {
    inFmt = "geml";
  }

  // Output format: an explicit --to wins, else md input -> geml, geml -> json.
  let outFmt: OutFmt;
  if (toRaw !== undefined) {
    if (toRaw !== "json" && toRaw !== "html" && toRaw !== "md" && toRaw !== "geml") {
      fail(`--to: unknown output format '${toRaw}' (want json | html | md | geml)`, 2);
    }
    outFmt = toRaw;
  } else {
    outFmt = inFmt === "geml" ? "json" : "geml"; // geml->json; md/json->geml
  }
  if (fragment && outFmt !== "html") fail("--fragment only applies to --to html", 2);

  const src = readInput(file);
  const r = verb(() => transform(src, file, { inFmt, outFmt, fragment, root }, ctxFor()));
  writeOut(r.output, out);
  for (const n of r.notes) console.error(`note: ${n}`);
  // md -> geml is a direct projection: no document, no diagnostics to raise.
  if (!r.doc) return;
  for (const d of r.doc.diagnostics) console.error(`${d.severity}: ${d.message} (line ${d.line})`);
  rootHint(r.doc.diagnostics, root);
  if (r.doc.diagnostics.some((d) => d.severity === "error")) process.exit(1);
}

// A `../` reference that fails without --root most often names a file that is
// there, one directory up: resolution stops at the file's own directory unless
// --root widens it. Say so once, instead of leaving "cannot resolve" to read as
// "no such file".
function rootHint(diags: readonly { code: string; message: string }[], root: string | undefined): void {
  if (root !== undefined) return;
  if (!diags.some((d) => d.code === "unresolvable-document" && /`\.\.\//.test(d.message))) return;
  console.error("note: a ../ reference resolves only inside the file's own directory; --root <dir> widens it (e.g. --root .)");
}

// Write to `-o out` (with a `wrote` note on stderr) or to stdout.
function writeOut(text: string, out: string | undefined): void {
  if (out) { writeFileSync(out, text); console.error(`wrote ${out}`); }
  else process.stdout.write(text);
}

// Output-target rule shared by the MUTATION verbs (set, and — soon — add,
// delete, rename, revert): a real file input with no `-o` is edited IN PLACE
// (it's the obvious target, and it's what lets an agent chain edits without
// re-reading a path back out of stdout); stdin (`file === "-"`) has no such
// target, so it falls back to stdout. `-o` always wins when given: `-o -`
// explicitly requests stdout (even for a file input), `-o <path>` writes
// there. Every write announces itself with `wrote <path>` on stderr; stdout
// stays reserved for the document bytes so it's still pipeable. A `note` rides
// on the `wrote` line, or stands alone on stderr when the bytes go to stdout.
function resolveOutTarget(file: string, oFlag: string | undefined): { write(text: string, note?: string): void } {
  const toFile = (path: string) => ({
    write(text: string, note?: string) {
      writeFileSync(path, text);
      console.error(note ? `wrote ${path} — ${note}` : `wrote ${path}`);
    },
  });
  const toStdout = {
    write(text: string, note?: string) {
      process.stdout.write(text);
      if (note) console.error(note);
    },
  };
  if (oFlag === "-") return toStdout;
  if (oFlag !== undefined) return toFile(oFlag);
  if (file === "-") return toStdout;
  return toFile(file);
}

// The size line on stderr: how much of the file a `get` or `set` touched, so
// what addressing saves is visible on the first call. UTF-8 bytes, what a file
// weighs on disk and in a context window, not characters.
function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function readNote(output: string, source: string): string {
  const got = Buffer.byteLength(output);
  const all = Buffer.byteLength(source);
  const pct = got === 0 ? "0%" : got / all < 0.01 ? "<1%" : `${Math.round((got / all) * 100)}%`;
  return `read ${fmtBytes(got)} of ${fmtBytes(all)} (${pct})`;
}

// A write changed only the window between the longest common prefix and suffix
// of the two texts; every byte outside it is identical to the file before.
function writeNote(before: string, after: string): string {
  const max = Math.min(before.length, after.length);
  let p = 0;
  while (p < max && before.charCodeAt(p) === after.charCodeAt(p)) p++;
  let s = 0;
  while (s < max - p && before.charCodeAt(before.length - 1 - s) === after.charCodeAt(after.length - 1 - s)) s++;
  const untouched = Buffer.byteLength(before.slice(0, p)) + Buffer.byteLength(before.slice(before.length - s));
  const changed = Buffer.byteLength(after.slice(p, after.length - s));
  return `${fmtBytes(changed)} changed, ${fmtBytes(untouched)} of ${fmtBytes(Buffer.byteLength(before))} untouched`;
}

// Positional args (a file, an id) are the non-flag tokens that aren't the value
// of a value-taking flag. `-` (stdin) is a positional, not a flag. An id may be
// written `#id` or `id`; a leading `-` never begins an id, so this stays
// unambiguous. `valued` lists the flags that consume the following token.
function positionals(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valued.includes(a)) { i++; continue; } // skip the flag *and* its value
    if (a === "-") { out.push(a); continue; }
    if (a.startsWith("-")) continue;           // a bare flag (e.g. --json)
    out.push(a);
  }
  return out;
}

// `geml list <file>` — the same listing `get` prints with no selector, under
// the name the MCP surface has always used for it (`geml_list`). One operation
// had two names across two surfaces; this makes the CLI agree with the tool
// descriptions agents are already reading. `get <file>` keeps working.
function runList(args: string[]): void {
  const [file, extra] = positionals(args, ["--root", "--within"]);
  useRoot(args);
  if (!file) fail(SUBHELP.list);
  // `list` IS the empty filter, so a selector here means the caller wanted
  // `get`. Naming the command they meant beats ignoring the argument.
  if (extra !== undefined) {
    fail(`\`list\` takes no selector — it lists every block. To read one: \`geml get ${file} '${extra}'\``, 2);
  }
  process.stdout.write(verb(() => list(readInput(file), file, args.includes("--json"), ctxFor(), flag(args, "--within"))));
}

// `geml find <pattern> [path…]` — search block CONTENT, print ADDRESSES.
//
// This is the half of the workflow that had no verb. `geml list` says what is
// addressable and `geml get` reads one block, but "which block mentions X" fell
// back to `grep -n`, which answers in line numbers — and a line number stops
// being true the moment anything above it changes. `codemap find` already
// resolves a substring to `doc#id` for symbols; this is the same move for prose.
function runFind(args: string[]): void {
  // `--root` is declared here, and ignored, so that it cannot be mistaken for
  // one more path to search: `find` resolves no cross-document references, and
  // swallowing the directory as a search path widens what a caller narrowed.
  // After `--` every argument is an operand, taken verbatim: that is how a
  // pattern (or a path) that starts with `-` gets in.
  const opts = optionArgs("find", args);
  const pos = [...positionals(opts, ["--root", "--within"]), ...args.slice(opts.length + 1)];
  const pattern = pos[0];
  if (pattern === undefined) fail(SUBHELP.find);
  const sensitive = opts.includes("--case");
  const withLine = opts.includes("--head");
  const json = opts.includes("--json");
  const within = flag(opts, "--within");

  const files: string[] = [];
  const named = pos.slice(1);
  for (const p of named.length ? named : ["."]) gemlFilesUnder(p, files, named.length > 0);

  const hits: FindHit[] = [];
  for (const f of files) {
    let source: string;
    // An unreadable file mid-walk must not abort the search — report nothing
    // for it and keep going, the way every search tool behaves.
    try { source = readFileSync(f, "utf8"); } catch { continue; }
    hits.push(...verb(() => findInSource(source, f, pattern, { sensitive, withLine, ...(within === undefined ? {} : { within: { selector: within, ctx: ctxFor() } }) })));
  }

  if (json) console.log(JSON.stringify(hits, null, 2));
  else if (hits.length) console.log(formatFindRows(hits, withLine));
  // Exit 1 on no match, like grep: it makes `if geml find …; then` mean what a
  // shell author expects. An empty `--json` array still prints, so a JSON
  // consumer sees `[]` rather than nothing.
  if (!hits.length) process.exit(1);
}

// `geml get <file.geml|-> [<selector>] [--head|--body|--intro] [--json] [--view]`
// — read the document's addressable structure, or one/several blocks out of it.
//
// The selector is a FILTER (§2 of the get/set selector design): no selector
// LISTS every addressable block with its shortest unique address; `#id` /
// `## Heading` / `=== type@<hex>` name at most one; `=== type` matches 0..N.
// Cardinality is uniform (§5): 0 → exit 1, 1 → the content, N → N contents in
// document order with the count on stderr. `--head`/`--body` narrow to one part
// of each match, and every flag combination that used to be half-honoured is
// now a usage error (§7) — a discarded flag is a command that quietly did
// something else.
function runGet(args: string[]): void {
  const json = args.includes("--json");
  const headOnly = args.includes("--head");
  const bodyOnly = args.includes("--body");
  const introOnly = args.includes("--intro");
  const view = args.includes("--view");
  const [file, rawSel] = positionals(args, ["--root", "--within"]);
  useRoot(args);
  if (!file) fail(SUBHELP.get);
  const parts = [headOnly && "--head", introOnly && "--intro", bodyOnly && "--body"].filter(Boolean) as string[];
  if (parts.length > 1) fail(`${parts.join(" and ")} are mutually exclusive — they name different parts of one block`, 2);
  const partFlag = parts[0];
  if (json && partFlag) {
    fail(`--json cannot be combined with ${partFlag} — --json returns the model node, which has no sub-node for one part of a block`, 2);
  }
  const part: UnitPart = headOnly ? "head" : bodyOnly ? "body" : introOnly ? "intro" : "whole";
  // One read: stdin can only be consumed once, and the selector resolver needs
  // the same bytes the slice below works on.
  const source = readInput(file);
  const where = file === "-" ? "stdin" : file;
  const sel = parseSelector(rawSel, (braces) => parseAttrs(braces).id);

  if (sel.form === "list") {
    // §5.1: nothing here to narrow, and ignoring the flag would make
    // `get f --head` print byte-for-byte what `get f` prints.
    if (partFlag) {
      fail(`${partFlag} names part of ONE block, so it needs a selector — run \`geml list ${where}\` to see what to address`, 2);
    }
    process.stdout.write(verb(() => list(source, file, json, ctxFor(), flag(args, "--within"))));
    return;
  }
  const r = verb(() => get(source, file, rawSel!, { part, partFlag, json, view, root: flag(args, "--root"), within: flag(args, "--within") }, ctxFor()));
  process.stdout.write(r.output);
  // --json is the model, not a slice of the file; --view's bytes come from
  // another document. Either would make this file the wrong denominator.
  if (!json && !view) console.error(readNote(r.output, source));
}

// `geml replace <file> <old> <new> [--within <selector>]` — swap a literal
// string, everywhere or inside named blocks, without reading the document.
//
// This is the one operation where GEML can beat `sed` outright rather than
// imitate it. The cost is the same — two short strings out, nothing read in —
// and three things come back that `sed -i` cannot give: the write is re-parsed
// and refused if it would break the document, the blocks it touched are named,
// and it lands in `.gemlhistory` where `revert` can undo it. Measured on a real
// day of editing, ten of fourteen changes were bulk blind replacement done with
// the original commands; every one of those was an edit that escaped all three.
//
// LITERAL, never a pattern. Regular expressions are where `sed` is genuinely
// better and where the footguns live, and the moment this grows them it stops
// being "GEML, addressed" and becomes a worse `sed`.
function runReplace(args: string[]): void {
  const out = flag(args, "-o") ?? flag(args, "--out");
  const within = flag(args, "--within");
  const [file, oldText, newText] = positionals(args, ["-o", "--out", "--within", "--root"]);
  useRoot(args);
  if (!file || oldText === undefined || newText === undefined) fail(SUBHELP.replace);
  if (oldText === "") fail("the text to replace is empty — that would match everywhere", 2);

  const source = readInput(file);
  const r = verb(() => replace(source, file, oldText, newText, within, ctxFor()));
  resolveOutTarget(file, out).write(r.text);
  console.error(r.summary);
}

// `geml set <file.geml|-> #id [--head|--body|--intro] [--in F|F#src|-] [-o out]`
// — replace ONE existing block, addressed by a selector, with new content,
// preserving every other byte. The channels and modes are documented on the
// verb (verbs.ts `set`); this end owns the argv rules and the output target:
// resolveOutTarget (file -> in place, stdin -> stdout, `-o`/`-o -` override).
function runSet(args: string[]): void {
  const out = flag(args, "-o") ?? flag(args, "--out");
  const from = flag(args, "--in");
  const headOnly = args.includes("--head");
  const bodyOnly = args.includes("--body");
  const introOnly = args.includes("--intro");
  const named = [headOnly && "--head", introOnly && "--intro", bodyOnly && "--body"].filter(Boolean) as string[];
  if (named.length > 1) fail(`${named.join(" and ")} are mutually exclusive — they name different parts of one block`, 2);
  // `--view` reads THROUGH an embed (see runGet). Writing through one would mean
  // one `set` silently editing a different file, so it is refused rather than
  // ignored — and the message has to point the way, not just say no.
  if (args.includes("--view")) {
    fail("--view is read-only. To edit the target, read the frame's `src` and edit that document.", 2);
  }
  const [file, rawSel] = positionals(args, ["-o", "--out", "--in", "--root"]);
  useRoot(args);
  if (!file) fail(SUBHELP.set);
  // No selector: there is no block to replace. Point the way to discovery, not a
  // bare usage line — `geml get <file>` lists every address `set` can target.
  if (!rawSel) fail(`no selector given — run 'geml get ${file === "-" ? "<file>" : file}' to list addressable blocks`, 2);

  // The raw channel is stdin — `--in` omitted or `--in -`; anything else sources
  // a block from a file. Document and content can't BOTH be stdin: reject that
  // up front, before consuming stdin, so the document read below is unambiguous.
  const rawChannel = from === undefined || from === "-";
  if (file === "-" && rawChannel) {
    fail("reading the document from stdin needs --in for the new content", 2);
  }

  const source = readInput(file);
  const part = headOnly ? "head" : bodyOnly ? "body" : introOnly ? "intro" : "whole";
  const r = verb(() => set(source, file, rawSel, { part, named, content: contentFrom(from) }, ctxFor()));
  // A coordinate edit into a `data` block's `src=` file rewrites that FILE
  // (§8.2(10)); the document is unchanged, so `-o` steers the file's new text.
  if (r.external !== undefined) {
    resolveOutTarget(r.external.path, out).write(r.external.text, writeNote(r.external.before, r.external.text));
    return;
  }
  resolveOutTarget(file, out).write(r.text, writeNote(source, r.text));
}

// `geml add <file|-> (--append | --before <sel> | --after <sel>) [--in F|F#src|-] [-o]`
// — insert a GEML fragment (1+ blocks and/or prose) at a position; see the verb.
function runAdd(args: string[]): void {
  const out = flag(args, "-o") ?? flag(args, "--out");
  const from = flag(args, "--in");
  const before = flag(args, "--before");
  const after = flag(args, "--after");
  const append = args.includes("--append");
  const posCount = (append ? 1 : 0) + (before !== undefined ? 1 : 0) + (after !== undefined ? 1 : 0);
  if (posCount !== 1) fail("add needs exactly one position: --append | --before <sel> | --after <sel>", 2);
  const [file] = positionals(args, ["-o", "--out", "--in", "--before", "--after", "--root"]);
  useRoot(args);
  if (!file) fail(SUBHELP.add);

  const rawChannel = from === undefined || from === "-";
  if (file === "-" && rawChannel) fail("reading the document from stdin needs --in for the new content", 2);
  const source = readInput(file);

  const r = verb(() => add(source, file, { content: contentFrom(from), append, before, after }, ctxFor()));
  resolveOutTarget(file, out).write(r.text);
}

// `geml delete <file|-> <sel> [<sel2> …] [-o]` — remove every block the selectors name; see the
// verb for the lenient guard (a dangling reference is a warning, not a refusal).
function runDelete(args: string[]): void {
  const out = flag(args, "-o") ?? flag(args, "--out");
  const pos = positionals(args, ["-o", "--out", "--root"]);
  useRoot(args);
  const file = pos[0];
  if (!file) fail(SUBHELP.delete);
  const ids = pos.slice(1).map((s) => s.replace(/^#/, ""));
  if (ids.length === 0) fail("delete needs at least one #id (run 'geml get <file>' to list ids)", 2);

  const source = readInput(file);
  const r = verb(() => del(source, file, ids, ctxFor()));
  resolveOutTarget(file, out).write(r.text);
}

// `geml rename <file|-> #old #new [-o]` — the one verb that reaches OUTSIDE a
// block: it rewrites #old's declaration AND every reference to it. #new must be
// free; the guarded re-parse refuses anything that would break the doc.
function runRename(args: string[]): void {
  const out = flag(args, "-o") ?? flag(args, "--out");
  const [file, rawOld, rawNew] = positionals(args, ["-o", "--out", "--root"]);
  useRoot(args);
  if (!file || !rawOld || !rawNew) fail(SUBHELP.rename);
  if (rawOld.replace(/^#/, "") === rawNew.replace(/^#/, "")) fail("#old and #new are the same id — nothing to rename", 2);

  const source = readInput(file);
  // Renaming an id that has recorded history breaks the revert-lineage for it
  // (revert keys by id and can't follow #old -> #new across the boundary). The
  // verb warns when the sidecar's tip still carries #old; reading that tip is
  // this end's job. An unreadable or empty history means no warning.
  let historyTip: string | undefined;
  if (file !== "-") {
    const hp = historyPathFor(file);
    if (existsSync(hp)) {
      try { historyTip = resolveContent(hp, "0").text; } catch { /* unreadable/empty history: no warning */ }
    }
  }
  const r = verb(() => rename(source, file, rawOld, rawNew, { historyTip }, ctxFor()));
  resolveOutTarget(file, out).write(r.text);
}

// One flag's value out of argv — the CLI's own tiny parser.
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

// `geml revert <file.geml> #id [--rev <sel>] [--dry-run] [-o out] [--history PATH]`
// Restore ONE block to a past revision's version — a targeted, guarded splice
// that leaves the rest of the document untouched. <sel> (default `-1`): `0` (the
// tip), `-N` (N revisions back), an id prefix/suffix, or `changed` — a content
// selector that skips revisions which never touched the block, landing on its
// previous *distinct* version. `--dry-run` prints what would be spliced in,
// writing nothing. Writes in place by default (revert is a mutation); `-o` redirects.
function runRevert(args: string[]): void {
  const dryRun = args.includes("--dry-run");
  const headOnly = args.includes("--head");
  const out = flag(args, "-o") ?? flag(args, "--out");
  const to = flag(args, "--rev") ?? "-1";
  const before = flag(args, "--before");
  const after = flag(args, "--after");
  const append = args.includes("--append");
  if ((append ? 1 : 0) + (before !== undefined ? 1 : 0) + (after !== undefined ? 1 : 0) > 1) {
    fail("revert takes at most one position: --append | --before <sel> | --after <sel>", 2);
  }
  const [file, rawId] = positionals(args, ["--rev", "--history", "-o", "--out", "--before", "--after", "--root"]);
  useRoot(args);
  if (!file || !rawId) fail(SUBHELP.revert);
  if (file === "-") fail("revert needs a real file (it reads that file's .gemlhistory)", 2);
  const id = rawId.replace(/^#/, "");
  const historyPath = flag(args, "--history") ?? historyPathFor(file);

  const source = readInput(file);
  // The sidecar, bound for the verb: one selector grammar (resolveContent) and
  // the `changed` walk, both reading THIS file's history.
  const history: HistoryReader = {
    resolve: (sel) => resolveContent(historyPath, sel),
    firstChanged: (current, pick) => firstChangedContent(historyPath, current, pick),
  };
  const r = verb(() => revert(source, file, id, {
    rev: to, dryRun, headOnly, before, after, append, history,
    historyError: (e) => historyError(e, file, historyPath),
  }, ctxFor()));

  // Common write path (bespoke message; -o path redirects; -o - -> stdout).
  const emit = (updated: string, what: string): void => {
    const dest = out ?? file;
    if (dest === "-") process.stdout.write(updated);
    else writeFileSync(dest, updated);
    console.error(`${what}${dest === file ? "" : dest === "-" ? " -> stdout" : ` -> ${dest}`}`);
  };

  if (r.kind === "unchanged") {
    console.error(r.message);
    // A no-op still has to PRODUCE the document when an output destination was
    // asked for: `-o` means "write the result somewhere", and the result of a
    // no-op revert is the unchanged document. Returning silently here left
    // `-o -` consumers with exit 0 and empty stdout, which reads as "success,
    // and the document is now empty".
    if (out !== undefined) emit(source, `#${id} unchanged`);
    return;
  }
  if (r.kind === "dry-run") {
    console.error(r.message);
    if (r.preview !== undefined) process.stdout.write(r.preview);
    return;
  }
  emit(r.text, r.verb);
}

// geml codemap <sub>: the code-graph toolkit ships as plain scripts in the
// package's codemap/ directory (they are argv-driven programs, some
// long-running like `serve`) — dispatch = run the script in a child node
// with the remaining arguments, propagating the exit code.
function runCodemap(args: string[]): void {
  const scripts: Record<string, string> = {
    build: "build.mjs",
    verify: "verify.mjs",
    render: "render-all.mjs",
    serve: "serve.mjs",
    refresh: "refresh.mjs",
    find: "find.mjs",
  };
  const sub = args[0] ?? "";
  // `codemap mcp` was a second stdio server over the same repository. It is
  // gone, not renamed, so name the replacement instead of letting it fall into
  // `unknown codemap subcommand`: this string is what an operator sees in a
  // client's server log when the entry they registered stops starting.
  if (sub === "mcp") {
    fail("geml codemap mcp was removed: use `geml mcp --root <dir>`, which serves the four code-graph tools alongside the document tools (graph: <root>/.geml/codemap, or --graph <dir>).");
  }
  const script = scripts[sub];
  if (!script) fail(`unknown codemap subcommand '${sub}'.\n${SUBHELP.codemap}`);
  const mod = join(dirname(fileURLToPath(import.meta.url)), "..", "codemap", script);
  runChild(mod, args.slice(1), `geml codemap ${sub}`);
}

// Run one of this package's programs as a child that owns the terminal, and
// stand in for it: `geml` exits when the child does, with its status. The child
// is this command's to stop, so every signal that would end `geml` is passed
// on. A terminal's Ctrl-C reaches the whole process group, but a signal sent
// to `geml` alone (a supervisor's SIGTERM, a test's child.kill()) ended `geml`
// and left `codemap serve` listening on its port with no parent. `geml mcp`
// went down with it only because its stdin closed; and in a container `geml`
// is PID 1, for which Linux takes no default action on SIGTERM, so `docker
// stop` waited out its timeout and killed the server.
// Windows has no signals to pass: there a caller stops the tree (taskkill /T).
function runChild(mod: string, args: string[], what: string): void {
  const child = spawn(process.execPath, [mod, ...args], { stdio: "inherit" });
  const forward = (sig: NodeJS.Signals): void => { child.kill(sig); };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, forward);
  child.on("error", (e) => fail(`${what}: ${e.message}`, 1));
  child.on("exit", (code) => process.exit(code ?? 1));
}

// geml style check <stylesheet.geml> <corpus…> [--json]
//
// 样式表对着语料求解（设计 §4.3：冲突对着语料判，不静态判）。
// 退出码沿用 check 的约定：error → 1，warning → 0，用法错误 → 2。
function runStyle(args: string[]): void {
  const sub = args[0];
  // `geml style --help` never reaches here: the dispatcher answers it from
  // SUBHELP.style (stdout, exit 0), as it does for history and codemap.
  if (sub !== "check") fail(`unknown style subcommand '${sub ?? ""}'.\n${SUBHELP.style}`, 2);
  const files = args.slice(1).filter((a) => !a.startsWith("--"));
  const sheetPath = files[0];
  const corpusPaths = files.slice(1);
  if (sheetPath === undefined) fail(`geml style check needs a stylesheet.\n${SUBHELP.style}`, 2);
  if (corpusPaths.length === 0) fail(`geml style check needs at least one content document to resolve against.\n${SUBHELP.style}`, 2);

  // 宿主的注册表只有宿主知道，CLI 不知道 —— 所以 `style-unknown-component` /
  // `style-unknown-handler` 在命令行上必须由调用方声明才可能触发。不声明就不检查，
  // 而不是假装检查过：一条从不触发的诊断比没有这条诊断更糟。
  const listFlag = (name: string): string[] | undefined => {
    const pre = `--${name}=`;
    const hit = args.find((a) => a.startsWith(pre));
    return hit === undefined ? undefined : hit.slice(pre.length).split(",").map((x) => x.trim()).filter((x) => x.length > 0);
  };
  const opts: { components?: string[]; handlers?: string[] } = {};
  const comps = listFlag("components"); if (comps !== undefined) opts.components = comps;
  const hands = listFlag("handlers"); if (hands !== undefined) opts.handlers = hands;

  // 样式表可以用 `embed` 组合（共享的默认层 + 本地例外），所以装载器要拿到和
  // `--to html` 一样的两个钩子。读取像别处一样在样式表自己的目录上 fail-closed。
  //
  // `forDoc`：样式入口的 `#sitemap` 是「文档 → 额外样式表」，所以只有在知道**为哪
  // 一份文档**装载时才可能命中。语料恰好一份时它就是那一份；给了多份就只剩
  // `default-style` 那一层 —— 一份规则表服务整个语料，无法逐文档不同，所以这里
  // 说出来而不是悄悄取第一份。
  //
  // 每份文件按写它的那份文件的目录读（GEML §3.3），名字就是读到的路径。
  const loadDoc: NonNullable<StyleLoadOptions["loadDoc"]> = (path, from) => {
    const text = resolverFor(from, undefined)(path);
    return text === null ? null : { name: join(dirname(from), path), text };
  };
  const styleOpts: StyleLoadOptions = {
    loadDoc,
    parseDoc: (s) => parse(s, { ...docOpts(sheetPath, undefined) }),
    self: join(sheetPath),
  };
  if (corpusPaths.length === 1) styleOpts.forDoc = basename(corpusPaths[0]!);
  const sheet = loadStylesheet(parse(readFileSync(sheetPath, "utf8")), styleOpts);
  // 语料里的 `embed` 把它指到的文档整份带进语料（profile §3）。
  const corpus = expandCorpus(corpusPaths.map((f) => ({ path: f, doc: parse(readFileSync(f, "utf8")) })), { loadDoc, parseDoc: (s) => parse(s) });
  const vm = resolveStyle(sheet, corpus, opts);

  if (jsonMode) {
    console.log(JSON.stringify(vm, null, 2));
  } else {
    for (const d of vm.diagnostics) {
      const where = d.rule === undefined ? "" : ` (#${d.rule})`;
      const line = `${d.severity}: ${d.code}: ${d.message}${where}`;
      if (d.severity === "error") console.error(line); else console.log(line);
    }
    const errs = vm.diagnostics.filter((d) => d.severity === "error").length;
    const warns = vm.diagnostics.length - errs;
    console.log(`${errs} error(s), ${warns} warning(s)`);
  }
  process.exit(vm.diagnostics.some((d) => d.severity === "error") ? 1 : 0);
}

// geml mcp: the MCP server — document CRUD, plus the code-graph tools when the
// root holds a graph. It runs as a child's MAIN module because it owns
// stdin/stdout for the whole session (the stdio transport), and dispatching by
// spawn keeps this module free of a runtime import cycle (mcp.js imports the
// parser from here).
function runMcp(args: string[]): void {
  const mod = join(dirname(fileURLToPath(import.meta.url)), "mcp.js");
  runChild(mod, args, "geml mcp");
}

// geml skill install: one command that makes GEML usable everywhere for a
// Claude Code user — the authoring skill resident under ~/.claude/skills/geml,
// the CLI on the global PATH, and the MCP server registered at user scope.
// Deliberately quiet: no settings.json edits, no hooks, no .gemlhistory
// sidecars. Idempotent, so re-running after an upgrade refreshes everything.
// The other agent tools: install by DETECTION, never by creation. A tool's
// own context file is the one place it is guaranteed to read, so the skill
// text goes there — inside a marker pair, so a re-run refreshes our block and
// nothing a person wrote is ever touched. If the tool's directory is absent
// the tool is absent: skip it and say so. Creating `~/.gemini/` for someone
// who does not use Gemini would be a lie on disk.
const SKILL_MARK_START = "<!-- geml:skill:start -->";
const SKILL_MARK_END = "<!-- geml:skill:end -->";

// Where each tool reads its instructions from. `dir` is the detection probe:
// present means the tool is installed for this user (or, for a project file,
// that the project already keeps one).
const SKILL_TARGETS: { name: string; dir: string; file: string; scope: "user" | "project" }[] = [
  { name: "gemini", dir: join(homedir(), ".gemini"), file: join(homedir(), ".gemini", "GEMINI.md"), scope: "user" },
  { name: "qwen", dir: join(homedir(), ".qwen"), file: join(homedir(), ".qwen", "QWEN.md"), scope: "user" },
  // AGENTS.md is read by several tools and lives in a project, so the probe is
  // the file itself: we add our block to one that exists, never start one.
  { name: "agents-md", dir: resolvePath("AGENTS.md"), file: resolvePath("AGENTS.md"), scope: "project" },
];

// The skill text as another tool should see it: the packaged SKILL.md without
// its Claude-only frontmatter, with `<skill-base>` resolved to where the
// reference document actually landed, so `geml get …/authoring.geml '#tables'`
// is a command the reader can paste.
function skillTextFor(src: string, installedAt: string): string {
  const body = readFileSync(join(src, "SKILL.md"), "utf8").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, "");
  return `${SKILL_MARK_START}\n<!-- Written by \`geml skill install\`. Edit the source, not this block: it is replaced on the next run. -->\n\n${
    body.replace(/<skill-base>/g, installedAt.replace(/\\/g, "/")).trimEnd()
  }\n${SKILL_MARK_END}\n`;
}

function installOtherTools(src: string, installedAt: string, dryRun: boolean): { ok: number; failed: number } {
  const block = skillTextFor(src, installedAt);
  let ok = 0;
  let failed = 0;
  for (const t of SKILL_TARGETS) {
    if (!existsSync(t.dir)) {
      console.log(`${t.name.padEnd(6)} not detected — skipped (${t.scope === "project" ? "no AGENTS.md here" : `no ${t.dir}`})`);
      continue;
    }
    // Reading is as failure-prone as writing — the name may be a directory, or
    // unreadable — so the WHOLE per-target step sits inside the guard. One bad
    // path is reported and stepped over; it never reaches the next target as a
    // stack trace.
    try {
      const had = existsSync(t.file) ? readFileSync(t.file, "utf8") : "";
      const s = had.indexOf(SKILL_MARK_START);
      const e = had.indexOf(SKILL_MARK_END);
      // A marker pair means we have been here: replace just that span, so the
      // file's own content survives an upgrade untouched.
      const next = s >= 0 && e > s
        ? had.slice(0, s) + block + had.slice(e + SKILL_MARK_END.length).replace(/^\r?\n/, "")
        : (had.trimEnd() ? `${had.trimEnd()}\n\n${block}` : block);
      if (next === had) { console.log(`${t.name.padEnd(6)} already current -> ${t.file}`); continue; }
      if (dryRun) { console.log(`${t.name.padEnd(6)} would ${s >= 0 ? "refresh" : "add"} the skill block -> ${t.file}`); continue; }
      // Atomic: this file can hold the person's own rules, and a half-written
      // one would destroy them. Write beside it, then rename over.
      // Created exclusively (`wx`) under a name nobody could have planted: a
      // predictable `AGENTS.md.geml-tmp` that is a symbolic link was written
      // THROUGH, which overwrote whatever it pointed at with this file's text.
      const tmp = `${t.file}.geml-tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
      try {
        writeFileSync(tmp, next, { flag: "wx" });
        renameSync(tmp, t.file);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      console.log(`${t.name.padEnd(6)} ${s >= 0 ? "refreshed" : "added"} the skill block -> ${t.file}`);
      ok++;
    } catch (err) {
      // A read-only home, a file another process holds open, a name that is
      // not a file — say which target and why, then carry on.
      console.error(`${t.name.padEnd(6)} could not update ${t.file}: ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    }
  }
  return { ok, failed };
}

function runSkill(args: string[]): void {
  const sub = args[0];
  if (sub !== "install") fail(`unknown skill subcommand '${sub ?? ""}'.\n${SUBHELP.skill}`);
  const rest = args.slice(1);
  const flag = (name: string): boolean => {
    const i = rest.indexOf(name);
    if (i >= 0) rest.splice(i, 1);
    return i >= 0;
  };
  const opt = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    if (i < 0) return undefined;
    const v = rest[i + 1];
    if (!v) fail(`${name} needs a value.\n${SUBHELP.skill}`);
    rest.splice(i, 2);
    return v;
  };
  const noGlobal = flag("--no-global");
  const noMcp = flag("--no-mcp");
  const dryRun = flag("--dry-run");
  const dest = opt("--dest") ?? join(homedir(), ".claude", "skills");
  if (rest.length) fail(`unexpected argument '${rest[0]}'.\n${SUBHELP.skill}`);

  // The skill ships inside the npm package, next to dist/ — the installed
  // skill text always matches the CLI version it teaches.
  const src = join(dirname(fileURLToPath(import.meta.url)), "..", "skill");
  if (!existsSync(join(src, "SKILL.md"))) fail(`bundled skill not found at ${src} (broken install?)`, 1);
  const target = join(dest, "geml");
  const copied: string[] = [];
  const copyTree = (from: string, to: string): void => {
    mkdirSync(to, { recursive: true });
    for (const e of readdirSync(from, { withFileTypes: true })) {
      // Never ship a history sidecar — skill and config docs carry none.
      if (e.name.endsWith(".gemlhistory")) continue;
      const f = join(from, e.name);
      const t = join(to, e.name);
      if (e.isDirectory()) copyTree(f, t);
      else { copyFileSync(f, t); copied.push(relative(dest, t)); }
    }
  };
  let ok = 0;
  let failed = 0;
  if (dryRun) {
    console.log(`skill  would install -> ${target}`);
  } else {
    try {
      copyTree(src, target);
      console.log(`skill  installed -> ${target}  (${copied.join(", ")})`);
      ok++;
    } catch (e) {
      // Not fatal, and deliberately so: an unwritable `~/.claude` — a locked
      // file, a read-only home, a name that is not a directory — must not stop
      // the tools that CAN be installed. A clean one-liner, never a raw stack.
      console.error(`skill  could not install to ${target}: ${e instanceof Error ? e.message : String(e)}`);
      failed++;
    }
  }

  const other = installOtherTools(src, target, dryRun);
  ok += other.ok;
  failed += other.failed;

  // Windows npm/claude/geml are .cmd shims: they need a shell. Every argument
  // below is a fixed literal, so shell:true adds no injection surface.
  const sh = process.platform === "win32";
  const run = (cmd: string, a: string[], inherit = false) =>
    spawnSync(cmd, a, { shell: sh, encoding: "utf8" as const, ...(inherit ? { stdio: "inherit" as const } : {}) });

  if (!noGlobal) {
    // The skill text just written came out of THIS package (`skill/` next to
    // dist/), so the CLI it teaches is this package's version. Anything else on
    // PATH is a mismatch — which is why the test is an equality and not an
    // ordering: "different version" and "not installed" both mean "put the
    // version the skill documents there", and pinning the spec is what makes
    // one `npx -y @geml/geml skill install` a complete upgrade.
    //
    // The version is read back out of `geml --version` ("geml 1.2.3 (GEML spec
    // …)") rather than trusted as a whole string: an unreadable or unexpected
    // line is simply not a match, and lands in the install branch.
    const have = run("geml", ["--version"]);
    const onPath = have.status === 0
      ? /\b\d+\.\d+\.\d+[^\s)]*/.exec(String(have.stdout ?? ""))?.[0]
      : undefined;
    if (onPath === PARSER_VERSION) {
      console.log(`cli    ${PARSER_VERSION} already on PATH`);
    } else {
      console.log(`cli    installing @geml/geml globally (npm i -g)${onPath ? `, ${onPath} -> ${PARSER_VERSION}` : ""}...`);
      const r = run("npm", ["install", "-g", `@geml/geml@${PARSER_VERSION}`, "--no-audit", "--no-fund", "--loglevel=error"], true);
      if (r.status !== 0) console.error("cli    global install failed — install later with: npm i -g @geml/geml");
    }
  }

  if (!noMcp) {
    const REG = "claude mcp add --scope user geml -- npx -y @geml/geml mcp --root .";
    const claude = run("claude", ["--version"]);
    if (claude.status !== 0) {
      console.log(`mcp    claude CLI not found — register later with: ${REG}`);
    } else if (run("claude", ["mcp", "get", "geml"]).status === 0) {
      console.log("mcp    server 'geml' already registered");
    } else {
      const r = run("claude", ["mcp", "add", "--scope", "user", "geml", "--", "npx", "-y", "@geml/geml", "mcp", "--root", "."]);
      if (r.status === 0) console.log("mcp    registered user-scope server 'geml' (confined to each session's project directory)");
      else console.error(`mcp    registration failed (${String(r.stderr ?? "").trim() || "unknown"}) — register later with: ${REG}`);
    }
  }
  // Every step is independent, so a single unwritable path is reported and
  // stepped over. Exit non-zero only when NOTHING landed — that is the one
  // outcome a caller has to react to; a partial install is still an install.
  if (failed > 0 && ok === 0) {
    console.error(`nothing was installed (${failed} target(s) failed) — see the messages above.`);
    process.exit(1);
  }
  if (failed > 0) console.log(`done — ${ok} target(s) installed, ${failed} skipped after an error.`);
  else console.log("done — new Claude Code sessions pick up the skill.");
  process.exit(0);
}

// npm's unix bin shim is a symlink named plain `geml`, so detect "run as a
// CLI" by resolving argv[1] to its real path, not by its spelling.
const entry = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return "";
  try {
    return realpathSync(argv1);
  } catch {
    return argv1;
  }
})();
// This module IS the command line — importing it means running it. There is no
// entry test any more, and there must not be: the legacy `dist/geml.js` entry
// reaches this file through a dynamic import, so argv[1] names *that* file, and
// a test comparing it against this one would silently do nothing (it did).
// `entry` is still computed above, because a couple of messages report it.
{
  void entry;
  // `--reader <module>` (§3.2) belongs to the run, not to a verb: lifted out and
  // loaded before any verb reads its own arguments, so a module path is never
  // taken for a file. `mcp` is a process of its own and loads its own.
  let argv = process.argv.slice(2);
  if (argv[0] !== "mcp") {
    const lifted = liftReaderFlags(argv);
    if ("error" in lifted) fail(lifted.error, 2);
    argv = lifted.args;
    if (lifted.paths.length > 0) {
      // §9.1: a document never loads an engine — and neither does a directory's
      // listing. See readerFlagFromGlob.
      if (readerFlagFromGlob()) {
        fail("a file named `--reader` is in this directory, so the `--reader` on this command line may have come from a shell glob (`geml check *`) and not from you; no module is loaded. Name the files, or run with `./*`.", 2);
      }
      try { CLI_READERS = await loadReaders(lifted.paths); }
      catch (e) { fail(e instanceof Error ? e.message : String(e), 2); }
    }
  }
  // The on-disk artifact is `.geml/codemap/`, so people reconstruct the
  // command from the directory name — accept those spellings as `codemap`.
  const cmd = argv[0] === "codegraph" || argv[0] === "code-graph" ? "codemap" : argv[0];
  // A verb ends with process.exit, which drops whatever a piped stdout or stderr
  // has not written yet: a pipe write that does not fit is queued, and `geml
  // check` behind a slow reader lost seven thousand of its eight thousand
  // diagnostics. Blocking writes are done before the exit. `mcp` is a
  // long-running stdio server and keeps queued writes, so a client slow to read
  // its answers cannot stall the requests it sends.
  if (cmd !== "mcp") {
    for (const s of [process.stdout, process.stderr]) {
      (s as unknown as { _handle?: { setBlocking?: (on: boolean) => void } })._handle?.setBlocking?.(true);
    }
  }
  jsonMode = optionArgs(cmd, argv).includes("--json");
  const rest = argv.slice(1);
  const restOpts = optionArgs(cmd, rest);
  if (cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
  } else if (cmd === "--version" || cmd === "-V") {
    if (jsonMode) console.log(JSON.stringify({ parser: PARSER_VERSION, spec: VERSION }));
    else console.log(`geml ${PARSER_VERSION} (GEML spec ${VERSION})`);
  } else if (cmd === undefined) {
    console.error(USAGE);
    process.exit(2);
  } else if (SUBHELP[cmd as keyof typeof SUBHELP] && (restOpts.includes("--help") || restOpts.includes("-h"))) {
    // `geml <cmd> --help` is a help request, not a usage error: usage to
    // stdout, exit 0 — never the `error:`-prefixed exit-2 path.
    console.log(SUBHELP[cmd as keyof typeof SUBHELP]);
  } else if (cmd !== undefined && Object.hasOwn(VERB_FLAGS, cmd) && cmd !== "convert") {
    rejectUnknownFlags(cmd, argv.slice(1));
    const rest = argv.slice(1);
    if (cmd === "get") runGet(rest);
    else if (cmd === "list") runList(rest);
    else if (cmd === "find") runFind(rest);
    else if (cmd === "set") runSet(rest);
    else if (cmd === "replace") runReplace(rest);
    else if (cmd === "add") runAdd(rest);
    else if (cmd === "delete") runDelete(rest);
    else if (cmd === "rename") runRename(rest);
    else if (cmd === "revert") runRevert(rest);
    else if (cmd === "history") runHistory(rest);
    else if (cmd === "check") runCheck(rest);
    else if (cmd === "mcp") runMcp(rest);
    else runSkill(rest);
  } else if (Object.hasOwn(PROFILE_VERBS, cmd)) {
    // A verb a vocabulary contributes. The dispatch used to name three of them
    // (`media`, `style`, `codemap`) in `else if`s of its own.
    PROFILE_VERBS[cmd]!(argv.slice(1));
  } else if (cmd !== "-" && !/[.\/\\]/.test(cmd)) {
    // A bare word that is neither a known command nor a path is almost always
    // a mistyped command — say so, don't try to read it as a file. (The
    // reclaimed verbs render/export/fmt/convert land here too.)
    fail(`unknown command '${cmd}'. Run 'geml --help'.`);
  } else {
    // A file (or stdin via '-') is the transform entry: `--to`/`--from`/`-o`,
    // default `--to json`. The single door for every format conversion.
    rejectUnknownFlags("convert", argv);
    runTransform(argv);
  }
}
