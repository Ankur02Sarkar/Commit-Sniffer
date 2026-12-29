import { describe, expect, test } from "bun:test";
import {
  entropySecretEntropy,
  findProviderMatches,
  isFixturePath,
  isPlaceholderSecret,
  isSensitiveIdentifier,
  isUuid,
  MIN_SECRET_ENTROPY,
  MIN_SECRET_LENGTH,
  normalizeIdentifierName,
  shannonEntropy,
} from "../src/context/secrets.js";

describe("shannonEntropy", () => {
  test("computes bits per character", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("aaaa")).toBe(0);
    expect(shannonEntropy("ab")).toBe(1);
    expect(shannonEntropy("abcd")).toBe(2);
    expect(shannonEntropy("aabb")).toBe(1);
    expect(shannonEntropy("0011")).toBe(1);
    const random = shannonEntropy("Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1");
    expect(random).toBeGreaterThan(4);
    expect(random).toBeLessThanOrEqual(Math.log2(24));
  });
});

describe("findProviderMatches", () => {
  test("matches each known provider signature", () => {
    const cases: Array<[string, string]> = [
      ["AKIAIOSFODNN7EXAMPLE", "AWS access key ID"],
      ["ASIA1234567890ABCDEF", "AWS access key ID"],
      ["ghp_abcdefghijklmnopqrstuvwxyz123456", "GitHub token"],
      ["gho_abcdefghijklmnopqrstuvwxyz123456", "GitHub token"],
      ["github_pat_11ABCDEFG0123456789_abcdefghij", "GitHub fine-grained token"],
      ["sk_live_51H8xYzAbCdEfGhIjKl", "Stripe live secret key"],
      ["rk_live_51H8xYzAbCdEfGhIjKl", "Stripe live secret key"],
      ["whsec_AbCdEfGh12345678", "Stripe webhook signing secret"],
      ["sk-ant-api03-abcdefgh12345678", "Anthropic API key"],
      ["sk-proj-abc123DEF456ghi789", "OpenAI API key"],
      ["sk-svcacct-abc123DEF456ghi789", "OpenAI API key"],
      ["sk-abcdefghijklmnopqrstuvwxyz0123456789", "OpenAI API key"],
      ["xoxb-1234567890-abcdefghij", "Slack token"],
      ["xoxp-1234567890-abcdefghij", "Slack token"],
      ["https://hooks.slack.com/services/T000/B000/abcdefghijk", "Slack webhook URL"],
      ["-----BEGIN PRIVATE KEY-----", "private key header"],
      ["-----BEGIN RSA PRIVATE KEY-----", "private key header"],
      ["-----BEGIN OPENSSH PRIVATE KEY-----", "private key header"],
    ];
    for (const [value, label] of cases) {
      const matches = findProviderMatches(value);
      expect(matches.map((m) => m.signature.label)).toContain(label);
    }
  });

  test("does not match unrelated values or test-mode keys", () => {
    const safe = [
      "hello world",
      "const password = 'correct horse'",
      "sk_test_1234567890abcdef",
      "ghp_short",
      "AKIA123",
      "-----BEGIN CERTIFICATE-----",
      "https://example.com/token",
      "my-api-key-1234567890",
    ];
    for (const value of safe) {
      expect(findProviderMatches(value)).toEqual([]);
    }
  });

  test("reports match index and text", () => {
    const matches = findProviderMatches("prefix AKIAIOSFODNN7EXAMPLE suffix");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      index: 7,
      match: "AKIAIOSFODNN7EXAMPLE",
    });
  });
});

describe("placeholder, UUID and sensitive identifier helpers", () => {
  test("isUuid", () => {
    expect(isUuid("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
    expect(isUuid("550E8400-E29B-41D4-A716-446655440000")).toBe(true);
    expect(isUuid("550e8400-e29b-41d4-a716-44665544000")).toBe(false);
    expect(isUuid("not-a-uuid")).toBe(false);
  });

  test("isPlaceholderSecret", () => {
    for (const value of [
      "your_key_here",
      "example_secret_1234567890",
      "dummy_value_1234567890",
      "xxxxxxxxxxxxxxxxxxxx",
      "placeholder_1234567890",
      "change_me_1234567890",
    ]) {
      expect(isPlaceholderSecret(value)).toBe(true);
    }
    expect(isPlaceholderSecret("Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1")).toBe(false);
  });

  test("normalizeIdentifierName and isSensitiveIdentifier", () => {
    expect(normalizeIdentifierName("API_KEY")).toBe("apikey");
    expect(normalizeIdentifierName("db-password")).toBe("dbpassword");
    expect(isSensitiveIdentifier("secret")).toBe(true);
    expect(isSensitiveIdentifier("STRIPE_TOKEN")).toBe(true);
    expect(isSensitiveIdentifier("apiKey")).toBe(true);
    expect(isSensitiveIdentifier("API_KEY")).toBe(true);
    expect(isSensitiveIdentifier("db_password")).toBe(true);
    expect(isSensitiveIdentifier("privateKey")).toBe(true);
    expect(isSensitiveIdentifier("passwd")).toBe(true);
    expect(isSensitiveIdentifier("db.secret")).toBe(true);
    expect(isSensitiveIdentifier("username")).toBe(false);
    expect(isSensitiveIdentifier("authKey")).toBe(false);
  });
});

describe("entropySecretEntropy", () => {
  test("accepts long random-looking token strings", () => {
    const random = "Zx9Cv2Bn8Mn4Lk7Jh5Gf3Ds1";
    expect(random.length).toBeGreaterThanOrEqual(MIN_SECRET_LENGTH);
    expect(shannonEntropy(random)).toBeGreaterThanOrEqual(MIN_SECRET_ENTROPY);
    expect(entropySecretEntropy(random)).not.toBeNull();

    const hex = "4f8a2c9e1b7d3056af9c2e8b4d7a1f03";
    expect(entropySecretEntropy(hex)).not.toBeNull();

    const base64url = "AbCdEfGh_1234567890-IjKlMnOpQrStUv";
    expect(entropySecretEntropy(base64url)).not.toBeNull();
  });

  test("rejects short, low-entropy, UUID, placeholder, non-token and single-class values", () => {
    const rejected = [
      "",
      "shortA1b2C3d4",
      "a".repeat(40),
      "abababababababababababababababab",
      "12345678901234567890123456789012",
      "abcdefghijklmnopqrstuvwxyzabcdef",
      "550e8400-e29b-41d4-a716-446655440000",
      "example_secret_1234567890",
      "dummy_secret_1234567890",
      "xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
      "your_key_here_1234567890abcdef",
      "https://example.com/some/very/long/path-12345",
      "this is a long sentence with spaces 123456",
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1",
    ];
    for (const value of rejected) {
      expect(entropySecretEntropy(value)).toBeNull();
    }
  });
});

describe("isFixturePath", () => {
  test("matches fixture directories and fixture-named files", () => {
    expect(isFixturePath("fixtures/secret.ts")).toBe(true);
    expect(isFixturePath("tests/fixtures/env.json")).toBe(true);
    expect(isFixturePath("src/__fixtures__/keys.ts")).toBe(true);
    expect(isFixturePath("testdata/sample.env")).toBe(true);
    expect(isFixturePath("src/data.api.fixture.json")).toBe(true);
    expect(isFixturePath("fixtures.json.ts")).toBe(false);
    expect(isFixturePath("src/fixture.ts")).toBe(false);
    expect(isFixturePath("src/fixtures.ts")).toBe(false);
    expect(isFixturePath("src/app.ts")).toBe(false);
  });
});
