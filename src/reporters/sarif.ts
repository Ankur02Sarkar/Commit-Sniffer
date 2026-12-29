import { BUILTIN_RULES } from "../rules/registry.js";
import type { EffectiveSeverity, RunReport } from "../types.js";
import type { ReportOptions } from "./types.js";

type SarifLevel = "error" | "warning";

interface SarifRuleDescriptor {
  id: string;
  shortDescription: { text: string };
  fullDescription?: { text: string };
  help?: { text: string };
  defaultConfiguration: { level: SarifLevel };
  properties: { category: string };
}

/**
 * SARIF v2.1.0 output for GitHub Code Scanning / PR inline annotations.
 * Deterministic: no timestamps, stable rule ordering, UTF-16 region coordinates.
 */
export function formatSarif(report: RunReport, options: ReportOptions): string {
  const visible = options.quiet
    ? report.findings.filter((finding) => finding.severity === "error")
    : report.findings;

  // Catalog: every built-in rule in documented order, then custom rules seen in findings.
  const descriptors = new Map<string, SarifRuleDescriptor>();
  for (const rule of BUILTIN_RULES) {
    descriptors.set(rule.id, {
      id: rule.id,
      shortDescription: { text: rule.summary },
      fullDescription: { text: rule.summary },
      help: { text: rule.docs },
      defaultConfiguration: { level: sarifLevel(rule.defaultSeverity) },
      properties: { category: rule.category },
    });
  }
  for (const finding of report.findings) {
    if (descriptors.has(finding.ruleId)) continue;
    descriptors.set(finding.ruleId, {
      id: finding.ruleId,
      shortDescription: { text: `Custom rule ${finding.ruleId}` },
      defaultConfiguration: { level: sarifLevel(finding.severity) },
      properties: { category: "Custom" },
    });
  }

  const rules = [...descriptors.values()];
  const ruleIndexes = new Map(rules.map((rule, index) => [rule.id, index]));

  const results = visible.map((finding) => {
    const result: Record<string, unknown> = {
      ruleId: finding.ruleId,
      ruleIndex: ruleIndexes.get(finding.ruleId) ?? 0,
      level: sarifLevel(finding.severity),
      message: { text: finding.message },
    };

    if (finding.file !== undefined) {
      const physicalLocation: Record<string, unknown> = {
        artifactLocation: { uri: toUri(finding.file) },
      };
      if (finding.line !== undefined) {
        const region: Record<string, unknown> = {
          startLine: finding.line,
          startColumn: finding.column ?? 1,
        };
        if (finding.endLine !== undefined && finding.endLine > finding.line) {
          region.endLine = finding.endLine;
        }
        physicalLocation.region = region;
      }
      result.locations = [{ physicalLocation }];
    }

    const properties: Record<string, unknown> = {};
    if (finding.suggestion !== undefined) properties.suggestion = finding.suggestion;
    if (finding.excerpt !== undefined) properties.excerpt = finding.excerpt;
    if (Object.keys(properties).length > 0) result.properties = properties;

    return result;
  });

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "commit-sniffer",
            version: report.version,
            semanticVersion: report.version,
            rules,
          },
        },
        columnKind: "utf16CodeUnits",
        invocations: [{ executionSuccessful: true }],
        results,
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}

function sarifLevel(severity: EffectiveSeverity): SarifLevel {
  return severity === "error" ? "error" : "warning";
}

/** Convert a repository-relative POSIX path into a valid relative URI reference. */
function toUri(filePath: string): string {
  return filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}
