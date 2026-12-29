# commit-sniffer

> **A fast, deterministic pre-commit, CI, and AI-agent policy gate for untracked files about to be committed.**

`commit-sniffer` operates on the **pre-commit**: everything in the working tree that is about to be committed but is not in Git history yet — untracked files plus any staged or unstaged edits to tracked files. It maps those newly added lines onto the files and policy boundaries of your repository, with zero LLM calls and deterministic output.

See [`PLAN.md`](./PLAN.md) for the full design and roadmap.

## Quick start

```bash
# Run with zero configuration in any Git repository
bunx commit-sniffer

# Or install as a devDependency
bun add -D commit-sniffer

# Check your current branch against main
bunx commit-sniffer --base main

# Generate a starter commit-sniffer.config.ts tailored to your repo
bunx commit-sniffer init
```

## Commands

```text
Usage: commit-sniffer [command] [options]

Commands:
  check (default)         Run policy checks on the pre-commit (untracked + uncommitted edits)
  init                    Generate a commit-sniffer.config.ts tailored to this repo
  explain <rule-id>       Show detailed docs & examples for a specific rule
  rules                   List all active rules and their current severities
```

### Pre-commit targets

| Mode | Command | Target |
| :--- | :--- | :--- |
| **Pre-commit (default)** | `commit-sniffer` | Untracked files + uncommitted tracked edits (`git diff HEAD`) |
| **Staged** | `commit-sniffer --staged` | `git diff --cached` (reads content from the index) |
| **Working Tree** | `commit-sniffer --working` | Unstaged modifications to tracked files |
| **Branch / PR** | `commit-sniffer --base main` | `git diff main...HEAD` (merge-base comparison) |
| **Commit** | `commit-sniffer --commit <sha>` | A single commit against its first parent (root commits supported) |

### Options

```text
Pre-Commit Target Options:
  --staged                Inspect staged changes only (git diff --cached)
  --working               Inspect unstaged working tree changes
  --base <ref>            Compare HEAD against a base branch/ref (e.g., origin/main)
  --commit <sha>          Inspect a single commit
  --files <glob...>       Restrict analysis to specific file globs (space or comma separated)

Policy & Execution Options:
  -c, --config <path>     Path to custom config file
  --strict                Treat all warnings as errors (exit code 1)
  --only <rules>          Comma-separated list of rule IDs to run
  --skip <rules>          Comma-separated list of rule IDs to skip
  --network               Allow opt-in npm registry metadata lookups for new/bumped dependencies
  --max-files <n>         Override blast-radius max modified files threshold
  --no-cache              Disable persistent content-hash caching
  --cache-dir <dir>       Override the persistent cache directory

Output Options:
  -f, --format <type>     Output format: pretty | compact | json | sarif | markdown
  -o, --output <file>     Write report output to a file
  --agent                 Shortcut for --format json --quiet-pass on the default pre-commit target
  --quiet-pass            Suppress output when there are no findings
  --quiet                 Only print errors and summary
  --no-color              Disable ANSI colors
  -v, --version           Print version
  -h, --help              Print help
```

### Init

`commit-sniffer init [--force]` inspects the repository root and writes `commit-sniffer.config.ts` (importing `defineConfig`) with a commented starter configuration tailored to what it finds:

* **Bun** — `bun.lock`, `bun.lockb`, `bunfig.toml`, or `packageManager: "bun@…"`
* **Next.js** — `next` dependency or `next.config.{js,mjs,cjs,ts,mts}`; adds `**/.next/**` to `ignore`
* **Drizzle** — `drizzle-orm` / `drizzle-kit`, `drizzle.config.*`, or `drizzle/` directory; notes the `drizzle/**` migration zone
* **Docker Compose** — `docker-compose.yml`, `docker-compose.yaml`, `compose.yml`, or `compose.yaml`; included in `env.sources`
* **Cloudflare Wrangler** — `wrangler.toml`, `wrangler.json`, or `wrangler.jsonc`; included in `env.sources`

Existing env example files (`.env.example`, `.env.sample`, `.env.template`) are carried into `env.sources` (`.env.example` is always included). Detected Next.js, Drizzle and Wrangler tooling also enables the matching framework packs in the generated `plugins` array. Refuses to overwrite an existing `commit-sniffer.config.ts` unless `--force` is passed.

## What it checks

Every rule has a unique ID, default severity (`error` | `warn` | `off`), and a deterministic detection strategy. Planned rule IDs are accepted in configuration today; each becomes active as its rule ships.

| Rule ID | Category | Default | What It Catches |
| :--- | :--- | :---: | :--- |
| `env/undeclared-var` | Runtime Safety | `error` | References to env vars missing from `.env.example`, compose, `wrangler.toml`, or Zod env schemas. |
| `deps/install-script` | Supply Chain | `error` | Newly added or bumped packages that declare lifecycle install scripts (offline), plus opt-in `--network` registry metadata risks (new package age, deprecation, missing provenance). |
| `deps/unpinned-or-suspicious` | Supply Chain | `warn` | Wildcard (`*`, `latest`, `1.x`), git URL, or non-allowlisted dependencies added in the pre-commit. |
| `deps/lockfile-drift` | Supply Chain | `error` | `package.json` dependency changes without updating `bun.lock`, `package-lock.json`, or `pnpm-lock.yaml`. |
| `security/unsafe-sink` | Security | `error` | New XSS (`dangerouslySetInnerHTML`, `.innerHTML`/`.outerHTML`, `document.write`), code-execution (`eval`, `Function`, string `setTimeout`/`setInterval`), command-injection (`exec`, `execSync`, `Bun.spawn`, `Bun.$`) and SQL-injection sinks. |
| `security/hardcoded-secret` | Security | `error` | Known provider tokens (AWS, GitHub, Stripe, OpenAI, Anthropic, Slack, PEM keys) and high-entropy strings assigned to sensitive identifiers or config keys. |
| `scope/sensitive-zone` | Governance | `warn` | Edits to protected paths (`scope.sensitiveZones`) without a matching test update or explicit acknowledgement. |
| `scope/blast-radius` | Governance | `warn` | Pre-commit exceeds configured file spread or added-line thresholds (classic agent runaway edit). |
| `tests/missing-test-update` | Quality | `warn` | Logic modified in critical modules without a corresponding test file change in the same pre-commit. |
| `tests/test-sabotage` | Quality | `error` | Newly introduced `.skip`/`.only`/`todo`/`xit`/`xtest`/`xdescribe`, removed assertions with no new ones added, and unexplained `@ts-nocheck`/`@ts-ignore`/`eslint-disable`/`biome-ignore` directives. |
| `types/type-escape` | Quality | `warn` | New `as any`, `<any>`, explicit `any` annotations, and `@ts-ignore`/`@ts-expect-error` comments without an explanatory reason. |

Run `commit-sniffer rules` to list rules and their effective severities, and `commit-sniffer explain <rule-id>` for docs and remediation advice.

### Environment variable ground truth

`env/undeclared-var` inspects only the lines added by the pre-commit and understands member access (`process.env.FOO`, `process.env["FOO"]`), `Bun.env`, `import.meta.env.VITE_FOO`, and destructuring (`const { FOO } = process.env`). Declared names are gathered from `env.sources`:

* `.env.example`, `.env.sample`, `.env.template` (dotenv `KEY=` entries)
* `docker-compose.yml` / `compose.yml` `services.*.environment` (list and map forms)
* `wrangler.toml` `[vars]` and `[env.*.vars]`
* Any configured Zod schema file such as `src/env.ts` (keys of root `z.object({...})` / `z.strictObject` / `z.looseObject` calls)

Built-in runtime variables (`NODE_ENV`, `CI`, `TZ`, `PORT`, `PWD`, `HOME`, `BUN_ENV`) and `env.ignoreVars` are always allowed. When an undeclared name is close to a declared one, the finding suggests the closest match.

### Dependency and supply-chain checks

All dependency rules compare every touched `package.json` (root or workspace) against its baseline version — `HEAD` for default/staged modes, the index for `--working`, the merge-base for `--base`, and the first parent for `--commit`. Untracked manifests are compared against an empty manifest.

* **`deps/install-script`** inspects new and version-bumped packages across `dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies`. Offline (default), it reads lifecycle scripts (`preinstall`, `install`, `postinstall`, `prepare`) from `node_modules/<pkg>/package.json` (including package-local `node_modules` for workspace manifests) and install-script flags from lockfiles (`bun.lock` / `package-lock.json` `hasInstallScript`, `pnpm-lock.yaml` `requiresBuild`). Packages in `deps.allowInstallScripts` are skipped.
  * **Online metadata mode (`--network`, opt-in)** — Also queries the npm registry packument for each added/bumped registry spec (local/git specs are skipped) and flags: lifecycle install scripts declared in registry metadata (deduped against offline script findings), deprecated versions with the deprecation message, versions published **less than 7 days ago**, and versions **without a provenance attestation**. Packument lookups are cached per run and run in parallel; HTTP errors, 404s, timeouts (5s) and malformed responses are skipped gracefully without failing the check. Registry URL precedence: `COMMIT_SNIFFER_NPM_REGISTRY`, `npm_config_registry` / `NPM_CONFIG_REGISTRY`, `deps.registryUrl`, then `https://registry.npmjs.org`. No network requests occur unless `--network` is passed.
* **`deps/unpinned-or-suspicious`** flags wildcard specifiers (`*`, `latest`, `x`, `1.x`, `1.2.*`) and git URLs (`git+…`, `git://…`, `git@…`, `github:`, `gitlab:`, `bitbucket:`, github/gitlab/bitbucket https URLs, `*.git` URLs). Set `deps.blockUnpinned: false` to allow wildcards while still flagging git URLs. When `deps.allowlist` is non-empty, only listed packages are allowed without warning.
* **`deps/lockfile-drift`** requires at least one supported lockfile file (`bun.lock`, `package-lock.json`, `pnpm-lock.yaml`) to be added or modified in the same pre-commit whenever any dependency section of a touched `package.json` changes (added, bumped, or removed). Non-dependency edits such as scripts or version do not require a lockfile update.

### Security sinks and test sabotage

* **`security/unsafe-sink`** inspects AST nodes intersecting added lines (comments and strings never match as code):
  * XSS: JSX `dangerouslySetInnerHTML`, assignments to `.innerHTML`/`.outerHTML`, `document.write(...)`
  * Code execution: `eval(...)` (incl. `globalThis`/`window`), `Function(...)`/`new Function(...)`, `setTimeout`/`setInterval` with a string or template first argument
  * Command injection: `exec`/`execSync`/`Bun.spawn`/`Bun.spawnSync`/`Bun.$` when the command argument interpolates values (template literals, string concatenation, or arrays/objects containing them)
  * SQL injection: interpolated template literals passed to `.query(...)`, `.execute(...)`, or `.raw(...)`, unless using a recognized safe SQL tag (`sql`, `*.sql` such as `Prisma.sql`, `sqltag`)
* **`security/hardcoded-secret`** runs a two-stage scanner over added lines and redacts secret values in finding excerpts (`[REDACTED]`):
  * **Known provider signatures**: AWS access key IDs (`AKIA…`, `ASIA…`, …), GitHub tokens (`ghp_`, `gho_`, `github_pat_`, …), Stripe live keys (`sk_live_`, `rk_live_`) and webhook secrets (`whsec_`), Anthropic (`sk-ant-`), OpenAI (`sk-proj-`, `sk-svcacct-`, `sk-…`), Slack tokens (`xoxb-`…) and webhook URLs, and PEM private key headers (`-----BEGIN … PRIVATE KEY-----`). Applies to any added line in JS/TS files (including comments and interpolated templates) and parsed config values.
  * **High-entropy values**: strings of at least 20 token-shaped characters (`A-Za-z0-9+/=_-`) containing both letters and digits, Shannon entropy ≥ 3.5, assigned to sensitive identifiers/keys containing `secret`, `token`, `apiKey`, `password`, `privateKey` (or `passwd`). Assignment forms recognized: variable declarations, assignments (`config.token = …`, `obj["password"] = …`), object/class properties, default parameters, and JSX attributes. Applies to JS/TS string literals and config file values.
  * **Ignored**: UUIDs, placeholder strings (`example`, `dummy`, `xxx`, `your_key_here`, `placeholder`, `change_me`, …), test files for the entropy stage (provider signatures still match in test files), and test fixture directories/files (`fixtures/`, `__fixtures__/`, `testdata/`, `*.fixture.*`) for all checks.
  * **Config formats scanned**: `.env*` / dotenv, JSON, YAML, TOML, INI/properties/conf/cfg, shell scripts (`.sh`, `.bash`, `.zsh`, `.envrc`), Dockerfiles, and `.pem`/`.key` files. Lockfiles are skipped.
* **`tests/test-sabotage`** flags newly added `test.skip`/`it.skip`/`describe.skip`, `.only`, `test.todo`, `xit`/`xtest`/`xdescribe` (plus `xcontext`/`xspecify`); `expect(...)`/`assert.*` assertions removed from test files without any new assertions added; and `@ts-nocheck`, `@ts-ignore`, `eslint-disable`, or `biome-ignore` comments without a justification (`-- reason` or `: reason`; `@ts-*` also accept trailing text).

### Governance, test pairing and type escapes

* **`scope/sensitive-zone`** matches every touched file against `scope.sensitiveZones` globs (`{ name, pattern, requireTests }`) and ignores test files themselves:
  * `requireTests: true` (default) — needs a paired test update in the same pre-commit: a test file sharing the source stem (`foo.ts` ↔ `foo.test.ts`, `foo.spec.ts`, `__tests__/foo.test.ts`, `tests/foo.test.ts`, …) or any touched file matching `scope.testPatterns`. Otherwise warns `Modified sensitive zone [Name] without a matching test update`.
  * `requireTests: false` — tests do not clear it; every edit warns `Modified sensitive zone [Name] without an explicit acknowledgement`.
  * Findings are anchored at `1:1` and span the whole file, so a `// commit-sniffer-ignore-next-line scope/sensitive-zone -- reason` comment placed anywhere in the file acknowledges the edit.
* **`tests/missing-test-update`** treats as critical (a) non-test JS/TS files in a `requireTests: true` sensitive zone and (b) any non-test source file that already has a paired test file in the repository (`git ls-files`, including `tests/`, `__tests__/`, `*.spec.*`). It warns when no paired test update or `scope.testPatterns` file is touched in the same pre-commit. A sensitive module with an existing test can trigger both `scope/sensitive-zone` and `tests/missing-test-update`; use `--only`/`--skip` or severity overrides to run just one.
* **`types/type-escape`** flags `as any`, `<any>value`, every explicit `any` type usage (`: any`, `Array<any>`, return types, interface fields), and `@ts-ignore`/`@ts-expect-error` comments without an explanatory reason (trailing text after the directive, optionally after `--` or `:`). `@ts-ignore` without a reason is also flagged by `tests/test-sabotage`; combine or skip rules as preferred.

## Inline suppressions

Suppress a finding on the immediately following line:

```ts
// commit-sniffer-ignore-next-line security/unsafe-sink -- sanitized via DOMPurify above
return <div dangerouslySetInnerHTML={{ __html: cleanHtml }} />;
```

* Omit rule IDs (or use `*`) to suppress every rule on the next line; use `security/*` to target a category.
* For multi-line findings, the directive also applies when its target line falls anywhere inside the finding's node span (for example, on the line before a multi-line `db.execute(...)` call or before its template argument).
* File-level findings (`scope/sensitive-zone`, `tests/missing-test-update`) span the whole file, so a directive placed anywhere in the file acknowledges them.
* Directives without a `-- reason` still suppress, but under `--strict` they emit a `suppression/no-reason` warning and fail the run.

## Configuration

`commit-sniffer` works with zero configuration. To customise it, add `commit-sniffer.config.ts` (recommended), `commit-sniffer.config.mjs`, or `.commit-snifferrc.json` to your repository root, or pass `-c <path>`.

```ts
import { defineConfig, defineRule } from "commit-sniffer";

export default defineConfig({
  // Files/directories excluded from all checks (appended to built-in defaults)
  ignore: ["**/dist/**", "**/coverage/**", "**/*.generated.ts", "fixtures/**"],

  // Override rule severities: "error" | "warn" | "off"
  rules: {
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
  },

  env: {
    sources: [".env.example", "docker-compose.yml", "wrangler.toml", "src/env.ts"],
    ignoreVars: ["VERCEL_URL", "NEXT_RUNTIME"],
  },

  deps: {
    allowInstallScripts: ["esbuild", "sharp", "prisma"],
    allowlist: [],
    blockUnpinned: true,
    // npm registry used only when --network is passed (env vars override this)
    registryUrl: "https://registry.npmjs.org",
  },

  scope: {
    maxFiles: 25,
    maxLinesAdded: 800,
    testPatterns: [], // extra globs (e.g. ["e2e/**"]) that count as matching test updates
    sensitiveZones: [
      { name: "Authentication", pattern: "src/auth/**", requireTests: true },
      { name: "Billing", pattern: "src/billing/**", requireTests: true },
      { name: "DB Migrations", pattern: "drizzle/**", requireTests: false },
      { name: "CI Workflows", pattern: ".github/workflows/**", requireTests: false },
    ],
  },

  // Project-specific rules (only possible in .ts/.mjs configs — functions cannot live in JSON)
  customRules: [
    defineRule({
      id: "custom/no-console-in-api",
      severity: "warn",
      description: "Avoid raw console.log in API routes; use structured logger.",
      category: "API Hygiene",
      docs: "Longer explanation shown by `commit-sniffer explain custom/no-console-in-api`.",
      matchFiles: ["src/app/api/**/*.ts"],
      check(ctx) {
        return ctx.findAddedCalls("console.log").map((hit) => ({
          file: hit.file,
          line: hit.line,
          column: hit.column,
          message: "Use `logger.info()` instead of `console.log()` in API routes.",
          suggestion: "Import `logger` from `@/lib/logger`.",
          excerpt: hit.excerpt,
        }));
      },
    }),
  ],

  // Framework packs: built-in names/aliases or definePlugin({...}) definitions
  plugins: ["nextjs", "drizzle"],
});
```

## Custom rules

Custom rules live in the `customRules` array of a `.ts` / `.mjs` config (use `defineRule` for type checking) and run alongside built-in rules in parallel.

* **Fields** — `id` (required, unique, must not collide with built-in rule IDs or `suppression/no-reason`), `severity` (`"error" | "warn" | "off"`, default `"warn"`), `description` (shown in `commit-sniffer rules`), `docs` (shown in `explain`, defaults to the description), `category` (default `"Custom"`), `matchFiles` (optional globs), and `check(ctx)` (sync or async; returns rule findings or throws).
* **`matchFiles`** — When non-empty, `ctx.files`, `ctx.findAddedCalls(...)`, and the helper scan only files matching at least one glob (picomatch, dotfiles included). If no pre-commit file matches, the rule is not invoked. When omitted/empty, the rule sees all pre-commit files.
* **`check(ctx)` context** — Same `RuleContext` as built-in rules: `cwd`, `files`, `config`, `readFile`, `readBaseFile`, `parseFile`, plus `ctx.findAddedCalls(pattern)` which returns `{ file, line, column, endLine, callee, excerpt }` for `CallExpression`s / `NewExpression`s intersecting added lines. Patterns are exact callee chains (`console.log`), an array of patterns (`["eval", "Function"]`), or `*` globs (`console.warn` → `console.warn`, `console.*`, `*.execSync`). Comments and string literals are never matched. `ctx.network` reflects `--network`, and `ctx.fetchPackageMetadata(name)` returns cached npm packument data (or `undefined` when offline/failed).
* **Findings** — Return objects with at least `message`; optional `file`, `line`, `column`, `endLine`, `suggestion`, `excerpt`, and per-finding `severity`. Return `file: hit.file` when using `findAddedCalls` across files (findings without `file` are repository-level).
* **Severity & filtering** — `config.rules[<custom-id>]` overrides the rule's own `severity`; `"off"` disables it. `--only`/`--skip`, `--strict`, inline `// commit-sniffer-ignore-next-line <custom-id> -- reason` suppressions, `--agent`, and `rules`/`explain` all work with custom rule IDs.
* **Validation** — Malformed custom rules (missing `check` function, duplicate/built-in/reserved IDs, non-array `matchFiles`, unknown `rules` keys) fail config validation with exit code 2. JSON configs cannot define functions, so declaring `customRules` there is rejected.

## Framework packs & plugins

Plugins bundle related rules and additional ignore globs. Enable built-in packs by name or alias in `plugins` (works in JSON configs and `commit-sniffer init` output), or register your own via `definePlugin` in a TS/MJS config:

```ts
import { defineConfig, definePlugin, defineRule } from "commit-sniffer";

export default defineConfig({
  plugins: [
    "nextjs", // or nextjsPlugin()
    definePlugin({
      id: "acme",
      description: "Acme policy pack",
      version: "1.0.0",
      ignore: ["**/generated/**"],
      rules: [
        defineRule({
          id: "acme/no-foo",
          severity: "warn",
          description: "Avoid foo()",
          category: "Acme",
          check(ctx) {
            return ctx.findAddedCalls("foo").map((hit) => ({
              file: hit.file,
              line: hit.line,
              message: "Avoid foo()",
            }));
          },
        }),
      ],
    }),
  ],
  rules: { "acme/no-foo": "error" },
});
```

### Built-in packs

| Plugin (`plugins: [...]`) | Aliases | Extra ignores | Rules |
| :--- | :--- | :--- | :--- |
| `nextjs` | `next`, `next.js` | `**/.next/**` | `next/client-secret-env` — server-only `process.env` reads in `"use client"` files (`NEXT_PUBLIC_*` and `NODE_ENV` ignored)<br>`next/async-client-component` — async exports in `"use client"` files |
| `drizzle` | `drizzle-orm` | `**/drizzle/meta/**` | `drizzle/immutable-migration` — modified or deleted existing `drizzle/**/*.sql` migrations (new migrations allowed)<br>`drizzle/destructive-migration` — `DROP TABLE`/`DROP COLUMN`/`DROP DATABASE`/`DROP SCHEMA`, `TRUNCATE`, `DELETE FROM` on added SQL lines (comments/strings ignored) |
| `cloudflare-workers` | `cloudflare`, `workers`, `cf-workers`, `cloudflare_workers` | `**/.wrangler/**` | `cloudflare/no-node-builtins` — `fs`, `child_process`, `net`, `tls`, `worker_threads`, etc. imports/import()/require() (skipped when Wrangler enables `nodejs_compat`)<br>`cloudflare/wrangler-compatibility-date` — touched `wrangler.toml`/`wrangler.json`/`wrangler.jsonc` without `compatibility_date` |

* **Plugin definitions** — `{ id, description?, version?, ignore?, rules }`; each rule has the same shape as `customRules` (`id`, `severity`, `description`, `docs`, `category`, `matchFiles`, `check(ctx)`).
* **Defaults & overrides** — Plugin rules default their category to the plugin id (built-ins set their own); plugin rule default severities appear in resolved `config.rules` and can be overridden or turned `"off"` there. Plugin ignores are appended to the config ignore list (deduped).
* **Validation** — Unknown plugin names, duplicate plugins (aliases included), plugin rules missing `check`, and plugin rule IDs that conflict with built-in rules, reserved `suppression/no-reason`, custom rules, or other plugin rules fail configuration with exit code 2.
* **CLI / API** — Plugin rules work with `--only`/`--skip`, `--strict`, inline suppressions, `rules` (JSON rows include `"plugin": "<id>"` and `"custom": true`), and `explain <rule-id>`. Library exports: `definePlugin`, `nextjsPlugin`, `drizzlePlugin`, `cloudflareWorkersPlugin`, `getBuiltinPlugin`, `listBuiltinPlugins`, `canonicalPluginId`, `BUILTIN_PLUGINS`, `BUILTIN_PLUGIN_IDS`.

## Library API

`commit-sniffer` exports a typed programmatic API (ESM, Node ≥ 20 and Bun):

```ts
import {
  defineConfig,
  defineRule,
  runPreCommit,
  loadConfig,
  parseUserConfig,
  formatReport,
  type UserConfig,
} from "commit-sniffer";

const config: UserConfig = defineConfig({
  rules: { "scope/blast-radius": "off" },
  customRules: [
    defineRule({
      id: "custom/no-alert",
      severity: "warn",
      description: "Avoid alert()",
      check(ctx) {
        return ctx.findAddedCalls("alert").map((hit) => ({
          file: hit.file,
          line: hit.line,
          message: "Avoid alert()",
        }));
      },
    }),
  ],
});

const report = await runPreCommit({
  cwd: process.cwd(),
  target: { mode: "pre-commit" }, // or { mode: "staged" | "working" | "base" | "commit" }
  files: ["src/**"],
  config, // inline config; mutually exclusive with configPath
  only: ["custom/no-alert"],
  strict: true,
});

console.log(formatReport("pretty", report, { color: false, quiet: false }));
```

Exports include:

* `runPreCommit(options)` (options: `cwd`, `target`, `files`, `configPath`, `config`, `strict`, `only`, `skip`, `maxFiles`, `network`, `noCache`, `cacheDir`) → `RunReport`.
* `defineConfig`, `defineRule`, `definePlugin`, `loadConfig`, `parseUserConfig`, `resolveConfig`, config defaults/types.
* `listRules`, `getRule`, `BUILTIN_RULES`, `findAddedCallsInFiles`, `createCallMatcher`, `parseSource`, `createFileParser`, `LineIndex`.
* Framework packs: `nextjsPlugin`, `drizzlePlugin`, `cloudflareWorkersPlugin`, `getBuiltinPlugin`, `listBuiltinPlugins`, `canonicalPluginId`, `BUILTIN_PLUGINS`, `BUILTIN_PLUGIN_IDS`, and plugin types.
* Cache utilities: `resolveCacheDir`, `cacheEntryPath`, `readCacheEntry`, `writeCacheEntry`, `hashContent`, `stableSerialize`, `computeCacheFingerprint`, `canCacheConfig`, `CACHE_FORMAT_VERSION`, `CACHE_DIR_NAME`, `CACHE_DIR_ENV`, `CACHE_MAX_ENTRIES`, `CacheEntry`, `CacheInfo`.
* `formatReport` (plus `formatSarif` / `formatMarkdown`) with `OUTPUT_FORMATS`, `isOutputFormat`, `ReportOptions`, `OutputFormat`.
* `initConfig`, `detectRepoTooling`, `detectedToolLabels`, `renderInitialConfig` and their types.
* Error classes `CommitSnifferError`, `ConfigError`, `GitError`, `UsageError`, and all report/config/rule types.

## Output formats & exit codes

* **`pretty`** — Colorized human-readable terminal report with aligned findings and suggestions.
* **`compact`** — Single-line `file:line:col [severity] rule-id message` format for IDE problem matchers.
* **`json`** — Structured machine-readable payload with `version`, `mode`, `ok`, `exitCode`, `strict`, `files`, `findings`, and `summary`.
* **`sarif`** — SARIF v2.1.0 for GitHub Code Scanning / PR inline annotations. Includes the tool driver metadata, a rule catalog (all built-in rules plus custom rules seen in findings), deterministic results with `ruleId`, `ruleIndex`, `level` (`error`/`warning`), `locations` (`artifactLocation.uri`, `region.startLine`/`startColumn`/`endLine`, UTF-16 columns), `message`, and `properties` for suggestion/excerpt. Repository-level findings omit `locations`.
* **`markdown`** — Clean PR-comment summary: heading, counts/exit/mode line, and a `Severity | Rule | Location | Message` table (suggestions appended as `↳ …`; pipes/newlines escaped).
* **`--agent`** — Prints one-line JSON on findings and nothing on a clean pass (`--format json --quiet-pass`).
* `-o/--output <file>` writes any format (for example `--format sarif --output commit-sniffer.sarif` or `--format markdown -o report.md`).
* `--quiet` hides warnings from the printed findings/results in every format while keeping summary counts.

Example GitHub Actions upload:

```yaml
- run: bunx commit-sniffer --base origin/${{ github.base_ref }} --format sarif --output commit-sniffer.sarif
- uses: github/codeql-action/upload-sarif@v3
  if: always()
  with:
    sarif_file: commit-sniffer.sarif
```

Exit codes:

* **`0`** — All checks passed (or only warnings when `--strict` is not set).
* **`1`** — Policy violation (`error` findings, or `warn` findings under `--strict`).
* **`2`** — Execution/configuration error (not a git repo, invalid ref, invalid config, bad CLI usage).

## Caching & benchmarks

`commit-sniffer` keeps a persistent **content-hash cache** of run reports keyed by everything that can affect built-in analysis:

* touched files: path, status, added ranges, current content hash, baseline git blob, binary flag;
* resolved config: rules, env, deps, scope, ignore, plugin metadata and rule options;
* selected rule IDs and effective severities, `--strict`, target mode/base/commit, and `--files` globs;
* env ground-truth source contents, lockfiles, Wrangler configs, `node_modules` install-script evidence for changed dependencies, and the repository file list (for test-pairing rules);
* engine `VERSION` and the cache format version.

* **Default on.** A repeated run over the same pre-commit state returns the cached report and shows `cache hit` in the pretty header; `RunReport.cache` is `{ enabled, hit, key }`.
* **Bypassed automatically** with `--no-cache` / `noCache: true`, with `--network` (registry metadata is live), and for configs containing user-defined `customRules` or custom `plugins` (built-in rules and built-in framework packs are cacheable). Cache read/write errors never fail a run; corrupt entries are treated as misses and rewritten.
* **Location:** `<git-dir>/commit-sniffer-cache` (typically `.git/commit-sniffer-cache`), so the working tree stays clean. Override with `--cache-dir <dir>`, the `cacheDir` run option, or `COMMIT_SNIFFER_CACHE_DIR`. Entries are stored atomically as `v1/<sha256>.json` and pruned to 200 entries.
* **Invalidation:** any change to file contents, baseline blobs, touches/ranges, config, strictness, selected rules, env/lockfile/node_modules/Wrangler inputs or the repo file list produces a new fingerprint, so stale findings are never served.

Run the monorepo benchmark suite:

```bash
bun run bench                          # synthetic 150- and 600-file monorepos, cold vs warm medians
bun run bench --files 150,600,1200 --iterations 3 --changed 100
bun run bench --json                   # machine-readable results
```

The benchmark creates temporary repositories with packages and real pre-commit diffs, runs uncached runs with fresh cache directories (cold), then repeated cache-hit runs (warm), and reports medians and speedup.

## Development

Requires [Bun](https://bun.sh). The published CLI and library also run on Node.js >= 20.

```bash
bun install         # Install dependencies
bun run dev         # Run the CLI from source (bun run src/cli.ts)
bun test            # Run unit and git-fixture integration tests
bun check           # Type check with bun
bun run build       # Build dist/cli.js, dist/index.js and .d.ts files
bun run bench       # Run the cold/warm monorepo benchmark suite
```

### Project structure

```text
src/
├── cli.ts                    # CLI entrypoint (cac)
├── index.ts                  # Public library exports (defineConfig, definePlugin, runPreCommit, loadConfig, formatReport, initConfig, packs, types)
├── engine.ts                 # Rule selection, execution, suppressions, policy evaluation, report building
├── init.ts                   # Repo tooling detection and commit-sniffer.config.ts generation
├── types.ts                  # Core types (PreCommitFile, Finding, RunReport, CacheInfo, ...)
├── errors.ts                 # Exit-code-2 error classes
├── cache/
│   ├── content-cache.ts      # Atomic content-hash cache store, key hashing, directory resolution
│   └── fingerprint.ts        # Comprehensive input fingerprint for cache keys
├── ast/
│   ├── parser.ts             # oxc-parser wrapper, AST walk, added-range intersection helpers
│   ├── line-index.ts         # UTF-16 offset -> line/column mapping
│   ├── queries.ts            # Reusable AST matchers (env reads, static strings, property keys)
│   └── suppressions.ts       # Inline ignore directive parsing and matching
├── config/
│   ├── schema.ts             # Zod schema, defaults, custom/plugin validation and rule catalog
│   ├── loader.ts             # Loads .ts / .mjs / .json configs via jiti
│   └── define.ts             # defineConfig / defineRule / definePlugin helpers
├── plugins/
│   ├── registry.ts           # Built-in plugin registry, aliases and factories
│   └── packs/
│       ├── nextjs.ts         # Next.js App Router pack
│       ├── drizzle.ts        # Drizzle migration safety pack
│       └── cloudflare-workers.ts # Cloudflare Workers pack
├── context/
│   ├── env-sources.ts        # .env / compose / wrangler / Zod env declaration extractors
│   ├── manifests.ts          # package.json baseline diff, dependency changes, entry positions
│   ├── lockfiles.ts          # JSONC + bun.lock / package-lock.json / pnpm-lock.yaml script flags
│   ├── install-scripts.ts    # node_modules + lockfile install-script evidence
│   ├── npm-registry.ts       # Opt-in npm packument client, version selection, metadata helpers
│   ├── secrets.ts            # Provider signatures, Shannon entropy, placeholders/UUIDs, fixtures
│   ├── config-values.ts      # Config line extractors (.env, JSON, YAML, TOML, INI, shell, Dockerfile, PEM)
│   └── test-files.ts         # Test file heuristic, stem pairing, testPatterns
├── git/
│   ├── exec.ts               # git subprocess wrapper
│   ├── repo-files.ts         # git ls-files listing for existing paired tests
│   └── pre-commit.ts         # Pre-commit intake: modes, unified=0 parsing, ranges, contents, baseline tree/blobs, repo state
├── rules/
│   ├── types.ts              # RuleDefinition / RuleContext / CustomRuleConfig / PluginDefinition
│   ├── registry.ts           # Built-in rule registry
│   ├── find-added-calls.ts   # ctx.findAddedCalls: callee matching on added lines
│   ├── file-finding.ts       # File-level finding helper (1:1 whole-file span)
│   ├── deps-common.ts        # Shared dependency finding location helper
│   ├── deps-install-script.ts
│   ├── deps-unpinned-suspicious.ts
│   ├── deps-lockfile-drift.ts
│   ├── env-undeclared.ts     # env/undeclared-var rule
│   ├── security-unsafe-sink.ts # security/unsafe-sink rule
│   ├── security-hardcoded-secret.ts # security/hardcoded-secret rule
│   ├── scope-sensitive-zone.ts # scope/sensitive-zone rule
│   ├── scope-blast-radius.ts # scope/blast-radius rule
│   ├── tests-missing-test-update.ts # tests/missing-test-update rule
│   ├── tests-sabotage.ts     # tests/test-sabotage rule
│   └── types-type-escape.ts  # types/type-escape rule
└── reporters/
    ├── pretty.ts
    ├── compact.ts
    ├── json.ts
    ├── sarif.ts              # SARIF v2.1.0 reporter
    ├── markdown.ts           # PR-comment Markdown reporter
    └── index.ts              # Format dispatcher
bench/
└── benchmark.ts              # Cold/warm monorepo benchmark suite (`bun run bench`)
```

## Releasing

Release verification runs the same checks as the CI `pack` job and never publishes:

```bash
bun run typecheck        # bun check
bun test                 # unit + git-fixture integration tests
bun run release:verify   # npm pack (prepack builds) -> inspect tarball -> extract -> smoke CLI + library
bun run release:dry-run  # npm publish --dry-run --access public --ignore-scripts
```

- **`prepack`** runs `bun run build`, so `npm pack` always ships a fresh `dist/`.
- **`prepublishOnly`** runs typecheck, tests and build before any real publish.
- **`release:verify`** (`scripts/verify-release.ts`) validates `package.json` metadata, runs `npm pack --json`, checks the tarball contains only publishable files (`dist/`, `README.md`, `LICENSE`, `package.json`; no `src/`, `test/`, `bench/`, `scripts/`, lockfiles, or repo files), verifies executable mode and required entrypoints, extracts the tarball, then smoke-tests the packaged `dist/cli.js` and `dist/index.js` against a throwaway Git repository using the installed runtime dependencies. Pass `--skip-smoke`, `--keep` or `--json` as needed.
- **CI** (`.github/workflows/ci.yml`) runs typecheck, tests, build and Node CLI smoke tests on Node 20, 22 and 24 with Bun 1.4.5, then a package job runs `release:verify` and `npm publish --dry-run`.
- **Publishing** is manual only via the `Release` GitHub Actions workflow (`workflow_dispatch`, default mode `dry-run`). Choose mode `publish` to run `npm publish --access public --provenance`; configure an `NPM_TOKEN` repository secret (the workflow requests `id-token: write` for provenance). Nothing publishes on push or release events.

## License

MIT © 2026 Ankur Sarkar. See [LICENSE](./LICENSE).
