export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";

/** Packages published less than this many days ago are flagged in --network mode. */
export const NEW_PACKAGE_MAX_AGE_DAYS = 7;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const NEW_PACKAGE_MAX_AGE_MS = NEW_PACKAGE_MAX_AGE_DAYS * DAY_MS;

export const REGISTRY_URL_ENV_VARS = [
  "COMMIT_SNIFFER_NPM_REGISTRY",
  "npm_config_registry",
  "NPM_CONFIG_REGISTRY",
] as const;

export interface NpmVersionMetadata {
  name?: string;
  version?: string;
  deprecated?: string | boolean;
  scripts?: Record<string, unknown>;
  dist?: {
    attestations?: unknown;
    provenance?: unknown;
    [key: string]: unknown;
  };
  provenance?: unknown;
  [key: string]: unknown;
}

export interface NpmPackument {
  name?: string;
  "dist-tags"?: Record<string, unknown>;
  versions?: Record<string, unknown>;
  time?: Record<string, unknown>;
  deprecated?: string | boolean;
  [key: string]: unknown;
}

export interface NpmRegistryClientOptions {
  registryUrl?: string;
  /** Optional fetch implementation (defaults to globalThis.fetch at call time). */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface NpmRegistryClient {
  registryUrl: string;
  /** Fetch and cache a package packument; resolves undefined on any failure. */
  fetchPackage(packageName: string): Promise<NpmPackument | undefined>;
}

/**
 * Resolve the npm registry base URL. Explicit env vars override the configured
 * value, which overrides the public npm registry.
 */
export function resolveRegistryUrl(
  configured?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  for (const key of REGISTRY_URL_ENV_VARS) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  if (typeof configured === "string" && configured.trim() !== "") return configured.trim();
  return DEFAULT_NPM_REGISTRY;
}

/** Create a per-run npm registry client with an in-memory packument cache. */
export function createNpmRegistryClient(
  options: NpmRegistryClientOptions = {},
): NpmRegistryClient {
  const registryUrl = resolveRegistryUrl(options.registryUrl, options.env);
  const baseUrl = registryUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 5000;
  const cache = new Map<string, Promise<NpmPackument | undefined>>();

  return {
    registryUrl,
    fetchPackage(packageName: string): Promise<NpmPackument | undefined> {
      const key = packageName.trim();
      if (key === "") return Promise.resolve(undefined);

      const cached = cache.get(key);
      if (cached !== undefined) return cached;

      const promise = fetchPackument(key);
      cache.set(key, promise);
      return promise;
    },
  };

  async function fetchPackument(packageName: string): Promise<NpmPackument | undefined> {
    const url = `${baseUrl}/${encodePackageName(packageName)}`;
    try {
      const fetchImpl = options.fetchImpl ?? globalThis.fetch;
      if (typeof fetchImpl !== "function") return undefined;
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(timeoutMs)
          : undefined;
      const init: RequestInit = {
        headers: { Accept: "application/json" },
        ...(signal !== undefined ? { signal } : {}),
      };
      const response = await fetchImpl(url, init);
      if (response === null || typeof response !== "object") return undefined;
      if (response.ok === false) return undefined;
      const json = (response as { json?: unknown }).json;
      if (typeof json !== "function") return undefined;
      const data: unknown = await (json as () => Promise<unknown>).call(response);
      return isRecord(data) ? (data as NpmPackument) : undefined;
    } catch {
      return undefined;
    }
  }
}

function encodePackageName(name: string): string {
  const encoded = name.startsWith("@")
    ? `@${encodeURIComponent(name.slice(1))}`
    : encodeURIComponent(name);
  return encoded.replace(/%2F/gi, "%2f");
}

/** True when a dependency specifier refers to a registry version/tag rather than local/git code. */
export function isRegistryVersionSpec(spec: string): boolean {
  const value = spec.trim().toLowerCase();
  if (value === "") return false;
  if (value.includes("/")) return false; // git shorthand, URLs, local paths
  const nonRegistryPrefixes = [
    "workspace:",
    "file:",
    "link:",
    "portal:",
    "patch:",
    "npm:",
    "git+",
    "git://",
    "github:",
    "gitlab:",
    "bitbucket:",
    "http://",
    "https://",
    "ssh://",
    "git@",
  ];
  return !nonRegistryPrefixes.some((prefix) => value.startsWith(prefix));
}

/**
 * Pick the version metadata to inspect for a dependency specifier.
 * Supports exact versions, ^/~ ranges (highest matching major/minor), dist tags,
 * and falls back to `dist-tags.latest` then the highest available version.
 */
export function selectNpmVersion(
  packument: NpmPackument,
  spec: string,
): { version: string; metadata: NpmVersionMetadata } | undefined {
  const versions = isRecord(packument.versions) ? packument.versions : {};
  const keys = Object.keys(versions);
  if (keys.length === 0) return undefined;

  const metaFor = (key: string): NpmVersionMetadata | undefined => {
    const value = versions[key];
    return isRecord(value) ? (value as NpmVersionMetadata) : undefined;
  };

  const trimmed = spec.trim();
  const distTags = isRecord(packument["dist-tags"]) ? packument["dist-tags"] : {};
  const candidates: string[] = [];

  const tagged = distTags[trimmed];
  if (typeof tagged === "string") candidates.push(tagged);

  const rangeMatch = /^([\^~])\s*(\d+)\.(\d+)\.(\d+)/.exec(trimmed);
  if (rangeMatch !== null) {
    const operator = rangeMatch[1];
    const major = Number(rangeMatch[2]);
    const minor = Number(rangeMatch[3]);
    const matching = keys.filter((key) => {
      const parsed = parseSimpleVersion(key);
      if (parsed === null) return false;
      if (operator === "~") return parsed[0] === major && parsed[1] === minor;
      return parsed[0] === major;
    });
    const best = matching.sort(compareVersionsDesc)[0];
    if (best !== undefined) candidates.push(best);
  }

  const cleaned = trimmed.replace(/^[\^~=v\s]+/, "");
  if (cleaned !== "" && isRecord(versions[cleaned])) candidates.push(cleaned);

  const semverMatch = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(trimmed);
  if (semverMatch !== null) {
    const found = semverMatch[1] as string;
    if (isRecord(versions[found])) candidates.push(found);
  }

  const latest = distTags.latest;
  if (typeof latest === "string") candidates.push(latest);

  for (const version of candidates) {
    const metadata = metaFor(version);
    if (metadata !== undefined) return { version, metadata };
  }

  const fallback = keys.sort(compareVersionsDesc)[0] as string;
  const metadata = metaFor(fallback);
  return metadata !== undefined ? { version: fallback, metadata } : undefined;
}

function parseSimpleVersion(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  const length = Math.max(pa.numbers.length, pb.numbers.length);
  for (let i = 0; i < length; i++) {
    const diff = (pb.numbers[i] ?? 0) - (pa.numbers[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return -1;
  if (pb.prerelease === null) return 1;
  return pa.prerelease < pb.prerelease ? 1 : -1;
}

function parseVersionParts(version: string): { numbers: number[]; prerelease: string | null } {
  const stripped = version.trim().replace(/^v/, "");
  const dash = stripped.indexOf("-");
  const core = dash === -1 ? stripped : stripped.slice(0, dash);
  const prerelease = dash === -1 ? null : stripped.slice(dash + 1);
  const numbers = core.split(".").map((part) => {
    const parsed = Number.parseInt(part, 10);
    return Number.isNaN(parsed) ? 0 : parsed;
  });
  return { numbers, prerelease };
}

/** Deprecation message for a version (or packument top level); null when not deprecated. */
export function getDeprecationText(
  metadata: NpmVersionMetadata,
  packument?: NpmPackument,
): string | null {
  const value = metadata.deprecated ?? packument?.deprecated;
  if (value === true) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  return null;
}

/** Epoch milliseconds when the given version was published (falls back to time.created). */
export function getVersionPublishTimeMs(
  packument: NpmPackument,
  version: string,
): number | undefined {
  const time = isRecord(packument.time) ? packument.time : undefined;
  if (time === undefined) return undefined;
  const candidates = [time[version], time.created];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

/** True when version metadata carries an npm provenance/attestation record. */
export function hasProvenance(metadata: NpmVersionMetadata): boolean {
  const dist = metadata.dist;
  if (isRecord(dist)) {
    const attestations = dist.attestations;
    if (isRecord(attestations)) {
      if (
        attestations.provenance !== undefined &&
        attestations.provenance !== null &&
        attestations.provenance !== false
      ) {
        return true;
      }
      if (typeof attestations.url === "string" && attestations.url.trim() !== "") {
        return true;
      }
    } else if (typeof attestations === "string" && attestations.trim() !== "") {
      return true;
    }
    if (dist.provenance !== undefined && dist.provenance !== null && dist.provenance !== false) {
      return true;
    }
  }
  return metadata.provenance !== undefined && metadata.provenance !== null && metadata.provenance !== false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
