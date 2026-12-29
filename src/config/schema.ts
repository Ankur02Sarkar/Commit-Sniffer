import { z } from "zod";
import { DEFAULT_NPM_REGISTRY } from "../context/npm-registry.js";
import { ConfigError } from "../errors.js";
import type {
  CustomRuleCheck,
  CustomRuleConfig,
  ResolvedCustomRule,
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
  /** Effective severity overrides for built-in and custom rule IDs. */
  rules: Record<string, Severity>;
  env: EnvConfig;
  deps: DepsConfig;
  scope: ScopeConfig;
  customRules: ResolvedCustomRule[];
}

/** Configuration accepted from `commit-sniffer.config.ts` and friends. */
export interface UserConfig {
  ignore?: string[];
  /** Severity overrides for built-in rule IDs and any custom rule IDs declared in `customRules`. */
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
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.rules === undefined) return;
    const customIds = new Set((config.customRules ?? []).map((rule) => rule.id));
    for (const id of Object.keys(config.rules)) {
      if (id in RULE_DEFAULTS) continue;
      if (customIds.has(id)) continue;
      ctx.addIssue({
        code: "custom",
        path: ["rules", id],
        message: `Unknown rule id "${id}"`,
      });
    }
  });

export type RawConfig = z.infer<typeof RawConfigSchema>;

export function resolveConfig(raw?: RawConfig): ResolvedConfig {
  const r = raw ?? {};

  const rules: Record<string, Severity> = { ...RULE_DEFAULTS };
  if (r.rules) {
    for (const [id, severity] of Object.entries(r.rules)) {
      rules[id] = severity;
    }
  }

  return {
    ignore: dedupe([...DEFAULT_IGNORE, ...(r.ignore ?? [])]),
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
    customRules: (r.customRules ?? []).map((rule) => {
      const description = rule.description?.trim() || `Custom rule ${rule.id}`;
      const docs =
        rule.docs !== undefined && rule.docs.trim() !== ""
          ? rule.docs
          : rule.description?.trim()
            ? rule.description
            : `Custom rule \`${rule.id}\`.\n\nAdd a \`docs\` field to this custom rule's configuration to document it here.`;
      return {
        id: rule.id,
        severity: rule.severity ?? "warn",
        description,
        docs,
        category: rule.category?.trim() || "Custom",
        matchFiles: rule.matchFiles ? [...rule.matchFiles] : [],
        check: rule.check as CustomRuleCheck,
      };
    }),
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
