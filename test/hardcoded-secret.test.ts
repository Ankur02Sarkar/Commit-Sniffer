import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import type { RuleFinding, RunReport } from "../src/types.js";
import { createRepo, runCli, type FixtureRepo } from "./helpers/git-repo.js";

async function scan(source: string, filePath = "src/app.ts"): Promise<RunReport> {
  const repo = createRepo();
  try {
    repo.write(filePath, source);
    return await runPreCommit({ cwd: repo.dir, only: ["security/hardcoded-secret"] });
  } finally {
    repo.cleanup();
  }
}

function hasLeak(findings: RuleFinding[], secrets: readonly string[]): boolean {
  return findings.some((finding) => {
    const haystack = `${finding.message}\n${finding.suggestion ?? ""}\n${finding.excerpt ?? ""}`;
    return secrets.some((secret) => haystack.includes(secret));
  });
}

describe("security/hardcoded-secret: provider signatures in JS/TS", () => {
  test("flags AWS, GitHub, Stripe, OpenAI, Anthropic, Slack and PEM signatures and redacts excerpts", async () => {
    const lines = [
      'const aws = "AKIAIOSFODNN7EXAMPLE";',
      'const gh = "ghp_abcdefghijklmnopqrstuvwxyz123456";',
      'const fine = "github_pat_11ABCDEFG0123456789_abcdefghij";',
      'const stripe = "sk_live_1234567890abcdef";',
      'const wh = "whsec_1234567890abcdef";',
      'const ant = "sk-ant-api03-abcdefgh12345";',
      'const oai = "sk-proj-abc123DEF456ghi789";',
      'const slack = "xoxb-1234567890-abcdef";',
      'const hook = "https://hooks.slack.com/services/T000/B000/abcdef";',
      'const pem = "-----BEGIN RSA PRIVATE KEY-----";',
      "",
    ];
    const report = await scan(lines.join("\n"));

    expect(report.findings).toHaveLength(10);
    expect(report.findings.map((f) => f.line)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "Hardcoded AWS access key ID detected",
      "Hardcoded GitHub token detected",
      "Hardcoded GitHub fine-grained token detected",
      "Hardcoded Stripe live secret key detected",
      "Hardcoded Stripe webhook signing secret detected",
      "Hardcoded Anthropic API key detected",
      "Hardcoded OpenAI API key detected",
      "Hardcoded Slack token detected",
      "Hardcoded Slack webhook URL detected",
      "Hardcoded private key header detected",
    ]);

    const first = report.findings[0]!;
    expect(first.ruleId).toBe("security/hardcoded-secret");
    expect(first.severity).toBe("error");
    expect(first.file).toBe("src/app.ts");
    expect(first.line).toBe(1);
    expect(first.column).toBe(lines[0]!.indexOf('"') + 1);
    expect(first.endLine).toBe(1);
    expect(first.excerpt).toBe("const aws = [REDACTED];");
    expect(first.suggestion).toContain("rotate");

    for (const finding of report.findings) {
      expect(finding.excerpt).toContain("[REDACTED]");
      expect(finding.excerpt).not.toContain("AKIA");
      expect(finding.excerpt).not.toContain("ghp_");
      expect(finding.excerpt).not.toContain("sk_live_");
      expect(finding.endLine).toBe(finding.line);
    }
    expect(
      hasLeak(report.findings, [
        "AKIAIOSFODNN7EXAMPLE",
        "ghp_abcdefghijklmnopqrstuvwxyz123456",
        "sk_live_1234567890abcdef",
        "-----BEGIN RSA PRIVATE KEY-----",
      ]),
    ).toBe(false);
    expect(report.exitCode).toBe(1);
  });

  test("catches provider tokens in comments and interpolated templates via redacted line scan", async () => {
    const lines = [
      "// leaked: ghp_abcdefghijklmnopqrstuvwxyz123456",
      "const tpl = `token=ghp_abcdefghijklmnopqrstuvwxyz123456`;",
      "const header = `Bearer ${token} sk_live_1234567890abcdef`;",
      "",
    ];
    const report = await scan(lines.join("\n"));

    expect(report.findings.map((f) => f.line)).toEqual([1, 2, 3]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "Hardcoded GitHub token detected",
      "Hardcoded GitHub token detected",
      "Hardcoded Stripe live secret key detected",
    ]);
    expect(report.findings[0]!.column).toBe(lines[0]!.indexOf("ghp_") + 1);
    expect(report.findings[0]!.excerpt).toBe("// leaked: [REDACTED]");
    expect(report.findings[1]!.excerpt).toBe("const tpl = [REDACTED];");
    expect(report.findings[2]!.column).toBe(lines[2]!.indexOf("sk_live_") + 1);
    expect(report.findings[2]!.excerpt).toBe(
      "const header = `Bearer ${token} [REDACTED]`;",
    );
    expect(
      hasLeak(report.findings, [
        "ghp_abcdefghijklmnopqrstuvwxyz123456",
        "sk_live_1234567890abcdef",
      ]),
    ).toBe(false);
  });

  test("flags provider signatures regardless of the identifier name", async () => {
    const report = await scan(
      'const note = "AKIAIOSFODNN7EXAMPLE";\nconst label = "sk_live_1234567890abcdef";\n',
    );
    expect(report.findings.map((f) => f.message)).toEqual([
      "Hardcoded AWS access key ID detected",
      "Hardcoded Stripe live secret key detected",
    ]);
  });
});

describe("security/hardcoded-secret: entropy check in JS/TS", () => {
  test("flags high-entropy strings assigned to sensitive identifiers in all assignment forms", async () => {
    const lines = [
      'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";',
      'let password = "QwErTy1234567890UiOpAsDfGh";',
      'const obj = { secret: "AbCdEfGh1234567890IjKlMnOp" };',
      'class Client { privateKey = "MnOpQrSt1234567890UvWxYzAb"; }',
      'config.token = "Token1234567890AbCdEfGhIjKl";',
      'function connect(secret = "Default1234567890AbCdEfGh") {}',
      'const el = <Comp apiKey="JsxKey1234567890AbCdEfGh" />;',
      "",
    ];
    const report = await scan(lines.join("\n"), "src/app.tsx");

    expect(report.findings.map((f) => f.line)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "High-entropy string literal assigned to `apiKey`",
      "High-entropy string literal assigned to `password`",
      "High-entropy string literal assigned to `secret`",
      "High-entropy string literal assigned to `privateKey`",
      "High-entropy string literal assigned to `token`",
      "High-entropy string literal assigned to `secret`",
      "High-entropy string literal assigned to `apiKey`",
    ]);
    for (const finding of report.findings) {
      expect(finding.ruleId).toBe("security/hardcoded-secret");
      expect(finding.severity).toBe("error");
      expect(finding.file).toBe("src/app.tsx");
      expect(finding.endLine).toBe(finding.line);
      expect(finding.excerpt).toContain("[REDACTED]");
      expect(finding.suggestion).toContain("environment variables");
    }
    expect(report.findings[0]!.column).toBe(lines[0]!.indexOf('"') + 1);
    expect(report.findings[0]!.excerpt).toBe("const apiKey = [REDACTED];");
    expect(report.findings[3]!.excerpt).toBe("class Client { privateKey = [REDACTED]; }");
    expect(report.findings[4]!.excerpt).toBe("config.token = [REDACTED];");
    expect(report.findings[6]!.excerpt).toBe("const el = <Comp apiKey=[REDACTED] />;");
    expect(
      hasLeak(report.findings, [
        "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1",
        "QwErTy1234567890UiOpAsDfGh",
        "AbCdEfGh1234567890IjKlMnOp",
        "MnOpQrSt1234567890UvWxYzAb",
        "Token1234567890AbCdEfGhIjKl",
        "Default1234567890AbCdEfGh",
        "JsxKey1234567890AbCdEfGh",
      ]),
    ).toBe(false);
    expect(report.exitCode).toBe(1);
  });

  test("ignores non-sensitive identifiers, short/low-entropy values, UUIDs and placeholders", async () => {
    const report = await scan(
      [
        'const title = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";',
        'const secret = "short";',
        'const secret2 = "550e8400-e29b-41d4-a716-446655440000";',
        'const token = "example_token_1234567890abcdef";',
        'const apiKey = "dummy_value_1234567890abcdef";',
        'const password = "xxxxxxxxxxxxxxxxxxxxxxxxxxxx";',
        'const privateKey = "your_key_here_1234567890abcdef";',
        'const token2 = "correctHorseBatteryStaple";',
        'const password2 = "https://example.com/path/to/resource-123456";',
        'const secret3 = "12345678901234567890123456789012";',
        'const token3 = "aaaaaaaaaaaaaaaaaaaa1";',
        'const note = "just a regular sentence with spaces 1234567890";',
        "",
      ].join("\n"),
    );
    expect(report.findings).toEqual([]);
  });

  test("does not duplicate provider findings as entropy findings", async () => {
    const report = await scan('const token = "sk-proj-abc123DEF456ghi789";\n');
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]!.message).toBe("Hardcoded OpenAI API key detected");
  });
});

describe("security/hardcoded-secret: test files and fixtures", () => {
  test("ignores fixture directories entirely and entropy in test files while flagging provider tokens in test files", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "tests/entropy.test.ts",
        'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";\n',
      );
      repo.write(
        "tests/provider.test.ts",
        'const token = "sk_live_1234567890abcdef";\n',
      );
      repo.write(
        "fixtures/keys.json",
        '{\n  "aws": "AKIAIOSFODNN7EXAMPLE",\n  "apiKey": "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1"\n}\n',
      );
      repo.write(
        "tests/fixtures/env.ts",
        'export const key = "sk_live_1234567890abcdef";\n',
      );
      repo.write(
        "src/fixtures/keys.ts",
        'export const token = "ghp_abcdefghijklmnopqrstuvwxyz123456";\n',
      );
      repo.write(
        "src/sample.fixture.json",
        '{"apiKey": "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1"}\n',
      );

      const report = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
      });
      expect(report.findings.map((f) => [f.file, f.line])).toEqual([
        ["tests/provider.test.ts", 1],
      ]);
      expect(report.findings[0]!.message).toBe("Hardcoded Stripe live secret key detected");
    } finally {
      repo.cleanup();
    }
  });
});

describe("security/hardcoded-secret: config files", () => {
  test("scans .env, YAML, TOML, JSON, INI, shell, Dockerfile and PEM files", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".env",
        [
          "DB_PASSWORD=Zq8vN2mK9pL4xR7tW1yB6cF3",
          "AWS_KEY=AKIAIOSFODNN7EXAMPLE",
          "PLACEHOLDER_SECRET=your_key_here_1234567890abcdef",
          "",
        ].join("\n"),
      );
      repo.write(
        "docker-compose.yml",
        [
          "services:",
          "  api:",
          "    environment:",
          "      - API_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz123456",
          "      - DEBUG=true",
          '    password: "QwErTy1234567890UiOpAsDfGh"',
          "",
        ].join("\n"),
      );
      repo.write(
        "wrangler.toml",
        [
          "[vars]",
          'API_TOKEN = "AbCdEfGh1234567890IjKlMnOp"',
          'STRIPE = "sk_live_1234567890abcdef"',
          "",
        ].join("\n"),
      );
      repo.write(
        "config.json",
        [
          "{",
          '  "apiKey": "Zq8vN2mK9pL4xR7tW1yB6cF3",',
          '  "token": "sk_live_1234567890abcdef"',
          "}",
          "",
        ].join("\n"),
      );
      repo.write(
        "settings.ini",
        "password = Zq8vN2mK9pL4xR7tW1yB6cF3 ; comment\n",
      );
      repo.write(
        "deploy.sh",
        'export GITHUB_TOKEN="ghp_abcdefghijklmnopqrstuvwxyz123456"\n',
      );
      repo.write("Dockerfile", "ENV API_KEY=Zq8vN2mK9pL4xR7tW1yB6cF3\n");
      repo.write(
        "cert.pem",
        [
          "-----BEGIN PRIVATE KEY-----",
          "MIIEvQIBADANBgkqhkiG9w0BAQEF",
          "-----END PRIVATE KEY-----",
          "",
        ].join("\n"),
      );

      const report = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
      });

      expect(report.findings.map((f) => [f.file, f.line, f.message, f.excerpt])).toEqual([
        [".env", 1, "High-entropy string literal assigned to `DB_PASSWORD`", "DB_PASSWORD=[REDACTED]"],
        [".env", 2, "Hardcoded AWS access key ID detected", "AWS_KEY=[REDACTED]"],
        ["Dockerfile", 1, "High-entropy string literal assigned to `API_KEY`", "ENV API_KEY=[REDACTED]"],
        ["cert.pem", 1, "Hardcoded private key header detected", "[REDACTED]"],
        ["config.json", 2, "High-entropy string literal assigned to `apiKey`", '"apiKey": "[REDACTED]",'],
        ["config.json", 3, "Hardcoded Stripe live secret key detected", '"token": "[REDACTED]"'],
        ["deploy.sh", 1, "Hardcoded GitHub token detected", 'export GITHUB_TOKEN="[REDACTED]"'],
        [
          "docker-compose.yml",
          4,
          "Hardcoded GitHub token detected",
          "- API_TOKEN=[REDACTED]",
        ],
        [
          "docker-compose.yml",
          6,
          "High-entropy string literal assigned to `password`",
          'password: "[REDACTED]"',
        ],
        [
          "settings.ini",
          1,
          "High-entropy string literal assigned to `password`",
          "password = [REDACTED] ; comment",
        ],
        [
          "wrangler.toml",
          2,
          "High-entropy string literal assigned to `API_TOKEN`",
          'API_TOKEN = "[REDACTED]"',
        ],
        ["wrangler.toml", 3, "Hardcoded Stripe live secret key detected", 'STRIPE = "[REDACTED]"'],
      ]);

      expect(
        hasLeak(report.findings, [
          "Zq8vN2mK9pL4xR7tW1yB6cF3",
          "QwErTy1234567890UiOpAsDfGh",
          "AbCdEfGh1234567890IjKlMnOp",
          "AKIAIOSFODNN7EXAMPLE",
          "ghp_abcdefghijklmnopqrstuvwxyz123456",
          "sk_live_1234567890abcdef",
          "-----BEGIN PRIVATE KEY-----",
        ]),
      ).toBe(false);
      expect(report.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("ignores placeholder values and UUIDs in config files", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".env",
        [
          "PLACEHOLDER_SECRET=your_key_here_1234567890abcdef",
          "EXAMPLE_TOKEN=example_1234567890abcdef",
          "DUMMY_PASSWORD=dummy_1234567890abcdef",
          "UUID_SECRET=550e8400-e29b-41d4-a716-446655440000",
          "SHORT_SECRET=abc123",
          "DEBUG=true",
          "",
        ].join("\n"),
      );
      repo.write(
        "placeholder.json",
        '{"token": "example_token_1234567890abcdef", "secret": "xxxxxxxxxxxxxxxxxxxx"}\n',
      );
      const report = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
      });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});

describe("security/hardcoded-secret: added lines, suppressions, config and CLI", () => {
  test("checks only added lines in JS and config files", async () => {
    const repo = createRepo();
    try {
      repo.write("src/app.ts", 'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";\n');
      repo.write(".env", "DB_PASSWORD=Zq8vN2mK9pL4xR7tW1yB6cF3\n");
      repo.commit("base");

      repo.write(
        "src/app.ts",
        'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";\nexport const ok = true;\n',
      );
      repo.write(".env", "DB_PASSWORD=Zq8vN2mK9pL4xR7tW1yB6cF3\nDEBUG=true\n");
      const appended = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
      });
      expect(appended.findings).toEqual([]);

      repo.write(
        "src/app.ts",
        'const apiKey = "AaBbCc112233445566778899XxYyZz";\nexport const ok = true;\n',
      );
      repo.write(".env", "DB_PASSWORD=NnMm1234567890QqWwEeRrTt\nDEBUG=true\n");
      const modified = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
      });
      expect(modified.findings.map((f) => [f.file, f.line])).toEqual([
        [".env", 1],
        ["src/app.ts", 1],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("deletion-only changes produce no findings", async () => {
    const repo = createRepo();
    try {
      repo.write("src/removed.ts", 'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";\n');
      repo.write(".env", "DB_PASSWORD=Zq8vN2mK9pL4xR7tW1yB6cF3\nKEEP=1\n");
      repo.commit("base");
      repo.write("src/removed.ts", "export const ok = 1;\n");
      repo.write(".env", "KEEP=1\n");
      const report = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
      });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });

  test("inline suppressions hide findings and reasonless ones fail strict mode", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line security/hardcoded-secret -- vetted non-secret",
          'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";',
          "",
        ].join("\n"),
      );
      const normal = await runPreCommit({ cwd: repo.dir, only: ["security/hardcoded-secret"] });
      expect(normal.findings).toEqual([]);
      const strictWithReason = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
        strict: true,
      });
      expect(strictWithReason.findings).toEqual([]);
      expect(strictWithReason.exitCode).toBe(0);

      repo.write(
        "src/app.ts",
        [
          "// commit-sniffer-ignore-next-line security/hardcoded-secret",
          'const apiKey = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";',
          "",
        ].join("\n"),
      );
      const nonStrict = await runPreCommit({ cwd: repo.dir, only: ["security/hardcoded-secret"] });
      expect(nonStrict.findings).toEqual([]);
      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["security/hardcoded-secret"],
        strict: true,
      });
      expect(strict.findings.map((f) => f.ruleId)).toEqual(["suppression/no-reason"]);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });

  test("severity overrides and CLI output redact secrets and expose explain docs", () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "security/hardcoded-secret": "warn" } }),
      );
      repo.commit("config");
      const token = "ghp_abcdefghijklmnopqrstuvwxyz123456";
      repo.write("src/app.ts", `const token = "${token}";\n`);
      repo.write(".env", "DB_PASSWORD=Zq8vN2mK9pL4xR7tW1yB6cF3\n");

      const pretty = runCli(repo.dir, [
        "--only",
        "security/hardcoded-secret",
        "--no-color",
      ]);
      expect(pretty.status).toBe(0);
      expect(pretty.stdout).toContain("src/app.ts");
      expect(pretty.stdout).toContain("security/hardcoded-secret");
      expect(pretty.stdout).toContain("Hardcoded GitHub token detected");
      expect(pretty.stdout).toContain("High-entropy string literal assigned to `DB_PASSWORD`");
      expect(pretty.stdout).toContain("[REDACTED]");
      expect(pretty.stdout).not.toContain(token);
      expect(pretty.stdout).not.toContain("Zq8vN2mK9pL4xR7tW1yB6cF3");
      expect(pretty.stdout).toContain("✔ 0 errors, 2 warnings  (exit 0)");

      const strict = runCli(repo.dir, [
        "--only",
        "security/hardcoded-secret",
        "--strict",
        "--no-color",
      ]);
      expect(strict.status).toBe(1);
      expect(strict.stdout).toContain("✖ 0 errors, 2 warnings  (exit 1, strict)");

      const agent = runCli(repo.dir, ["--only", "security/hardcoded-secret", "--agent"]);
      expect(agent.status).toBe(0);
      expect(agent.stdout).not.toContain(token);
      const report = JSON.parse(agent.stdout) as RunReport;
      expect(report.findings).toHaveLength(2);
      expect(report.findings.every((f) => f.excerpt?.includes("[REDACTED]"))).toBe(true);

      const explain = runCli(repo.dir, ["explain", "security/hardcoded-secret", "--no-color"]);
      expect(explain.status).toBe(0);
      expect(explain.stdout).toContain("security/hardcoded-secret — Security");
      expect(explain.stdout).toContain("Shannon entropy");
      expect(explain.stdout).toContain("AKIA");
      expect(explain.stdout).toContain("your_key_here");
      expect(explain.stdout).toContain("Remediation:");
    } finally {
      repo.cleanup();
    }
  });

  test("respects severity off", async () => {
    const repo = createRepo();
    try {
      repo.write(
        ".commit-snifferrc.json",
        JSON.stringify({ rules: { "security/hardcoded-secret": "off" } }),
      );
      repo.commit("config");
      repo.write("src/app.ts", 'const token = "ghp_abcdefghijklmnopqrstuvwxyz123456";\n');
      const report = await runPreCommit({ cwd: repo.dir, only: ["security/hardcoded-secret"] });
      expect(report.findings).toEqual([]);
    } finally {
      repo.cleanup();
    }
  });
});
