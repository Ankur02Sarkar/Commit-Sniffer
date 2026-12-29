export interface ProviderSignature {
  id: string;
  label: string;
  pattern: RegExp;
}

/** Known provider token signatures (matched against whole string/config values). */
export const PROVIDER_SIGNATURES: readonly ProviderSignature[] = [
  {
    id: "aws-access-key-id",
    label: "AWS access key ID",
    pattern: /\b(?:AKIA|ASIA|AIDA|AROA|AIPA|ANPA|ANVA)[0-9A-Z]{16}\b/,
  },
  {
    id: "github-token",
    label: "GitHub token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/,
  },
  {
    id: "github-fine-grained-token",
    label: "GitHub fine-grained token",
    pattern: /\bgithub_pat_[A-Za-z0-9_]{10,}/,
  },
  {
    id: "stripe-secret-key",
    label: "Stripe live secret key",
    pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{8,}\b/,
  },
  {
    id: "stripe-webhook-secret",
    label: "Stripe webhook signing secret",
    pattern: /\bwhsec_[A-Za-z0-9]{8,}\b/,
  },
  {
    id: "anthropic-api-key",
    label: "Anthropic API key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{8,}\b/,
  },
  {
    id: "openai-api-key",
    label: "OpenAI API key",
    pattern: /\b(?:sk-proj-[A-Za-z0-9_-]{8,}|sk-svcacct-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,})\b/,
  },
  {
    id: "slack-token",
    label: "Slack token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/,
  },
  {
    id: "slack-webhook-url",
    label: "Slack webhook URL",
    pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/,
  },
  {
    id: "private-key-pem",
    label: "private key header",
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/,
  },
];

export interface ProviderMatch {
  signature: ProviderSignature;
  /** UTF-16 index of the match within the scanned value. */
  index: number;
  match: string;
}

/** Find every provider signature matching the given value (one match per signature). */
export function findProviderMatches(value: string): ProviderMatch[] {
  const matches: ProviderMatch[] = [];
  for (const signature of PROVIDER_SIGNATURES) {
    const match = signature.pattern.exec(value);
    if (match === null) continue;
    matches.push({ signature, index: match.index, match: match[0] });
  }
  return matches;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (value.length === 0) return 0;
  const counts = new Map<string, number>();
  let total = 0;
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
    total++;
  }
  let entropy = 0;
  for (const count of counts.values()) {
    const probability = count / total;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PLACEHOLDER_MARKERS = [
  "example",
  "dummy",
  "xxx",
  "your_key_here",
  "your-key-here",
  "yourkeyhere",
  "placeholder",
  "change_me",
  "changeme",
  "replace_me",
  "replaceme",
];

/** True when the value looks like a UUID (ignored by the entropy check). */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** True when the value looks like a placeholder/dummy secret. */
export function isPlaceholderSecret(value: string): boolean {
  const lower = value.toLowerCase();
  return PLACEHOLDER_MARKERS.some((marker) => lower.includes(marker));
}

const SENSITIVE_IDENTIFIER_MARKERS = [
  "secret",
  "token",
  "apikey",
  "password",
  "passwd",
  "privatekey",
];

/** Normalize an identifier/key (strip separators, lowercase) for sensitive-name checks. */
export function normalizeIdentifierName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** True when an identifier or config key suggests it holds a secret. */
export function isSensitiveIdentifier(name: string): boolean {
  const normalized = normalizeIdentifierName(name);
  return SENSITIVE_IDENTIFIER_MARKERS.some((marker) => normalized.includes(marker));
}

export const MIN_SECRET_LENGTH = 20;
export const MIN_SECRET_ENTROPY = 3.5;

/**
 * Shannon entropy heuristic for long random-looking token strings.
 * Returns the entropy when the value qualifies, or null when it should be ignored
 * (too short, not token-shaped, missing letters/digits, UUID, placeholder, low entropy).
 */
export function entropySecretEntropy(value: string): number | null {
  if (value.length < MIN_SECRET_LENGTH) return null;
  if (!/^[A-Za-z0-9+/=_-]+$/.test(value)) return null;
  if (!/[0-9]/.test(value) || !/[A-Za-z]/.test(value)) return null;
  if (isUuid(value) || isPlaceholderSecret(value)) return null;
  const entropy = shannonEntropy(value);
  return entropy >= MIN_SECRET_ENTROPY ? entropy : null;
}

const FIXTURE_DIRECTORIES = new Set(["fixtures", "__fixtures__", "testdata"]);

/** True when the path looks like a test fixture (ignored entirely by the secret rule). */
export function isFixturePath(filePath: string): boolean {
  const segments = filePath.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = (segments[i] ?? "").toLowerCase();
    if (FIXTURE_DIRECTORIES.has(segment)) return true;
  }
  const base = (segments[segments.length - 1] ?? "").toLowerCase();
  return /\.(?:fixture|fixtures)\.[^.]+$/.test(base);
}
