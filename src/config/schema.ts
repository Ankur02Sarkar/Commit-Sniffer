import { z } from "zod";
import { DEFAULT_NPM_REGISTRY } from "../context/npm-registry.js";
import { ConfigError } from "../errors.js";
import {
  BUILTIN_PLUGIN_IDS,
  canonicalPluginId,
  getBuiltinPlugin,
} from "../plugins/registry.js";
import type {
  CustomRuleCheck,
  CustomRuleConfig,
  PluginDefinition,
  ResolvedCustomRule,
  ResolvedPlugin,
} from "../rules/types.js";
import type { Severity } from "../types.js";

/**
 * Every built-in rule ID and its default severity.
 * Rules not listed here are rejected in user configuration.
 */
export const RULE_DEFAULTS = {
  "env/undeclared-var": "error",
  "deps/install-script": "error",
  "deps/unpinned-or-suspicious": "warn",
  "deps/lockfile-drift": "error",
  "security/unsafe-sink": "error",
  "security/hardcoded-secret": "error",
  "scope/sensitive-zone": "warn",
  "scope/blast-radius": "warn",
  "tests/missing-test-update": "warn",
  "tests/test-sabotage": "error",
  "types/type-escape": "warn",
} as const satisfies Record<string, Severity>;

export type RuleId = keyof typeof RULE_DEFAULTS;

export const RULE_IDS = Object.keys(RULE_DEFAULTS) as RuleId[];

export interface SensitiveZone {
  name: string;
  pattern: string;
  requireTests: boolean;
}

export interface EnvConfig {
  sources: string[];
  ignoreVars: string[];
}

export interface DepsConfig {
  allowInstallScripts: string[];
  allowlist: string[];
  blockUnpinned: boolean;
  /** npm registry base URL used when `--network` is passed. */
  registryUrl: string;
}

export interface ScopeConfig {
  maxFiles: number;
  maxLinesAdded: number;
  sensitiveZones: SensitiveZone[];
  /** Extra globs whose touched files count as matching test updates. */
  testPatterns: string[];
}

export interface ResolvedConfig {
  ignore: string[];
  /** Effective severity overrides for built-in, custom and plugin rule IDs. */
  rules: Record<string, Severity>;
  env: EnvConfig;
  deps: DepsConfig;
  scope: ScopeConfig;
  /** All executable non-built-in rules: user customRules followed by plugin rules. */
  customRules: ResolvedCustomRule[];
  /** Enabled plugins/framework packs and the rules they contributed. */
  plugins: ResolvedPlugin[];
}

/** Configuration accepted from `commit-sniffer.config.ts` and friends. */
export interface UserConfig {
  ignore?: string[];
  /** Severity overrides for built-in rule IDs, custom rule IDs, and plugin rule IDs. */
  rules?: Record<string, Severity>;
  env?: Partial<EnvConfig>;
  deps?: Partial<DepsConfig>;
  scope?: {
    maxFiles?: number;
    maxLinesAdded?: number;
    testPatterns?: string[];
    sensitiveZones?: Array<{
      name: string;
      pattern: string;
      requireTests?: boolean;
    }>;
  };
  customRules?: CustomRuleConfig[];
  /**
   * Framework packs / plugins to enable: built-in ids or aliases (`nextjs`,
   * `drizzle`, `cloudflare-workers`) or programmatic `definePlugin` definitions.
   */
  plugins?: Array<string | PluginDefinition>;
}

export const DEFAULT_IGNORE = [
  "**/node_modules/**",
  "**/dist/**",
  "**/coverage/**",
  "**/.git/**",
];

export const DEFAULT_ENV_SOURCES = [
  ".env.example",
  ".env.sample",
  ".env.template",
  "docker-compose.yml",
  "docker-compose.yaml",
  "compose.yml",
  "compose.yaml",
  "wrangler.toml",
];

export const DEFAULT_SENSITIVE_ZONES: SensitiveZone[] = [
  { name: "Authentication", pattern: "src/auth/**", requireTests: true },
  { name: "Billing", pattern: "src/billing/**", requireTests: true },
  { name: "DB Migrations", pattern: "drizzle/**", requireTests: false },
  { name: "CI Workflows", pattern: ".github/workflows/**", requireTests: false },
];

const SeveritySchema = z.enum(["error", "warn", "off"]);

const SensitiveZoneInputSchema = z
  .object({
    name: z.string().min(1),
    pattern: z.string().min(1),
    requireTests: z.boolean().optional(),
  })
  .strict();

const CustomRuleIdSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && value.trim() !== "", {
    message: "Custom rule id must not be empty or have leading/trailing whitespace",
  });

const PluginIdSchema = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value && value.trim() !== "", {
    message: "Plugin id must not be empty or have leading/trailing whitespace",
  });

const CustomRuleInputSchema = z
  .object({
    id: CustomRuleIdSchema,
    severity: SeveritySchema.optional(),
    description: z.string().optional(),
    docs: z.string().optional(),
    category: z.string().optional(),
    matchFiles: z.array(z.string()).optional(),
    check: z.unknown().optional(),
  })
  .passthrough()
  .superRefine((rule, ctx) => {
    if (typeof rule.check !== "function") {
      ctx.addIssue({
        code: "custom",
        path: ["check"],
        message: `Custom rule "${rule.id}" must define a check(ctx) function`,
      });
    }
  });

/** Input shape for an inline plugin definition passed in `plugins`. */
const PluginInputSchema = z
  .object({
    id: PluginIdSchema,
    description: z.string().optional(),
    version: z.string().optional(),
    ignore: z.array(z.string()).optional(),
    rules: z.array(CustomRuleInputSchema),
  })
  .strict();

const CustomRulesSchema = z.array(CustomRuleInputSchema).superRefine((rules, ctx) => {
  const seen = new Set<string>();
  rules.forEach((rule, index) => {
    const id = rule.id;
    if ((RULE_IDS as string[]).includes(id)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "id"],
        message: `Custom rule id "${id}" conflicts with a built-in rule`,
      });
      return;
    }
    if (id === "suppression/no-reason") {
      ctx.addIssue({
        code: "custom",
        path: [index, "id"],
        message: `Custom rule id "${id}" is reserved`,
      });
      return;
    }
    if (seen.has(id)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "id"],
        message: `Duplicate custom rule id "${id}"`,
      });
      return;
    }
    seen.add(id);
  });
});

export const RawConfigSchema = z
  .object({
    ignore: z.array(z.string()).optional(),
    rules: z.record(z.string(), SeveritySchema).optional(),
    env: z
      .object({
        sources: z.array(z.string()).optional(),
        ignoreVars: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    deps: z
      .object({
        allowInstallScripts: z.array(z.string()).optional(),
        allowlist: z.array(z.string()).optional(),
        blockUnpinned: z.boolean().optional(),
        registryUrl: z
          .string()
          .refine((value) => value.trim() !== "", {
            message: "Registry URL must not be empty",
          })
          .optional(),
      })
      .strict()
      .optional(),
    scope: z
      .object({
        maxFiles: z.number().int().positive().optional(),
        maxLinesAdded: z.number().int().positive().optional(),
        testPatterns: z.array(z.string()).optional(),
        sensitiveZones: z.array(SensitiveZoneInputSchema).optional(),
      })
      .strict()
      .optional(),
    customRules: CustomRulesSchema.optional(),
    plugins: z.array(z.union([z.string().min(1), PluginInputSchema])).optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    const allowedRuleIds = new Set<string>(RULE_IDS);
    for (const rule of config.customRules ?? []) allowedRuleIds.add(rule.id);

    const validatePluginRule = (
      ruleId: string,
      path: Array<string | number>,
      label: string,
    ): void => {
      if ((RULE_IDS as readonly string[]).includes(ruleId)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `${label} rule id "${ruleId}" conflicts with a built-in rule`,
        });
        return;
      }
      if (ruleId === "suppression/no-reason") {
        ctx.addIssue({
          code: "custom",
          path,
          message: `${label} rule id "${ruleId}" is reserved`,
        });
        return;
      }
      if (allowedRuleIds.has(ruleId)) {
        ctx.addIssue({
          code: "custom",
          path,
          message: `${label} rule id "${ruleId}" conflicts with another custom/plugin rule`,
        });
        return;
      }
      allowedRuleIds.add(ruleId);
    };

    const seenPluginIds = new Set<string>();
    (config.plugins ?? []).forEach((plugin, index) => {
      if (typeof plugin === "string") {
        const canonical = canonicalPluginId(plugin);
        if (canonical === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["plugins", index],
            message: `Unknown plugin "${plugin}". Available built-in plugins: ${BUILTIN_PLUGIN_IDS.join(", ")}`,
          });
          return;
        }
        if (seenPluginIds.has(canonical)) {
          ctx.addIssue({
            code: "custom",
            path: ["plugins", index],
            message: `Duplicate plugin "${canonical}"`,
          });
          return;
        }
        seenPluginIds.add(canonical);
        const builtin = getBuiltinPlugin(canonical);
        for (const rule of builtin?.rules ?? []) {
          validatePluginRule(rule.id, ["plugins", index], `Plugin "${canonical}"`);
        }
        return;
      }

      const pluginId = plugin.id;
      const canonical = canonicalPluginId(pluginId) ?? pluginId;
      if (seenPluginIds.has(canonical)) {
        ctx.addIssue({
          code: "custom",
          path: ["plugins", index, "id"],
          message: `Duplicate plugin "${pluginId}"`,
        });
        return;
      }
      seenPluginIds.add(canonical);
      plugin.rules.forEach((rule, ruleIndex) => {
        validatePluginRule(
          rule.id,
          ["plugins", index, "rules", ruleIndex, "id"],
          `Plugin "${pluginId}"`,
        );
      });
    });

    if (config.rules !== undefined) {
      for (const id of Object.keys(config.rules)) {
        if (allowedRuleIds.has(id)) continue;
        ctx.addIssue({
          code: "custom",
          path: ["rules", id],
          message: `Unknown rule id "${id}"`,
        });
      }
    }
  });

export type RawConfig = z.infer<typeof RawConfigSchema>;

interface RuleInputLike {
  id: string;
  severity?: Severity;
  description?: string;
  docs?: string;
  category?: string;
  matchFiles?: string[];
  check?: unknown;
}

function normalizeCustomRule(
  rule: RuleInputLike,
  options: { fallbackCategory: string; pluginId?: string },
): ResolvedCustomRule {
  const description = rule.description?.trim() || `Custom rule ${rule.id}`;
  const docs =
    rule.docs !== undefined && rule.docs.trim() !== ""
      ? rule.docs
      : rule.description?.trim()
        ? rule.description
        : `Custom rule \`${rule.id}\`.\n\nAdd a \`docs\` field to this custom rule's configuration to document it here.`;
  const resolved: ResolvedCustomRule = {
    id: rule.id,
    severity: rule.severity ?? "warn",
    description,
    docs,
    category: rule.category?.trim() || options.fallbackCategory,
    matchFiles: rule.matchFiles ? [...rule.matchFiles] : [],
    check: rule.check as CustomRuleCheck,
  };
  if (options.pluginId !== undefined) resolved.pluginId = options.pluginId;
  return resolved;
}

export function resolveConfig(raw?: RawConfig): ResolvedConfig {
  const r = raw ?? {};

  const rules: Record<string, Severity> = { ...RULE_DEFAULTS };
  if (r.rules) {
    for (const [id, severity] of Object.entries(r.rules)) {
      rules[id] = severity;
    }
  }

  const userRules = (r.customRules ?? []).map((rule) =>
    normalizeCustomRule(rule as RuleInputLike, { fallbackCategory: "Custom" }),
  );

  const resolvedPlugins: ResolvedPlugin[] = [];
  const pluginRules: ResolvedCustomRule[] = [];
  const pluginIgnore: string[] = [];
  const seenPluginIds = new Set<string>();
  const seenRuleIds = new Set<string>([...RULE_IDS, ...userRules.map((rule) => rule.id)]);

  for (const entry of r.plugins ?? []) {
    let definition: PluginDefinition;
    if (typeof entry === "string") {
      const builtin = getBuiltinPlugin(entry);
      if (builtin === undefined) {
        throw new ConfigError(
          `Unknown plugin "${entry}". Available built-in plugins: ${BUILTIN_PLUGIN_IDS.join(", ")}`,
        );
      }
      definition = builtin;
    } else {
      definition = entry as unknown as PluginDefinition;
    }

    const pluginId = typeof definition.id === "string" ? definition.id.trim() : "";
    if (pluginId === "") throw new ConfigError("Plugin id must not be empty");
    const canonical = canonicalPluginId(pluginId) ?? pluginId;
    if (seenPluginIds.has(canonical)) {
      throw new ConfigError(`Duplicate plugin "${pluginId}"`);
    }
    seenPluginIds.add(canonical);

    const rulesInput = Array.isArray(definition.rules) ? definition.rules : [];
    const normalizedRules = rulesInput.map((rule) => {
      const ruleId = typeof rule.id === "string" ? rule.id : "";
      if (seenRuleIds.has(ruleId)) {
        throw new ConfigError(
          `Plugin "${pluginId}" rule id "${ruleId}" conflicts with another rule`,
        );
      }
      seenRuleIds.add(ruleId);
      return normalizeCustomRule(rule as RuleInputLike, {
        fallbackCategory: pluginId,
        pluginId,
      });
    });
    const ignore = Array.isArray(definition.ignore)
      ? definition.ignore.filter((pattern): pattern is string => typeof pattern === "string")
      : [];

    pluginRules.push(...normalizedRules);
    pluginIgnore.push(...ignore);
    resolvedPlugins.push({
      id: pluginId,
      description: definition.description?.trim() || `Plugin ${pluginId}`,
      ...(definition.version?.trim() ? { version: definition.version.trim() } : {}),
      ignore: [...ignore],
      ruleIds: normalizedRules.map((rule) => rule.id),
    });
  }

  // Expose effective default severities for custom/plugin rules in `rules` unless
  // explicitly overridden (built-in rules are always present from RULE_DEFAULTS).
  for (const rule of [...userRules, ...pluginRules]) {
    if (rules[rule.id] === undefined) rules[rule.id] = rule.severity;
  }

  return {
    ignore: dedupe([...DEFAULT_IGNORE, ...(r.ignore ?? []), ...pluginIgnore]),
    rules,
    env: {
      sources: r.env?.sources ? [...r.env.sources] : [...DEFAULT_ENV_SOURCES],
      ignoreVars: r.env?.ignoreVars ? [...r.env.ignoreVars] : [],
    },
    deps: {
      allowInstallScripts: r.deps?.allowInstallScripts
        ? [...r.deps.allowInstallScripts]
        : [],
      allowlist: r.deps?.allowlist ? [...r.deps.allowlist] : [],
      blockUnpinned: r.deps?.blockUnpinned ?? true,
      registryUrl: r.deps?.registryUrl?.trim() || DEFAULT_NPM_REGISTRY,
    },
    scope: {
      maxFiles: r.scope?.maxFiles ?? 25,
      maxLinesAdded: r.scope?.maxLinesAdded ?? 800,
      testPatterns: r.scope?.testPatterns ? [...r.scope.testPatterns] : [],
      sensitiveZones: r.scope?.sensitiveZones
        ? r.scope.sensitiveZones.map((zone) => ({
            name: zone.name,
            pattern: zone.pattern,
            requireTests: zone.requireTests ?? true,
          }))
        : DEFAULT_SENSITIVE_ZONES.map((zone) => ({ ...zone })),
    },
    customRules: [...userRules, ...pluginRules],
    plugins: resolvedPlugins,
  };
}

/** Validate user-supplied configuration and merge it with defaults. */
export function parseUserConfig(input: unknown, source?: string): ResolvedConfig {
  const result = RawConfigSchema.safeParse(input);
  if (!result.success) {
    const lines = result.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? `${issue.path.map(String).join(".")}: ` : "";
      return `  - ${where}${issue.message}`;
    });
    const label = source ? ` (${source})` : "";
    throw new ConfigError(`Invalid config${label}:\n${lines.join("\n")}`);
  }
  return resolveConfig(result.data);
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}
