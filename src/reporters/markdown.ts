import type { Finding, RunReport } from "../types.js";
import type { ReportOptions } from "./types.js";

/** Markdown summary table ready to post as a GitHub PR comment. */
export function formatMarkdown(report: RunReport, options: ReportOptions): string {
  const visible = options.quiet
    ? report.findings.filter((finding) => finding.severity === "error")
    : report.findings;
  const { errors, warnings } = report.summary;
  const strictNote = report.exitCode === 1 && errors === 0 ? ", strict" : "";
  const fileWord = report.summary.files === 1 ? "file" : "files";
  const status =
    report.findings.length === 0
      ? "✔ No policy violations"
      : `${report.exitCode === 0 ? "✔" : "✖"} ${count(errors, "error")}, ${count(warnings, "warning")}`;

  const lines: string[] = [];
  lines.push("## commit-sniffer report");
  lines.push("");
  lines.push(
    `**${status}** · exit ${report.exitCode}${strictNote} · mode: \`${modeLabel(report)}\` · ${report.summary.files} ${fileWord} · commit-sniffer v${report.version}`,
  );

  if (visible.length > 0) {
    lines.push("");
    lines.push("| Severity | Rule | Location | Message |");
    lines.push("| :--- | :--- | :--- | :--- |");
    for (const finding of visible) {
      const message = escapeCell(finding.message);
      const suggestion =
        finding.suggestion !== undefined ? `<br>↳ ${escapeCell(finding.suggestion)}` : "";
      lines.push(
        `| ${finding.severity} | \`${escapeCell(finding.ruleId)}\` | ${locationCell(finding)} | ${message}${suggestion} |`,
      );
    }
  }

  return lines.join("\n");
}

function locationCell(finding: Finding): string {
  if (finding.file === undefined) return "repository";
  if (finding.line === undefined) return `\`${escapeCell(finding.file)}\``;
  return `\`${escapeCell(`${finding.file}:${finding.line}:${finding.column ?? 1}`)}\``;
}

function escapeCell(text: string): string {
  return text.replace(/\r?\n/g, "<br>").replace(/\|/g, "\\|");
}

function modeLabel(report: RunReport): string {
  if (report.mode === "base" && report.base !== undefined) return `base ${report.base}`;
  if (report.mode === "commit" && report.commit !== undefined) {
    return `commit ${report.commit.slice(0, 7)}`;
  }
  return report.mode;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
