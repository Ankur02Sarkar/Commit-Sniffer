import { describe, expect, test } from "bun:test";
import {
  detectConfigFileKind,
  extractConfigValues,
  type ConfigValueEntry,
} from "../src/context/config-values.js";

function summary(entries: ConfigValueEntry[]): Array<{ key: string | null; value: string }> {
  return entries.map(({ key, value }) => ({ key, value }));
}

function rawSlice(line: string, entries: ConfigValueEntry[]): string[] {
  return entries.map((entry) => line.slice(entry.start, entry.end));
}

describe("detectConfigFileKind", () => {
  test("recognizes supported config formats", () => {
    expect(detectConfigFileKind(".env")).toBe("dotenv");
    expect(detectConfigFileKind(".env.local")).toBe("dotenv");
    expect(detectConfigFileKind(".env.example")).toBe("dotenv");
    expect(detectConfigFileKind("config/prod.env")).toBe("dotenv");
    expect(detectConfigFileKind(".envrc")).toBe("shell");
    expect(detectConfigFileKind("docker-compose.yml")).toBe("yaml");
    expect(detectConfigFileKind("k8s/deploy.yaml")).toBe("yaml");
    expect(detectConfigFileKind("wrangler.toml")).toBe("toml");
    expect(detectConfigFileKind("config.json")).toBe("json");
    expect(detectConfigFileKind("settings.ini")).toBe("ini");
    expect(detectConfigFileKind("app.properties")).toBe("ini");
    expect(detectConfigFileKind("app.conf")).toBe("ini");
    expect(detectConfigFileKind("app.cfg")).toBe("ini");
    expect(detectConfigFileKind("deploy.sh")).toBe("shell");
    expect(detectConfigFileKind("run.bash")).toBe("shell");
    expect(detectConfigFileKind("Dockerfile")).toBe("dockerfile");
    expect(detectConfigFileKind("Dockerfile.prod")).toBe("dockerfile");
    expect(detectConfigFileKind("cert.pem")).toBe("pem");
    expect(detectConfigFileKind("server.key")).toBe("pem");
  });

  test("ignores lockfiles and non-config files", () => {
    expect(detectConfigFileKind("bun.lock")).toBeNull();
    expect(detectConfigFileKind("package-lock.json")).toBeNull();
    expect(detectConfigFileKind("pnpm-lock.yaml")).toBeNull();
    expect(detectConfigFileKind("src/app.ts")).toBeNull();
    expect(detectConfigFileKind("README.md")).toBeNull();
    expect(detectConfigFileKind("environment.ts")).toBeNull();
  });
});

describe("extractConfigValues: dotenv and shell", () => {
  test("parses assignments, export, quotes and inline comments", () => {
    const lines = [
      'API_KEY="secret-value"',
      "export DB_PASSWORD='quoted value' # comment",
      "TOKEN=plain-value # trailing comment",
      "HASH=abc#def",
      "EMPTY=",
      "# COMMENT=ignored",
      "NOT_AN_ASSIGNMENT",
      "  SPACED = spacedValue  ",
    ];
    expect(summary(extractConfigValues("dotenv", lines[0]!))).toEqual([
      { key: "API_KEY", value: "secret-value" },
    ]);
    expect(summary(extractConfigValues("dotenv", lines[1]!))).toEqual([
      { key: "DB_PASSWORD", value: "quoted value" },
    ]);
    expect(summary(extractConfigValues("dotenv", lines[2]!))).toEqual([
      { key: "TOKEN", value: "plain-value" },
    ]);
    expect(summary(extractConfigValues("dotenv", lines[3]!))).toEqual([
      { key: "HASH", value: "abc#def" },
    ]);
    expect(extractConfigValues("dotenv", lines[4]!)).toEqual([]);
    expect(extractConfigValues("dotenv", lines[5]!)).toEqual([]);
    expect(extractConfigValues("dotenv", lines[6]!)).toEqual([]);
    expect(summary(extractConfigValues("dotenv", lines[7]!))).toEqual([
      { key: "SPACED", value: "spacedValue" },
    ]);

    // Value spans slice back to the raw value text (for redaction).
    expect(rawSlice(lines[0]!, extractConfigValues("dotenv", lines[0]!))).toEqual(["secret-value"]);
    expect(rawSlice(lines[1]!, extractConfigValues("dotenv", lines[1]!))).toEqual(["quoted value"]);
    expect(rawSlice(lines[2]!, extractConfigValues("dotenv", lines[2]!))).toEqual(["plain-value"]);
  });

  test("shell scripts allow export and unquoted assignments", () => {
    const line = 'export GITHUB_TOKEN="ghp_abcdefghijklmnop"';
    expect(summary(extractConfigValues("shell", line))).toEqual([
      { key: "GITHUB_TOKEN", value: "ghp_abcdefghijklmnop" },
    ]);
    expect(summary(extractConfigValues("shell", "LOCAL=value # note"))).toEqual([
      { key: "LOCAL", value: "value" },
    ]);
    expect(extractConfigValues("shell", "echo KEY=value")).toEqual([]);
    expect(extractConfigValues("shell", "# KEY=value")).toEqual([]);
  });
});

describe("extractConfigValues: json", () => {
  test("parses single and inline pairs with decoded values", () => {
    const line = '  {"apiKey": "AbC123", "token": "x\\"y", "empty": ""}';
    const entries = extractConfigValues("json", line);
    expect(summary(entries)).toEqual([
      { key: "apiKey", value: "AbC123" },
      { key: "token", value: 'x"y' },
    ]);
    // Raw spans are inside the quotes (including escapes) for safe redaction.
    expect(entries.map((entry) => line.slice(entry.start, entry.end))).toEqual([
      "AbC123",
      'x\\"y',
    ]);
  });

  test("ignores non-string JSON lines", () => {
    expect(extractConfigValues("json", '  "count": 3,')).toEqual([]);
    expect(extractConfigValues("json", '  "nested": {')).toEqual([]);
    expect(extractConfigValues("json", '  "flag": true,')).toEqual([]);
  });
});

describe("extractConfigValues: yaml", () => {
  test("parses mappings, quoted values, inline comments and env list entries", () => {
    const mapping = '    password: "AbC123" # note';
    expect(summary(extractConfigValues("yaml", mapping))).toEqual([
      { key: "password", value: "AbC123" },
    ]);
    expect(rawSlice(mapping, extractConfigValues("yaml", mapping))).toEqual(["AbC123"]);

    const plain = "  api_key: plainValue # comment";
    expect(summary(extractConfigValues("yaml", plain))).toEqual([
      { key: "api_key", value: "plainValue" },
    ]);

    const listEnv = "      - API_TOKEN=ghp_abcdefghij";
    expect(summary(extractConfigValues("yaml", listEnv))).toEqual([
      { key: "API_TOKEN", value: "ghp_abcdefghij" },
    ]);

    const listMap = "  - password: secretValue";
    expect(summary(extractConfigValues("yaml", listMap))).toEqual([
      { key: "password", value: "secretValue" },
    ]);

    const bareList = "  - value1";
    expect(summary(extractConfigValues("yaml", bareList))).toEqual([
      { key: null, value: "value1" },
    ]);

    expect(extractConfigValues("yaml", "# password: nope")).toEqual([]);
    expect(extractConfigValues("yaml", "---")).toEqual([]);
    expect(extractConfigValues("yaml", "services:")).toEqual([]);
    expect(extractConfigValues("yaml", "  password:")).toEqual([]);
  });
});

describe("extractConfigValues: toml, ini, dockerfile, pem", () => {
  test("toml", () => {
    const line = 'API_TOKEN = "AbC123" # note';
    expect(summary(extractConfigValues("toml", line))).toEqual([
      { key: "API_TOKEN", value: "AbC123" },
    ]);
    expect(rawSlice(line, extractConfigValues("toml", line))).toEqual(["AbC123"]);
    expect(summary(extractConfigValues("toml", "'literal.key' = 'val'"))).toEqual([
      { key: "literal.key", value: "val" },
    ]);
    expect(extractConfigValues("toml", "[vars]")).toEqual([]);
    expect(extractConfigValues("toml", "# API_TOKEN = 'x'")).toEqual([]);
  });

  test("ini / properties", () => {
    const line = "password = secretValue ; comment";
    expect(summary(extractConfigValues("ini", line))).toEqual([
      { key: "password", value: "secretValue" },
    ]);
    expect(summary(extractConfigValues("ini", "api.key: value"))).toEqual([
      { key: "api.key", value: "value" },
    ]);
    expect(extractConfigValues("ini", "[section]")).toEqual([]);
    expect(extractConfigValues("ini", "; password=secret")).toEqual([]);
    expect(extractConfigValues("ini", "# password=secret")).toEqual([]);
  });

  test("dockerfile", () => {
    expect(summary(extractConfigValues("dockerfile", "ENV API_KEY=secretValue"))).toEqual([
      { key: "API_KEY", value: "secretValue" },
    ]);
    expect(summary(extractConfigValues("dockerfile", 'ARG TOKEN="quoted value"'))).toEqual([
      { key: "TOKEN", value: "quoted value" },
    ]);
    expect(summary(extractConfigValues("dockerfile", "ENV PASSWORD spacedValue"))).toEqual([
      { key: "PASSWORD", value: "spacedValue" },
    ]);
    expect(extractConfigValues("dockerfile", "# ENV API_KEY=secret")).toEqual([]);
    expect(extractConfigValues("dockerfile", "RUN echo hi")).toEqual([]);
  });

  test("pem", () => {
    const line = "  -----BEGIN RSA PRIVATE KEY-----";
    expect(summary(extractConfigValues("pem", line))).toEqual([
      { key: null, value: "-----BEGIN RSA PRIVATE KEY-----" },
    ]);
    expect(rawSlice(line, extractConfigValues("pem", line))).toEqual([
      "-----BEGIN RSA PRIVATE KEY-----",
    ]);
    expect(extractConfigValues("pem", "   ")).toEqual([]);
  });
});
