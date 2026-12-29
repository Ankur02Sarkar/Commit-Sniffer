import type { Finding, RunReport } from "../types.js";
import { createPalette } from "./color.js";
import type { ReportOptions } from "./types.js";

/** Colorized human-readable terminal report with alignment and remediation hints. */
export function formatPretty(report: RunReport, options: ReportOptions): string {
  const c = createPalette(options.color);
  const visible = options.quiet
    ? report.findings.filter((finding) => finding.severity === "error")
    : report.findings;

  const lines: string[] = [];
  const fileWord = report.summary.files === 1 ? "file" : "files";
  const cacheNote = report.cache?.hit === true ? `  ${c.dim("•")}  ${c.dim("cache hit")}` : "";
  lines.push(
    `${c.bold("commit-sniffer")} ${c.dim(`v${report.version}`)}  ${c.dim("•")}  ${c.dim(
      `mode: ${modeLabel(report)}`,
    )}  ${c.dim("•")}  ${report.summary.files} pre-commit ${fileWord} ${c.dim(
      `(${report.summary.durationMs}ms)`,
    )}${cacheNote}`,
  );

  if (visible.length > 0) {
    const groups = new Map<string, Finding[]>();
    for (const finding of visible) {
      const key = finding.file ?? "repository";
      const existing = groups.get(key);
      if (existing !== undefined) existing.push(finding);
      else groups.set(key, [finding]);
    }

    const locWidth = Math.max(1, ...visible.map((f) => locationLabel(f).length));
    const ruleWidth = Math.max(1, ...visible.map((f) => f.ruleId.length));
    const padEnd = (text: string, width: number): string =>
      text + " ".repeat(Math.max(0, width - text.length));

    lines.push("");
    for (const [groupName, group] of groups) {
      lines.push(`  ${c.bold(groupName)}`);
      for (const finding of group) {
        const loc = locationLabel(finding).padStart(locWidth);
        const severity = padEnd(finding.severity, 5);
        const coloredSeverity =
          finding.severity === "error" ? c.red(severity) : c.yellow(severity);
        const rule = padEnd(finding.ruleId, ruleWidth);
        lines.push(`    ${loc}  ${coloredSeverity}  ${c.cyan(rule)}  ${finding.message}`);

        const indent = " ".repeat(4 + locWidth + 2 + 5 + 2 + ruleWidth + 2);
        if (finding.excerpt !== undefined) {
          lines.push(`${indent}${c.dim(`│ ${finding.excerpt}`)}`);
        }
        if (finding.suggestion !== undefined) {
          lines.push(`${indent}${c.dim(`↳ ${finding.suggestion}`)}`);
        }
      }
    }

    lines.push("");
    lines.push(c.dim("─".repeat(72)));
  } else {
    lines.push("");
  }

  const { errors, warnings } = report.summary;
  if (report.findings.length === 0) {
    lines.push(`  ${c.green("✔")} ${c.green("No policy violations")}  ${c.dim("(exit 0)")}`);
  } else {
    const icon = report.exitCode === 0 ? c.green("✔") : c.red("✖");
    const counts = `${count(errors, "error")}, ${count(warnings, "warning")}`;
    const strictNote = report.exitCode === 1 && errors === 0 ? ", strict" : "";
    const exitLabel = `(exit ${report.exitCode}${strictNote})`;
    const coloredExit =
      report.exitCode === 0 ? c.green(exitLabel) : c.red(exitLabel);
    lines.push(`  ${icon} ${counts}  ${coloredExit}`);
    if (report.exitCode === 1) {
      lines.push(
        `  ${c.dim("Run `commit-sniffer explain <rule-id>` for remediation details.")}`,
      );
    }
  }

  return lines.join("\n");
}

function locationLabel(finding: Finding): string {
  if (finding.line === undefined) return "-";
  return `${finding.line}:${finding.column ?? 1}`;
}

function modeLabel(report: RunReport): string {
  if (report.mode === "base" && report.base !== undefined) {
    return `base ${report.base}`;
  }
  if (report.mode === "commit" && report.commit !== undefined) {
    return `commit ${report.commit.slice(0, 7)}`;
  }
  return report.mode;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
