import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import type { RunReport } from "../src/types.js";
import { createRepo, runCli } from "./helpers/git-repo.js";

async function scan(source: string, filePath = "src/app.ts"): Promise<RunReport> {
  const repo = createRepo();
  try {
    repo.write(filePath, source);
    return await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
  } finally {
    repo.cleanup();
  }
}

describe("types/type-escape: any usages", () => {
  test("flags as any, parenthesized/nested as any and <any> assertions", async () => {
    const lines = [
      "const a = value as any;",
      "const b = (value as any) as string;",
      "const c = <any>value;",
      "const d = value as unknown;",
      "const e = value as string;",
      "const f = value as unknown as any;",
      "",
    ];
    const report = await scan(lines.join("\n"));

    expect(report.findings.map((f) => f.line)).toEqual([1, 2, 3, 6]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "`as any` bypasses type checking",
      "`as any` bypasses type checking",
      "`<any>` type assertion bypasses type checking",
      "`as any` bypasses type checking",
    ]);

    const first = report.findings[0]!;
    expect(first.ruleId).toBe("types/type-escape");
    expect(first.severity).toBe("warn");
    expect(first.file).toBe("src/app.ts");
    expect(first.column).toBe(lines[0]!.indexOf("value") + 1);
    expect(first.endLine).toBe(1);
    expect(first.excerpt).toBe(lines[0]);
    expect(first.suggestion).toContain("unknown");
    expect(report.findings[1]!.column).toBe(lines[1]!.indexOf("value") + 1);
    expect(report.findings[2]!.column).toBe(lines[2]!.indexOf("<any>") + 1);
    expect(report.findings[3]!.column).toBe(lines[5]!.indexOf("value") + 1);
    expect(report.exitCode).toBe(0);
  });

  test("flags every explicit any annotation without double-reporting as any", async () => {
    const lines = [
      "const a: any = 1;",
      "function f(x: any, y: Array<any>): any {",
      "  return x;",
      "}",
      "interface I { prop: any }",
      "const safe: unknown = value;",
      'const safe2: string = "ok";',
      "",
    ];
    const report = await scan(lines.join("\n"));

    expect(report.findings.map((f) => f.line)).toEqual([1, 2, 2, 2, 5]);
    expect(report.findings.every((f) => f.message === "Explicit `any` type bypasses type checking")).toBe(
      true,
    );

    const line2Columns = report.findings
      .filter((f) => f.line === 2)
      .map((f) => f.column);
    const secondLine = lines[1]!;
    expect(line2Columns).toEqual([
      secondLine.indexOf("any") + 1,
      secondLine.indexOf("any", secondLine.indexOf("Array<")) + 1,
      secondLine.lastIndexOf("any") + 1,
    ]);
    expect(report.findings[0]!.column).toBe(lines[0]!.indexOf("any") + 1);
    expect(report.findings[4]!.column).toBe(lines[4]!.indexOf("any") + 1);
  });

  test("combines assertion and annotation findings on the same line without duplicates", async () => {
    const report = await scan("const x: any = value as any;\n");
    expect(report.findings).toHaveLength(2);
    expect(report.findings.map((f) => f.message)).toEqual([
      "Explicit `any` type bypasses type checking",
      "`as any` bypasses type checking",
    ]);
  });

  test("ignores comments and string literals", async () => {
    const report = await scan(
      [
        "// value as any",
        "/* const x: any = 1; */",
        'const s = "value as any";',
        'const t = "x: any";',
        "",
      ].join("\n"),
    );
    expect(report.findings).toEqual([]);
  });
});

describe("types/type-escape: @ts-ignore and @ts-expect-error comments", () => {
  test("flags reasonless directives and accepts explanations", async () => {
    const lines = [
      "// @ts-ignore",
      "const a = 1;",
      "// @ts-expect-error",
      "const b = 2;",
      "// @ts-ignore -- legacy API has no types",
      "const c = 3;",
      "// @ts-ignore: TS2345 mismatch",
      "const d = 4;",
      "// @ts-ignore legacy API",
      "const e = 5;",
      "// @ts-expect-error -- upstream bug",
      "const f = 6;",
      "/* @ts-expect-error: until upstream fixes */",
      "const g = 7;",
      "/*",
      " * @ts-ignore",
      " */",
      "const h = 8;",
      'const s = "// @ts-ignore";',
      "",
    ];
    const report = await scan(lines.join("\n"));

    expect(report.findings.map((f) => f.line)).toEqual([
      lines.indexOf("// @ts-ignore") + 1,
      lines.indexOf("// @ts-expect-error") + 1,
      lines.indexOf(" * @ts-ignore") + 1,
    ]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "`@ts-ignore` used without an explanatory reason",
      "`@ts-expect-error` used without an explanatory reason",
      "`@ts-ignore` used without an explanatory reason",
    ]);
    expect(report.findings[0]!.column).toBe(lines[0]!.indexOf("@ts-ignore") + 1);
    expect(report.findings[1]!.column).toBe(lines[2]!.indexOf("@ts-expect-error") + 1);
    expect(report.findings[2]!.column).toBe(lines[lines.indexOf(" * @ts-ignore")]!.indexOf("@ts-ignore") + 1);
    expect(report.findings[0]!.suggestion).toContain("-- reason");
  });

  test("checks only added lines for both usages and directives", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/legacy.ts",
        ["// @ts-ignore", "const legacy: any = 1;", ""].join("\n"),
      );
      repo.commit("legacy");

      repo.write(
        "src/legacy.ts",
        ["// @ts-ignore", "const legacy: any = 1;", "export const ok = 2;", ""].join("\n"),
      );
      const cleanAppend = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(cleanAppend.findings).toEqual([]);

      repo.write(
        "src/legacy.ts",
        ["// @ts-ignore", "const legacy: any = 2;", "export const ok = 2;", ""].join("\n"),
      );
      const modified = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(modified.findings).toHaveLength(1);
      expect(modified.findings[0]!.line).toBe(2);
      expect(modified.findings[0]!.message).toBe("Explicit `any` type bypasses type checking");

      repo.write(
        "src/legacy.ts",
        [
          "// @ts-ignore",
          "const legacy: any = 2;",
          "export const ok = 2;",
          "// @ts-expect-error",
          "const added = 3;",
          "",
        ].join("\n"),
      );
      const addedDirective = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(addedDirective.findings.map((f) => f.line)).toEqual([2, 4]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("types/type-escape: suppression, configuration and CLI", () => {
  test("inline suppressions hide findings and reasonless ones fail strict mode", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line types/type-escape -- vetted boundary",
          "const a: any = 1;",
          "// commit-sniffer-ignore-next-line types/type-escape -- vetted legacy",
          "const b = value as any;",
          "",
        ].join("\n"),
      );
      const normal = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(normal.findings).toEqual([]);
      const strictWithReason = await runPreCommit({
        cwd: repo.dir,
        only: ["types/type-escape"],
        strict: true,
      });
      expect(strictWithReason.findings).toEqual([]);
      expect(strictWithReason.exitCode).toBe(0);

      repo.write(
        "src/app.ts",
        ["// commit-sniffer-ignore-next-line types/type-escape", "const a: any = 1;", ""].join(
          "\n",
        ),
      );
      const nonStrict = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(nonStrict.findings).toEqual([]);
      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["types/type-escape"],
        strict: true,
      });
      expect(strict.findings.map((f) => f.ruleId)).toEqual(["suppression/no-reason"]);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("respects severity overrides", async () => {
    const repo = createRepo();
    try {
      repo.write(".commit-snifferrc.json", JSON.stringify({ rules: { "types/type-escape": "off" } }));
      repo.commit("config");
      repo.write("src/app.ts", "const a: any = 1;\n");
      const off = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(off.findings).toEqual([]);

      repo.write(".commit-snifferrc.json", JSON.stringify({ rules: { "types/type-escape": "error" } }));
      repo.add(".commit-snifferrc.json");
      repo.git("commit", "-q", "-m", "error");
      const error = await runPreCommit({ cwd: repo.dir, only: ["types/type-escape"] });
      expect(error.findings[0]!.severity).toBe("error");
      expect(error.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("CLI output, strict exit code and explain docs", () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", "const x: any = 1;\n");

      const pretty = runCli(repo.dir, ["--only", "types/type-escape", "--no-color"]);
      expect(pretty.status).toBe(0);
      expect(pretty.stdout).toContain("src/app.ts");
      expect(pretty.stdout).toContain("types/type-escape");
      expect(pretty.stdout).toContain("Explicit `any` type bypasses type checking");
      expect(pretty.stdout).toContain("✔ 0 errors, 1 warning  (exit 0)");

      const strict = runCli(repo.dir, ["--only", "types/type-escape", "--strict", "--no-color"]);
      expect(strict.status).toBe(1);
      expect(strict.stdout).toContain("✖ 0 errors, 1 warning  (exit 1, strict)");

      const explain = runCli(repo.dir, ["explain", "types/type-escape", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("types/type-escape — Quality");
      expect(explain.stdout).toContain("`as any` type assertions");
      expect(explain.stdout).toContain("@ts-expect-error");
    } finally {
      repo.cleanup();
    }
  });
});
