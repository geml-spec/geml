// GEML reference parser — chart-from-table (§7 geml-chart renderer).
//
// A `diagram {format=geml-chart data=#id ...}` binds to a table and is drawn
// from a closed set of encoding channels (x, y, series, size). `type` only
// changes how those channels are drawn; it never adds new attributes. The
// processor validates the attributes against the referenced table's model and
// normalizes the selected rows into a dataset for a renderer. See the design
// doc and §7.

import { type DiagnosticCode } from "./diagnostics.js";
import { type Value } from "./attrs.js";
import { type TableModel, type TableCell } from "./table.js";

export type ChartType = "bar" | "line" | "area" | "pie" | "scatter";
export type RowScope = "data" | "all" | "summary";

const TYPES = new Set<ChartType>(["bar", "line", "area", "pie", "scatter"]);

// Channels each type can use; supplying any other is a warning (ignored).
// Exported for the record-array projection (GEP-0005): it must validate only
// the channels the chart TYPE actually reads, matching buildChart's leniency
// (an unused channel is a warning here, so it must not be an error there).
export const USES: Record<ChartType, Set<string>> = {
  bar:     new Set(["x", "y", "series"]),
  line:    new Set(["x", "y", "series"]),
  area:    new Set(["x", "y", "series"]),
  scatter: new Set(["x", "y", "series", "size"]),
  pie:     new Set(["x", "y"]),
};

export interface ChartDataset {
  categories: string[];                 // x label per plotted row (cell text)
  numbers: Record<string, number[]>;    // y (+ size) column -> values, row-aligned
  seriesOf?: string[];                  // series column text per row, if series set
}

export interface ChartModel {
  type: ChartType;
  x: string;
  y: string[];
  series?: string;
  size?: string;
  rows: RowScope;
  dataRef: string;                      // referenced table id (without '#')
  dataset: ChartDataset;
}

export interface ChartDiag { severity: "error" | "warning"; code: DiagnosticCode; message: string; }
export interface ChartResult { model: ChartModel | null; diagnostics: ChartDiag[]; }

function str(v: Value | undefined): string | undefined {
  return v === undefined ? undefined : typeof v === "string" ? v : String(v);
}

// §7.1: what a chart's own attributes say, apart from any data. Each problem
// is its own diagnostic, and none of them waits for the data: a chart whose
// data is remote, not read in this run, or broken still has a `type` and its
// channels written in the document, and §7.1 defers only the checks against
// the columns. `drawn` is what is checked against the data when it is here —
// `x`, every `y` column as written, and `series` or `size` where the type
// draws them; a channel the type does not draw is a warning, not a column.
export const ATTRIBUTE_CODES: ReadonlySet<DiagnosticCode> = new Set<DiagnosticCode>([
  "chart-missing-type", "chart-unknown-type", "chart-unknown-rows-scope",
  "chart-missing-channel", "chart-empty-channel", "chart-unused-channel",
]);
export interface ChartAttributes {
  diagnostics: ChartDiag[];
  /** The columns the data must hold, as the attributes name them. */
  drawn: string[];
  /** Of those, the ones whose cells must be numbers: every `y` column, and `size` where drawn. */
  values: string[];
  /** What the chart draws, when its attributes hold no error. */
  spec: { type: ChartType; x: string; y: string[]; series?: string; size?: string; rows: RowScope } | null;
}
export function chartAttributes(attrs: Record<string, Value>): ChartAttributes {
  const diagnostics: ChartDiag[] = [];
  const err = (code: DiagnosticCode, m: string) => diagnostics.push({ severity: "error", code, message: m });
  const warn = (code: DiagnosticCode, m: string) => diagnostics.push({ severity: "warning", code, message: m });

  const typeRaw = str(attrs["type"]);
  let type: ChartType | undefined;
  if (!typeRaw) err("chart-missing-type", "chart: missing `type`");
  else if (!TYPES.has(typeRaw as ChartType)) err("chart-unknown-type", `chart: unknown type \`${typeRaw}\` (supported: bar, line, area, pie, scatter; use format=vega-lite for others)`);
  else type = typeRaw as ChartType;

  const rows = (str(attrs["rows"]) ?? "data") as RowScope;
  if (!["data", "all", "summary"].includes(rows)) err("chart-unknown-rows-scope", `chart: unknown rows scope \`${rows}\` (data|all|summary)`);

  const x = str(attrs["x"]);
  const yRaw = str(attrs["y"]);
  if (!x) err("chart-missing-channel", "chart: missing required channel `x`");
  if (!yRaw) err("chart-missing-channel", "chart: missing required channel `y`");
  const y = yRaw === undefined ? [] : yRaw.split(",").map((c) => c.trim()).filter((c) => c !== "");
  if (yRaw !== undefined && y.length === 0) err("chart-empty-channel", "chart: `y` lists no columns");

  // What is not drawn is said only of a known type: with none, nothing is
  // drawn that the type would leave out.
  const series = type !== undefined && USES[type].has("series") ? str(attrs["series"]) : undefined;
  const size = type !== undefined && USES[type].has("size") ? str(attrs["size"]) : undefined;
  if (type !== undefined) {
    if (attrs["size"] !== undefined && size === undefined) warn("chart-unused-channel", `chart: \`size\` is ignored for type \`${type}\``);
    if (attrs["series"] !== undefined && series === undefined) warn("chart-unused-channel", `chart: \`series\` is ignored for type \`${type}\``);
    if (type === "pie" && y.length > 1) warn("chart-unused-channel", "chart: pie draws a single `y`; the further columns are ignored");
  }

  const drawn = [...(x ? [x] : []), ...y, ...(series ? [series] : []), ...(size ? [size] : [])];
  const values = [...y, ...(size ? [size] : [])];
  const ok = type !== undefined && x !== undefined && y.length > 0 && !diagnostics.some((d) => d.severity === "error");
  const spec = ok ? { type: type!, x: x!, y: type === "pie" ? [y[0]!] : y, rows, ...(series ? { series } : {}), ...(size ? { size } : {}) } : null;
  return { diagnostics, drawn, values, spec };
}

export function buildChart(attrs: Record<string, Value>, table: TableModel): ChartResult {
  const own = chartAttributes(attrs);
  const diagnostics: ChartDiag[] = [...own.diagnostics];
  const err = (code: DiagnosticCode, m: string) => diagnostics.push({ severity: "error", code, message: m });
  const warn = (code: DiagnosticCode, m: string) => diagnostics.push({ severity: "warning", code, message: m });
  const fail = (): ChartResult => ({ model: null, diagnostics });

  // The data is checked whatever the attributes got wrong: a missing `type`
  // and a misspelt column are two mistakes, and both are reported. Each check
  // stands on its own — every column the chart draws, the summary row the
  // `rows` scope asks for, and each value column over the rows charted.
  const idx = (name: string) => table.columns.indexOf(name);
  for (const name of own.drawn) {
    if (idx(name) < 0) err("chart-unknown-column", `chart: column \`${name}\` not found in table`);
  }
  const rowsAttr = (str(attrs["rows"]) ?? "data") as RowScope;
  let picked: TableCell[][] = table.rows;
  if (rowsAttr === "summary") {
    if (!table.summary) err("chart-missing-summary-row", "chart: rows=summary but the table has no summary row");
    else picked = [table.summary];
  } else if (rowsAttr === "all") {
    if (!table.summary) warn("chart-summary-row-unavailable", "chart: rows=all but the table has no summary row; using data rows");
    else picked = [...table.rows, table.summary];
  }
  for (const c of new Set(own.values)) {
    const i = idx(c);
    if (i < 0) continue;
    const at = picked.findIndex((row) => (row[i]?.text ?? "") !== "" && typeof row[i]?.value !== "number");
    if (at >= 0) err("chart-non-numeric-value", `chart: non-numeric value in row ${at + 1} of \`${c}\``);
  }
  if (own.spec === null || diagnostics.some((d) => d.severity === "error")) return fail();
  const { type, x, y, series, size } = own.spec;

  // Normalize: x text + numeric y/size columns; series text. A row with an
  // empty numeric cell is skipped (no data point).
  const numCols = [...y, ...(size ? [size] : [])];
  const xi = idx(x);
  const si = series ? idx(series) : -1;
  const numIs = numCols.map(idx);
  const categories: string[] = [];
  const numbers: Record<string, number[]> = {};
  const seriesOf: string[] = [];
  for (const c of numCols) numbers[c] = [];
  for (const row of picked) {
    const cells = numIs.map((i) => row[i]);
    if (cells.some((cell) => (cell?.text ?? "") === "")) continue;
    categories.push(row[xi]?.text ?? "");
    numIs.forEach((i, j) => numbers[numCols[j]!]!.push(row[i]!.value as number));
    if (series) seriesOf.push(row[si]?.text ?? "");
  }

  const dataRef = (str(attrs["data"]) ?? "").replace(/^#/, "");
  const dataset: ChartDataset = { categories, numbers };
  if (series) dataset.seriesOf = seriesOf;
  const model: ChartModel = { type, x, y, rows: rowsAttr, dataRef, dataset };
  if (series) model.series = series;
  if (size) model.size = size;
  return { model, diagnostics };
}
