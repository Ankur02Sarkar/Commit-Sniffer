import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

function baseRepo(envExample?: string, config?: Record<string, unknown>): FixtureRepo {
  const repo = createRepo();
  if (envExample !== undefined) repo.write(".env.example", envExample);
  if (config !== undefined) repo.write(".commit-snifferrc.json", JSON.stringify(config));
  if (envExample !== undefined || config !== undefined) repo.commit("base");
  return repo;
}

function flagNames(findings: Array<{ message: string }>): string[] {
  return findings.map((finding) => /^`([^`]+)`/.exec(finding.message)?.[1] ?? "");
}

describe("env/undeclared-var rule", () => {
  test("accepts variables declared in .env.example", async () => {
    const repo = baseRepo("STRIPE_PRICE_ID=\n");
    try {
      repo.write("src/app.ts", "export const key = process.env.STRIPE_PRICE_ID;\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("flags an undeclared variable with position, excerpt and closest-match suggestion", async () => {
    const repo = baseRepo("STRIPE_WEBHOOK_SECRET=\nSTRIPE_PRICE_ID=\n");
    try {
      const line = "const key = process.env.STRIPE_WEBHOK_SECRET;";
      repo.write("src/app.ts", `${line}\n`);
      const report = await runPreCommit({ cwd: repo.dir });

      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.ruleId).toBe("env/undeclared-var");
      expect(finding.severity).toBe("error");
      expect(finding.file).toBe("src/app.ts");
      expect(finding.line).toBe(1);
      expect(finding.column).toBe(line.indexOf("STRIPE_WEBHOK_SECRET") + 1);
      expect(finding.message).toBe("`STRIPE_WEBHOK_SECRET` is not declared in .env.example");
      expect(finding.suggestion).toBe("Did you mean `STRIPE_WEBHOOK_SECRET`?");
      expect(finding.excerpt).toBe(line);
      expect(report.exitCode).toBe(1);
      expect(report.ok).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  test("falls back to declaration guidance when no declared name is close", async () => {
    const repo = baseRepo("STRIPE_WEBHOOK_SECRET=\nSTRIPE_PRICE_ID=\n");
    try {
      repo.write("src/app.ts", "const key = process.env.TOTALLY_UNRELATED_SECRET;\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toHaveLength(1);
      expect(report.findings[0]!.suggestion).toBe(
        "Declare `TOTALLY_UNRELATED_SECRET` in `.env.example` or add it to `env.ignoreVars`.",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("flags undeclared variables even when no env source files exist", async () => {
    const repo = createRepo();
    try {
      repo.write("src/a.ts", "const x = process.env.MYSTERY_VAR;\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toHaveLength(1);
      const finding = report.findings[0]!;
      expect(finding.message).toBe(
        "`MYSTERY_VAR` is not declared in any configured env source (none found)",
      );
      expect(finding.suggestion).toBe(
        "Declare `MYSTERY_VAR` in `.env.example` or add it to `env.ignoreVars`.",
      );
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("detects member, computed, template, destructuring, Bun.env and import.meta.env access", async () => {
    const repo = baseRepo("DECLARED_ONE=\nDECLARED_TWO=\n");
    try {
      const lines = [
        "const a = process.env.MISSING_MEMBER;",
        'const b = process.env["MISSING_COMPUTED"];',
        "const c = process.env[`MISSING_TEMPLATE`];",
        'const { MISSING_SHORTHAND, DECLARED_ONE: alias, ["MISSING_DESTRUCTURED_KEY"]: x } = process.env;',
        "const d = Bun.env.MISSING_BUN;",
        "const e = import.meta.env.VITE_MISSING;",
        "const f = process.env.DECLARED_TWO;",
      ];
      repo.write("src/app.ts", `${lines.join("\n")}\n`);
      const report = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(report.findings)).toEqual([
        "MISSING_MEMBER",
        "MISSING_COMPUTED",
        "MISSING_TEMPLATE",
        "MISSING_SHORTHAND",
        "MISSING_DESTRUCTURED_KEY",
        "MISSING_BUN",
        "VITE_MISSING",
      ]);

      const expected = [
        { line: 1, column: lines[0]!.indexOf("MISSING_MEMBER") + 1 },
        { line: 2, column: lines[1]!.indexOf('"MISSING_COMPUTED"') + 1 },
        { line: 3, column: lines[2]!.indexOf("`MISSING_TEMPLATE`") + 1 },
        { line: 4, column: lines[3]!.indexOf("MISSING_SHORTHAND") + 1 },
        { line: 4, column: lines[3]!.indexOf('"MISSING_DESTRUCTURED_KEY"') + 1 },
        { line: 5, column: lines[4]!.indexOf("MISSING_BUN") + 1 },
        { line: 6, column: lines[5]!.indexOf("VITE_MISSING") + 1 },
      ];
      expect(
        report.findings.map((finding) => ({ line: finding.line, column: finding.column })),
      ).toEqual(expected);
      expect(report.findings.every((finding) => finding.severity === "error")).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  test("ignores runtime built-ins and env.ignoreVars", async () => {
    const repo = baseRepo("", { env: { ignoreVars: ["IGNORED_VAR"] } });
    try {
      repo.write(
        "src/app.ts",
        [
          "const a = process.env.NODE_ENV;",
          "const b = process.env.CI;",
          "const c = process.env.TZ;",
          "const d = process.env.PORT;",
          "const e = process.env.PWD;",
          "const f = process.env.HOME;",
          "const g = process.env.BUN_ENV;",
          "const h = process.env.IGNORED_VAR;",
          "const i = Bun.env.NODE_ENV;",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("reads declarations from compose, wrangler and Zod schema sources", async () => {
    const repo = createRepo();
    try {
      repo.write(".env.example", "FOO=\n");
      repo.write(
        "docker-compose.yml",
        ["services:", "  api:", "    environment:", "      COMPOSE_VAR: x", ""].join("\n"),
      );
      repo.write("wrangler.toml", '[vars]\nWRANGLER_VAR = "v"\n');
      repo.write(
        "src/env.ts",
        'import { z } from "zod";\nexport const env = z.object({ ZOD_VAR: z.string() });\n',
      );
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({
          env: {
            sources: [".env.example", "docker-compose.yml", "wrangler.toml", "src/env.ts"],
          },
        }),
      );
      repo.commit("base");

      repo.write(
        "src/app.ts",
        [
          "process.env.FOO;",
          "process.env.COMPOSE_VAR;",
          "process.env.WRANGLER_VAR;",
          "process.env.ZOD_VAR;",
          "process.env.NOT_DECLARED_ANYWHERE;",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(report.findings)).toEqual(["NOT_DECLARED_ANYWHERE"]);
      expect(report.findings[0]!.message).toBe(
        "`NOT_DECLARED_ANYWHERE` is not declared in .env.example, docker-compose.yml, wrangler.toml, src/env.ts",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("env.sources replaces the default source list", async () => {
    const repo = createRepo();
    try {
      repo.write(".env.example", "OTHER_VAR=\n");
      repo.write("custom.env", "CUSTOM_VAR=\n");
      repo.write(".commit-snifferrc.json", JSON.stringify({ env: { sources: ["custom.env"] } }));
      repo.commit("base");

      repo.write(
        "src/app.ts",
        "process.env.CUSTOM_VAR;\nprocess.env.OTHER_VAR;\n",
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(report.findings)).toEqual(["OTHER_VAR"]);
      expect(report.findings[0]!.message).toBe(
        "`OTHER_VAR` is not declared in custom.env",
      );
    } finally {
      repo.cleanup();
    }
  });

  test("only checks lines added by the pre-commit (zero legacy noise)", async () => {
    const repo = createRepo();
    try {
      repo.write("src/legacy.ts", "export const legacy = process.env.LEGACY_MISSING;\n");
      repo.commit("legacy");

      // Append a clean line: the legacy env read is not in the added ranges.
      repo.write("src/legacy.ts", "export const legacy = process.env.LEGACY_MISSING;\nexport const ok = 1;\n");
      const appended = await runPreCommit({ cwd: repo.dir });
      expect(appended.findings).toEqual([]);

      // Modify the line with the env read: now it is flagged.
      repo.write(
        "src/legacy.ts",
        "export const legacy = process.env.LEGACY_STILL_MISSING;\nexport const ok = 1;\n",
      );
      const modified = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(modified.findings)).toEqual(["LEGACY_STILL_MISSING"]);
      expect(modified.findings[0]!.line).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("ignores comments, string literals, dynamic computed access and unrelated objects", async () => {
    const repo = baseRepo("KNOWN=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// process.env.COMMENT_MISSING",
          "/* process.env.BLOCK_MISSING */",
          'const s = "process.env.STRING_MISSING";',
          "const dyn = process.env[`PREFIX_${foo}`];",
          "const dyn2 = process.env[someKey];",
          "const other = something.env.OTHER_MISSING;",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("handles TSX files and reports UTF-16 columns after multi-byte characters", async () => {
    const repo = baseRepo("KNOWN=\n");
    try {
      repo.write(
        "src/comp.tsx",
        "export const C = () => <div>{process.env.VITE_TSX_MISSING}</div>;\n",
      );
      repo.write(
        "src/unicode.ts",
        'const emoji = "😀"; const k = process.env.UNI_MISSING;\n',
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(report.findings)).toEqual(["VITE_TSX_MISSING", "UNI_MISSING"]);

      const unicodeLine = 'const emoji = "😀"; const k = process.env.UNI_MISSING;';
      const unicodeFinding = report.findings.find((f) => f.file === "src/unicode.ts")!;
      expect(unicodeFinding.column).toBe(unicodeLine.indexOf("UNI_MISSING") + 1);

      const tsxLine = "export const C = () => <div>{process.env.VITE_TSX_MISSING}</div>;";
      const tsxFinding = report.findings.find((f) => f.file === "src/comp.tsx")!;
      expect(tsxFinding.column).toBe(tsxLine.indexOf("VITE_TSX_MISSING") + 1);
    } finally {
      repo.cleanup();
    }
  });

  test("respects severity overrides, only and skip", async () => {
    const repo = baseRepo("KNOWN=\n", { rules: { "env/undeclared-var": "warn" } });
    try {
      repo.write("src/app.ts", "process.env.MISSING_VAR;\n");

      const warn = await runPreCommit({ cwd: repo.dir });
      expect(warn.findings).toHaveLength(1);
      expect(warn.findings[0]!.severity).toBe("warn");
      expect(warn.exitCode).toBe(0);

      const strict = await runPreCommit({ cwd: repo.dir, strict: true });
      expect(strict.exitCode).toBe(1);

      const skipped = await runPreCommit({ cwd: repo.dir, skip: ["env/undeclared-var"] });
      expect(skipped.findings).toEqual([]);

      const only = await runPreCommit({ cwd: repo.dir, only: ["env/undeclared-var"] });
      expect(only.findings).toHaveLength(1);
    } finally {
      repo.cleanup();
    }
  });

  test("can be turned off in config", async () => {
    const repo = baseRepo("KNOWN=\n", { rules: { "env/undeclared-var": "off" } });
    try {
      repo.write("src/app.ts", "process.env.MISSING_VAR;\n");
      const report = await runPreCommit({ cwd: repo.dir });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });
});

describe("inline suppressions through the engine", () => {
  test("a reason-bearing suppression for the right rule hides the finding in all modes", async () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line env/undeclared-var -- injected by platform",
          "export const a = process.env.ALLOWED_ONE;",
          "",
        ].join("\n"),
      );
      const normal = await runPreCommit({ cwd: repo.dir });
      expect(normal.findings).toEqual([]);
      expect(normal.exitCode).toBe(0);

      const strict = await runPreCommit({ cwd: repo.dir, strict: true });
      expect(strict.findings).toEqual([]);
      expect(strict.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("a suppression targeting a different rule does not hide the finding", async () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line security/unsafe-sink -- wrong rule",
          "export const a = process.env.NOT_SUPPRESSED;",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(report.findings)).toEqual(["NOT_SUPPRESSED"]);
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("wildcard, category and bare directives suppress matching findings", async () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line env/* -- category wildcard",
          "export const a = process.env.ALLOWED_CATEGORY;",
          "// commit-sniffer-ignore-next-line -- all rules",
          "export const b = process.env.ALLOWED_ALL;",
          "// commit-sniffer-ignore-next-line * -- explicit wildcard",
          "export const c = process.env.ALLOWED_STAR;",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir, strict: true });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("a reasonless suppression works normally but is flagged in --strict", async () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line env/undeclared-var",
          "export const a = process.env.ALLOWED_TWO;",
          "",
        ].join("\n"),
      );

      const normal = await runPreCommit({ cwd: repo.dir });
      expect(normal.findings).toEqual([]);
      expect(normal.exitCode).toBe(0);

      const strict = await runPreCommit({ cwd: repo.dir, strict: true });
      expect(strict.exitCode).toBe(1);
      expect(strict.findings).toHaveLength(1);
      const flag = strict.findings[0]!;
      expect(flag.ruleId).toBe("suppression/no-reason");
      expect(flag.severity).toBe("warn");
      expect(flag.file).toBe("src/app.ts");
      expect(flag.line).toBe(1);
      expect(flag.column).toBe(1);
      expect(flag.message).toBe("Suppression directive is missing a `-- reason`");
      expect(flag.suggestion).toContain("-- <reason>");
      expect(strict.summary).toMatchObject({ errors: 0, warnings: 1 });
    } finally {
      repo.cleanup();
    }
  });

  test("--strict flags reasonless directives even when nothing on the next line is reported", async () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line env/undeclared-var",
          "export const a = 1;",
          "",
        ].join("\n"),
      );

      const normal = await runPreCommit({ cwd: repo.dir });
      expect(normal.findings).toEqual([]);
      expect(normal.exitCode).toBe(0);

      const strict = await runPreCommit({ cwd: repo.dir, strict: true });
      expect(strict.exitCode).toBe(1);
      expect(strict.findings.map((f) => f.ruleId)).toEqual(["suppression/no-reason"]);
    } finally {
      repo.cleanup();
    }
  });

  test("a directive only applies to the immediately following line", async () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line env/undeclared-var -- reason",
          "",
          "export const a = process.env.NOT_SUPPRESSED;",
          "",
        ].join("\n"),
      );
      const report = await runPreCommit({ cwd: repo.dir });
      expect(flagNames(report.findings)).toEqual(["NOT_SUPPRESSED"]);
      expect(report.findings[0]!.line).toBe(3);
    } finally {
      repo.cleanup();
    }
  });
});

describe("env/undeclared-var via CLI", () => {
  test("pretty and agent output include the finding and suggestion", () => {
    const repo = baseRepo("STRIPE_WEBHOOK_SECRET=\n");
    try {
      repo.write("src/app.ts", "const key = process.env.STRIPE_WEBHOK_SECRET;\n");

      const pretty = runCli(repo.dir, ["--no-color"]);
      expect(pretty.status).toBe(1);
      expect(pretty.stdout).toContain("src/app.ts");
      expect(pretty.stdout).toMatch(/1:\d+\s+error\s+env\/undeclared-var/);
      expect(pretty.stdout).toContain("`STRIPE_WEBHOK_SECRET` is not declared in .env.example");
      expect(pretty.stdout).toContain("│ const key = process.env.STRIPE_WEBHOK_SECRET;");
      expect(pretty.stdout).toContain("↳ Did you mean `STRIPE_WEBHOOK_SECRET`?");
      expect(pretty.stdout).toContain("✖ 1 error, 0 warnings  (exit 1)");

      const agent = runCli(repo.dir, ["--agent"]);
      expect(agent.status).toBe(1);
      expect(agent.stdout.trim().split("\n")).toHaveLength(1);
      const report = JSON.parse(agent.stdout) as {
        findings: Array<{ ruleId: string; suggestion?: string; excerpt?: string }>;
      };
      expect(report.findings[0]).toMatchObject({
        ruleId: "env/undeclared-var",
        suggestion: "Did you mean `STRIPE_WEBHOOK_SECRET`?",
        excerpt: "const key = process.env.STRIPE_WEBHOK_SECRET;",
      });
    } finally {
      repo.cleanup();
    }
  });

  test("strict CLI output surfaces reasonless suppression flags", () => {
    const repo = baseRepo("OTHER=\n");
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line env/undeclared-var",
          "export const a = process.env.ALLOWED_TWO;",
          "",
        ].join("\n"),
      );
      const strict = runCli(repo.dir, ["--strict", "--no-color"]);
      expect(strict.status).toBe(1);
      expect(strict.stdout).toContain("suppression/no-reason");
      expect(strict.stdout).toContain("Suppression directive is missing a `-- reason`");
      expect(strict.stdout).toContain("✖ 0 errors, 1 warning  (exit 1, strict)");
    } finally {
      repo.cleanup();
    }
  });

  test("explain documents env/undeclared-var", () => {
    const dir = createRepo();
    try {
      const res = runCli(dir.dir, ["explain", "env/undeclared-var", "--no-color"]);
      expect(res.status).toBe(0);
      expect(res.stdout).toContain("env/undeclared-var — Runtime Safety");
      expect(res.stdout).toContain("Severity: error (default: error)");
      expect(res.stdout).toContain("Detects");
      expect(res.stdout).toContain("env.ignoreVars");
    } finally {
      dir.cleanup();
    }
  });
});
