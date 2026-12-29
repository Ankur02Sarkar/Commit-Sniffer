import type { RunReport } from "../types.js";
import { formatCompact } from "./compact.js";
import { formatJson } from "./json.js";
import { formatPretty } from "./pretty.js";
import type { ReportOptions } from "./types.js";

export type OutputFormat = "pretty" | "compact" | "json";

export const OUTPUT_FORMATS: readonly OutputFormat[] = ["pretty", "compact", "json"];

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
  }
}

export type { ReportOptions };
