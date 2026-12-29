import type { RunReport } from "../types.js";
import { formatCompact } from "./compact.js";
import { formatJson } from "./json.js";
import { formatMarkdown } from "./markdown.js";
import { formatPretty } from "./pretty.js";
import { formatSarif } from "./sarif.js";
import type { ReportOptions } from "./types.js";

export type OutputFormat = "pretty" | "compact" | "json" | "sarif" | "markdown";

export const OUTPUT_FORMATS: readonly OutputFormat[] = [
  "pretty",
  "compact",
  "json",
  "sarif",
  "markdown",
];

export function isOutputFormat(value: string): value is OutputFormat {
  return (OUTPUT_FORMATS as readonly string[]).includes(value);
}

export function formatReport(
  format: OutputFormat,
  report: RunReport,
  options: ReportOptions,
): string {
  switch (format) {
    case "pretty":
      return formatPretty(report, options);
    case "compact":
      return formatCompact(report, options);
    case "json":
      return formatJson(report, options);
    case "sarif":
      return formatSarif(report, options);
    case "markdown":
      return formatMarkdown(report, options);
  }
}

export { formatMarkdown, formatSarif };
export type { ReportOptions };
