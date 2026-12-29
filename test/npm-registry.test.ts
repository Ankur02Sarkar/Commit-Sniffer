import { describe, expect, test } from "bun:test";
import {
  DEFAULT_NPM_REGISTRY,
  NEW_PACKAGE_MAX_AGE_DAYS,
  createNpmRegistryClient,
  getDeprecationText,
  getVersionPublishTimeMs,
  hasProvenance,
  isRegistryVersionSpec,
  resolveRegistryUrl,
  selectNpmVersion,
  type NpmPackument,
} from "../src/context/npm-registry.js";
import { parseUserConfig } from "../src/index.js";

describe("resolveRegistryUrl", () => {
  test("uses the public registry by default and configured value second", () => {
    expect(resolveRegistryUrl(undefined, {})).toBe(DEFAULT_NPM_REGISTRY);
    expect(resolveRegistryUrl("  ", {})).toBe(DEFAULT_NPM_REGISTRY);
    expect(resolveRegistryUrl("https://config.example/npm", {})).toBe(
      "https://config.example/npm",
    );
  });

  test("environment variables override the configured URL", () => {
    expect(
      resolveRegistryUrl("https://config.example", { npm_config_registry: "https://npm-env.example" }),
    ).toBe("https://npm-env.example");
    expect(
      resolveRegistryUrl("https://config.example", { NPM_CONFIG_REGISTRY: "https://upper.example" }),
    ).toBe("https://upper.example");
    expect(
      resolveRegistryUrl("https://config.example", {
        npm_config_registry: "https://npm-env.example",
        COMMIT_SNIFFER_NPM_REGISTRY: "https://commit-sniffer.example",
      }),
    ).toBe("https://commit-sniffer.example");
    expect(
      resolveRegistryUrl("https://config.example", { COMMIT_SNIFFER_NPM_REGISTRY: "  " }),
    ).toBe("https://config.example");
  });
});

describe("createNpmRegistryClient", () => {
  test("fetches packuments, encodes scoped names and caches per package", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      calls.push({ url, init });
      return {
        ok: true,
        json: async () => ({ name: "pkg", versions: { "1.0.0": { version: "1.0.0" } } }),
      } as Response;
    }) as unknown as typeof fetch;

    const client = createNpmRegistryClient({
      registryUrl: "https://registry.test///",
      fetchImpl,
    });
    expect(client.registryUrl).toBe("https://registry.test///");

    const first = await client.fetchPackage("left-pad");
    const second = await client.fetchPackage("left-pad");
    const scoped = await client.fetchPackage("@scope/native");
    expect(first).toEqual({ name: "pkg", versions: { "1.0.0": { version: "1.0.0" } } });
    expect(second).toBe(first);
    expect(scoped).toEqual(first);
    expect(calls.map((call) => call.url)).toEqual([
      "https://registry.test/left-pad",
      "https://registry.test/@scope%2fnative",
    ]);
    expect(calls[0]!.init?.headers).toEqual({ Accept: "application/json" });
    expect(calls[0]!.init?.signal).toBeDefined();
  });

  test("uses env URL override when constructed", () => {
    const client = createNpmRegistryClient({
      registryUrl: "https://config.example",
      env: { COMMIT_SNIFFER_NPM_REGISTRY: "https://env.example/" },
      fetchImpl: (async () => ({ ok: true, json: async () => ({}) }) as Response) as unknown as unknown as typeof fetch,
    });
    expect(client.registryUrl).toBe("https://env.example/");
  });

  test("degrades to undefined on HTTP, network, JSON and shape failures and caches them", async () => {
    let count = 0;
    let mode: "http-error" | "reject" | "bad-json" | "non-object" | "null-response" | "no-json-method" =
      "http-error";
    const fetchImpl = (async () => {
      count++;
      if (mode === "reject") throw new Error("network down");
      if (mode === "bad-json") {
        return { ok: true, json: async () => { throw new Error("bad json"); } } as unknown as Response;
      }
      if (mode === "non-object") {
        return { ok: true, json: async () => ["array"] } as unknown as Response;
      }
      if (mode === "null-response") return null as unknown as Response;
      if (mode === "no-json-method") return { ok: true } as unknown as Response;
      return { ok: false, status: 404, json: async () => ({ error: "not found" }) } as Response;
    }) as unknown as typeof fetch;

    for (const nextMode of [
      "http-error",
      "reject",
      "bad-json",
      "non-object",
      "null-response",
      "no-json-method",
    ] as const) {
      mode = nextMode;
      const client = createNpmRegistryClient({ registryUrl: "https://registry.test", fetchImpl });
      const before = count;
      expect(await client.fetchPackage(`pkg-${nextMode}`)).toBeUndefined();
      expect(await client.fetchPackage(`pkg-${nextMode}`)).toBeUndefined();
      expect(count - before).toBe(1);
    }

    const client = createNpmRegistryClient({ registryUrl: "https://registry.test", fetchImpl });
    expect(await client.fetchPackage("   ")).toBeUndefined();
  });

  test("uses globalThis.fetch at call time when no fetchImpl is given", async () => {
    const original = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return { ok: true, json: async () => ({ name: "global-pkg" }) } as Response;
    }) as unknown as typeof fetch;
    try {
      const client = createNpmRegistryClient({ registryUrl: "https://global.test" });
      expect(await client.fetchPackage("global-pkg")).toEqual({ name: "global-pkg" });
      expect(urls).toEqual(["https://global.test/global-pkg"]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("isRegistryVersionSpec", () => {
  test("accepts registry versions/ranges/tags and rejects local/git specs", () => {
    for (const spec of [
      "1.2.3",
      "^1.2.3",
      "~1.2.3",
      ">=1.0.0 <2.0.0",
      "latest",
      "next",
      "*",
      "1.x",
      "1.0.0-beta.1",
    ]) {
      expect(isRegistryVersionSpec(spec)).toBe(true);
    }
    for (const spec of [
      "",
      "   ",
      "workspace:*",
      "file:../pkg",
      "link:../pkg",
      "portal:../pkg",
      "patch:drizzle-orm@2.0.0#./fix.patch",
      "npm:other@1.0.0",
      "git+https://github.com/user/repo.git",
      "git://github.com/user/repo.git",
      "github:user/repo",
      "gitlab:user/repo",
      "bitbucket:user/repo",
      "https://example.com/pkg.tgz",
      "ssh://git@example.com/repo",
      "git@github.com:user/repo.git",
      "user/repo",
    ]) {
      expect(isRegistryVersionSpec(spec)).toBe(false);
    }
  });
});

describe("selectNpmVersion", () => {
  const packument: NpmPackument = {
    name: "demo",
    "dist-tags": { latest: "2.0.0", next: "2.1.0-beta.1" },
    versions: {
      "1.0.0": { version: "1.0.0", tag: "one" },
      "1.2.0": { version: "1.2.0", tag: "one-two" },
      "1.10.0": { version: "1.10.0", tag: "one-ten" },
      "2.0.0": { version: "2.0.0", tag: "two" },
      "2.1.0-beta.1": { version: "2.1.0-beta.1", tag: "beta" },
    },
  };

  test("selects exact, range, tag and fallback versions", () => {
    expect(selectNpmVersion(packument, "1.0.0")?.version).toBe("1.0.0");
    expect(selectNpmVersion(packument, "^1.0.0")?.version).toBe("1.10.0");
    expect(selectNpmVersion(packument, "~1.0.0")?.version).toBe("1.0.0");
    expect(selectNpmVersion(packument, "~1.2.0")?.version).toBe("1.2.0");
    expect(selectNpmVersion(packument, "latest")?.version).toBe("2.0.0");
    expect(selectNpmVersion(packument, "next")?.version).toBe("2.1.0-beta.1");
    expect(selectNpmVersion(packument, "^3.0.0")?.version).toBe("2.0.0");
    expect(selectNpmVersion(packument, ">=1.0.0 <2.0.0")?.version).toBe("1.0.0");
    expect(selectNpmVersion(packument, "=2.0.0")?.version).toBe("2.0.0");
    expect(selectNpmVersion(packument, "v1.2.0")?.version).toBe("1.2.0");
    expect(selectNpmVersion(packument, "^1.0.0")?.metadata.tag).toBe("one-ten");
  });

  test("falls back to highest version and handles empty/invalid versions", () => {
    const noTags: NpmPackument = {
      versions: { "0.5.0": { version: "0.5.0" }, "0.12.0": { version: "0.12.0" } },
    };
    expect(selectNpmVersion(noTags, "^1.0.0")?.version).toBe("0.12.0");

    expect(selectNpmVersion({ versions: {} }, "1.0.0")).toBeUndefined();
    expect(selectNpmVersion({}, "1.0.0")).toBeUndefined();
    expect(
      selectNpmVersion({ versions: { "1.0.0": "not-an-object" } }, "1.0.0"),
    ).toBeUndefined();
  });
});

describe("metadata helpers", () => {
  test("getDeprecationText reads version-level and packument-level deprecations", () => {
    expect(getDeprecationText({ deprecated: "Use new-pkg" })).toBe("Use new-pkg");
    expect(getDeprecationText({ deprecated: "  Use new-pkg  " })).toBe("Use new-pkg");
    expect(getDeprecationText({ deprecated: true })).toBe("");
    expect(getDeprecationText({ deprecated: false })).toBeNull();
    expect(getDeprecationText({ deprecated: "" })).toBeNull();
    expect(getDeprecationText({}, { deprecated: "Top-level reason" })).toBe("Top-level reason");
    expect(getDeprecationText({ deprecated: "Version reason" }, { deprecated: "Top-level" })).toBe(
      "Version reason",
    );
    expect(getDeprecationText({})).toBeNull();
  });

  test("getVersionPublishTimeMs prefers the version timestamp and falls back to created", () => {
    const versionTime = "2026-01-02T00:00:00.000Z";
    const createdTime = "2020-01-01T00:00:00.000Z";
    const expectedVersion = Date.parse(versionTime);
    const expectedCreated = Date.parse(createdTime);

    expect(
      getVersionPublishTimeMs({ time: { "1.0.0": versionTime, created: createdTime } }, "1.0.0"),
    ).toBe(expectedVersion);
    expect(getVersionPublishTimeMs({ time: { created: createdTime } }, "2.0.0")).toBe(
      expectedCreated,
    );
    expect(
      getVersionPublishTimeMs(
        { time: { "1.0.0": "not-a-date", created: createdTime } },
        "1.0.0",
      ),
    ).toBe(expectedCreated);
    expect(getVersionPublishTimeMs({ time: { "1.0.0": "nope" } }, "1.0.0")).toBeUndefined();
    expect(getVersionPublishTimeMs({}, "1.0.0")).toBeUndefined();
    expect(getVersionPublishTimeMs({ time: { "1.0.0": 123 } }, "1.0.0")).toBeUndefined();
  });

  test("hasProvenance recognizes attestations/provenance shapes", () => {
    expect(
      hasProvenance({
        dist: { attestations: { url: "https://registry/-/attestations/x", provenance: { predicateType: "slsa" } } },
      }),
    ).toBe(true);
    expect(hasProvenance({ dist: { attestations: { url: "https://registry/att" } } })).toBe(true);
    expect(hasProvenance({ dist: { attestations: { provenance: true } } })).toBe(true);
    expect(hasProvenance({ dist: { attestations: "https://registry/att" } })).toBe(true);
    expect(hasProvenance({ dist: { provenance: { predicateType: "slsa" } } })).toBe(true);
    expect(hasProvenance({ provenance: true })).toBe(true);

    expect(hasProvenance({ dist: {} })).toBe(false);
    expect(hasProvenance({ dist: { attestations: {} } })).toBe(false);
    expect(hasProvenance({ dist: { attestations: { url: "  " } } })).toBe(false);
    expect(hasProvenance({ dist: { attestations: { provenance: null } } })).toBe(false);
    expect(hasProvenance({})).toBe(false);
  });

  test("deps.registryUrl config parsing, default and validation", () => {
    const defaults = parseUserConfig({});
    expect(defaults.deps.registryUrl).toBe(DEFAULT_NPM_REGISTRY);
    expect(NEW_PACKAGE_MAX_AGE_DAYS).toBe(7);

    const custom = parseUserConfig({ deps: { registryUrl: "  https://npm.internal/proxy  " } });
    expect(custom.deps.registryUrl).toBe("https://npm.internal/proxy");

    expect(() => parseUserConfig({ deps: { registryUrl: "   " } })).toThrow(/Registry URL/);
  });
});
