import type { RunReport } from "../types.js";
import type { ReportOptions } from "./types.js";

/** Structured machine-readable payload for AI agents and custom scripts. */
export function formatJson(report: RunReport, options: ReportOptions): string {
  const output = options.quiet
    ? {
        ...report,
        findings: report.findings.filter((finding) => finding.severity === "error"),
      }
    : report;
  return options.compactJson ? JSON.stringify(output) : JSON.stringify(output, null, 2);
}
