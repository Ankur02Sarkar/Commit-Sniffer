# `commit-sniffer`

> **A fast, deterministic pre-commit, CI, and AI-agent policy gate for untracked files about to be committed.**  
> Catch hallucinated environment variables, unsafe AST sinks, supply-chain red flags, scope creep, and broken test coupling *before* AI-generated or rushed pre-commits hit your codebase.

[![npm version](https://img.shields.io/npm/v/commit-sniffer.svg)](https://www.npmjs.com/package/commit-sniffer)
[![runtime](https://img.shields.io/badge/built%20with-Bun%20%2B%20TypeScript-f9f1e1?logo=bun)](https://bun.sh)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

---

## Why `commit-sniffer`?

Traditional linters (ESLint, Biome) inspect **static code style** one file at a time. Typecheckers inspect **type soundness**. Neither understands **change intent** or the failure modes unique to AI coding agents (Claude Code, Cursor, Codex, Windsurf, Aider) and fast-moving PRs:

* An agent invents `process.env.STRIPE_WEBHOOK_V2_SECRET` that doesn't exist in `.env.example`, `wrangler.toml`, or Docker Compose.
* An agent installs a brand-new npm package with a `postinstall` script or unpinned range without telling you.
* An agent quietly edits `src/auth/session.ts` or `drizzle/migrations/` while fixing a UI bug—without adding or updating a single test.
* An agent introduces `dangerouslySetInnerHTML`, raw SQL template interpolation, or `test.skip(...)` to make a failing test suite "pass."

**`commit-sniffer` operates strictly on the pre-commit.** A *pre-commit* is everything in the working tree that is about to be committed but is not in Git history yet: untracked files plus any staged or unstaged edits to tracked files. `commit-sniffer` maps those newly added lines directly onto AST nodes, manifests, and repository policy boundaries—running in milliseconds with zero LLM calls and 100% deterministic output.

---

## Table of Contents

1. [Quick Start](#quick-start)
2. [Architecture & Execution Flow](#architecture--execution-flow)
3. [Detection Rules & How They Work](#detection-rules--how-they-work)
4. [Operating Modes](#operating-modes)
5. [CLI Reference & Options](#cli-reference--options)
6. [Configuration & Customisation](#configuration--customisation)
7. [Output Formats & Exit Codes](#output-formats--exit-codes)
8. [Workflow Integrations (Git Hooks, CI, AI Agents)](#workflow-integrations-git-hooks-ci-ai-agents)
9. [Bun TypeScript Library Setup & Repo Layout](#bun-typescript-library-setup--repo-layout)
10. [Roadmap](#roadmap)

---

## Quick Start

Run `commit-sniffer` with zero configuration in any Git repository:

```bash
# Using Bun
bunx commit-sniffer

# Using npm / npx
npx commit-sniffer

# Or install as a devDependency
bun add -D commit-sniffer
```

Generate a starter configuration file tailored to your repo:

```bash
bunx commit-sniffer init
```

Check your current branch against `main`:

```bash
bunx commit-sniffer --base main
```

---

## Architecture & Execution Flow

`commit-sniffer` is designed as a single-pass, pre-commit-scoped static analysis pipeline. Instead of scanning the entire repository, it inspects the files in the pre-commit — untracked files plus uncommitted edits that are about to be committed — and evaluates AST nodes that intersect their newly added line ranges.

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                           1. CLI & Config Loader                        │
│  Parse flags + load commit-sniffer.config.ts, .commit-snifferrc.json,   │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                       2. Pre-Commit Intake Engine                       │
│  Enumerates untracked files (`git ls-files --others --exclude-standard`)│
│  Reads uncommitted edits (`git diff HEAD --unified=0`); supports        │
│  staged / working / base / commit subsets via flags                     │
│  Produces structured PreCommitFile[] with exact new line ranges         │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                       3. Context & Manifest Loader                      │
│  Loads repo ground truth once per run:                                  │
│  • Env schemas (.env.example, .env.template, wrangler.toml, compose)    │
│  • Package manifests (package.json + lockfile vs committed state)       │
│  • Sensitive zone globs & test-pairing map                              │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                  4. Pre-Commit-Scoped AST Parser (Fast)                 │
│  Parses pre-commit JS/TS/JSX/TSX files via `oxc-parser` (or TS fallback)│
│  Maps AST node spans [startLine..endLine] against new line ranges       │
│  Filters out inline suppressions (`// commit-sniffer-ignore-next-line`) │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                           5. Rule Engine                                │
│  Executes built-in + custom rules in parallel over PreCommitContext:    │
│  [env-ghost] [dep-gate] [unsafe-sink] [scope-guard] [test-sabotage] ... │
└───────────────────────────────────┬─────────────────────────────────────┘
                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                      6. Policy Evaluator & Reporters                    │
│  Applies severity overrides, calculates deterministic exit code,        │
│  and emits: pretty | compact | json | sarif | markdown                  │
└─────────────────────────────────────────────────────────────────────────┘
```

### Why Pre-Commit-Scoped AST Analysis?

* **Zero Legacy Noise:** Committed code outside the pre-commit is never flagged.
* **Sub-200ms Performance:** Parsing 5–30 pre-commit files with `oxc-parser` under Bun/Node takes milliseconds, making it fast enough for pre-commit hooks and AI agent post-edit hooks.
* **Accurate Context:** Unlike regex grep on raw text, AST inspection understands comments, string literals, destructuring (`const { API_KEY } = process.env`), and JSX props—dramatically reducing false positives.

---

## Detection Rules & How They Work

Every rule has a unique ID, default severity (`error` | `warn` | `off`), and a deterministic detection strategy.

| Rule ID | Category | Default | What It Catches |
| :--- | :--- | :---: | :--- |
| `env/undeclared-var` | Runtime Safety | `error` | References to env vars missing from `.env.example` / deployment manifests. |
| `deps/install-script` | Supply Chain | `error` | Newly added packages declaring `preinstall`, `install`, or `postinstall` scripts. |
| `deps/unpinned-or-suspicious` | Supply Chain | `warn` | Wildcard (`*`, `latest`), git URL, or non-allowlisted dependencies added in the pre-commit. |
| `deps/lockfile-drift` | Supply Chain | `error` | `package.json` dependencies changed without updating `bun.lock` / `package-lock.json` / `pnpm-lock.yaml`. |
| `security/unsafe-sink` | Security | `error` | New `dangerouslySetInnerHTML`, `eval`, `new Function`, raw SQL interpolation, or unsanitized `child_process`. |
| `security/hardcoded-secret` | Security | `error` | High-entropy tokens, AWS/Stripe/GitHub/OpenAI key prefixes, or private keys in pre-commit lines. |
| `scope/sensitive-zone` | Governance | `warn` | Edits to protected paths (e.g., `auth/**`, `billing/**`, `migrations/**`) without explicit acknowledgement or tests. |
| `scope/blast-radius` | Governance | `warn` | Pre-commit exceeds configured file/directory spread or line-count thresholds (classic agent runaway edit). |
| `tests/missing-test-update` | Quality | `warn` | Logic modified in critical modules without a corresponding test file change in the same pre-commit. |
| `tests/test-sabotage` | Quality | `error` | Newly introduced `.skip()`, `.only()`, `xit`, `xdescribe`, `@ts-nocheck`, or `eslint-disable` added to silence failures. |
| `types/type-escape` | Quality | `warn` | New `as any`, `: any`, or `@ts-ignore` / `@ts-expect-error` without an explanatory reason comment. |

---

### Deep Dive: How Each Rule Checks Code

#### 1. `env/undeclared-var` (Hallucinated Environment Variables)

1. **Ground Truth Extraction:** Scans configured env declaration sources (default: `.env.example`, `.env.sample`, `.env.template`, `docker-compose.yml` `environment:` keys, `wrangler.toml` `[vars]`, and optional Zod env schema files like `src/env.ts`).
2. **AST Extraction (Pre-Commit Lines Only):** Walks AST nodes on pre-commit lines looking for:
   * Member access: `process.env.FOO`, `Bun.env.FOO`, `import.meta.env.VITE_FOO`
   * Computed string access: `process.env["FOO"]`
   * Object destructuring: `const { FOO, BAR: baz } = process.env`
3. **Filtering:** Ignores built-in runtime vars (`NODE_ENV`, `CI`, `TZ`, `PORT`, `PWD`, `HOME`, `BUN_ENV`) and user-configured `ignoreVars`.
4. **Result:** Any referenced variable not present in the declared set fails with the exact file, line, variable name, and a suggestion of the closest Levenshtein match (e.g., *"Did you mean `STRIPE_WEBHOOK_SECRET`?"*).

#### 2. `deps/install-script` & `deps/lockfile-drift` (Supply-Chain Guard)

1. **Manifest Comparison:** Compares the last committed `package.json` (or an empty manifest for untracked files) against the pre-commit version across `dependencies`, `devDependencies`, `optionalDependencies`, and `peerDependencies` to isolate **only packages added or version-bumped in the pre-commit**.
2. **Lifecycle Script Inspection:**
   * **Offline Mode (Default):** Inspects `node_modules/<pkg>/package.json` (if installed locally) and the lockfile (`bun.lock`, `pnpm-lock.yaml`, `package-lock.json`) for `preinstall`, `install`, `postinstall`, or `prepare` scripts.
   * **Online Metadata Mode (`--network`, opt-in):** Queries the npm registry packument for newly added packages to inspect install scripts, publish age (flagging packages < 7 days old), and deprecated flags.
3. **Lockfile Sync Check:** If `dependencies`/`devDependencies` changed in `package.json`, verifies that at least one lockfile in the repo was also updated in the same pre-commit.

#### 3. `security/unsafe-sink` (AST Sink Analysis)

Instead of naive regex matching, `commit-sniffer` inspects the AST structure of nodes introduced by the pre-commit:

* **XSS Sinks:** JSX attributes `dangerouslySetInnerHTML`, assignments to `.innerHTML` / `.outerHTML`, or `document.write(...)`.
* **Code Execution Sinks:** `eval(...)`, `new Function(...)`, `setTimeout`/`setInterval` with a string first argument.
* **Command Injection Sinks:** Calls to `exec`, `execSync`, `Bun.spawn`, or `Bun.$` where the command argument contains a non-literal template expression (`${userInput}`).
* **SQL Injection Sinks:** Tagged or untagged template literals passed to `.query(...)`, `.execute(...)`, or `.raw(...)` containing interpolated variables (`SELECT ... ${id}`) unless using a recognized safe SQL tag (e.g., Drizzle `sql\`...\``, Prisma`Prisma.sql\`...\``).

#### 4. `scope/sensitive-zone` & `tests/missing-test-update`

1. Maps every pre-commit file path against glob patterns defined in `sensitiveZones` (e.g., `**/auth/**`, `**/billing/**`, `**/migrations/**`, `.github/workflows/**`).
2. Checks if the pre-commit also touches a matching test file (using configurable pairing heuristics: `foo.ts -> foo.test.ts | foo.spec.ts | __tests__/foo.test.ts` or any file matching `testPatterns`).
3. If a sensitive file is edited without a test update, emits a structured warning/error showing which sensitive zone was breached.

#### 5. `tests/test-sabotage` (Agent Shortcut Detector)

AI agents frequently try to "fix" failing checks by disabling them. `commit-sniffer` scans pre-commit lines for:

* Test skipping: `test.skip`, `it.skip`, `describe.skip`, `xit`, `xtest`, `test.todo`, `.only(`
* Assertion removal: Detects when a test file has `expect(...)` / `assert.*` calls **removed** while adding zero new assertions.
* Tooling suppression: Newly added `@ts-nocheck`, `@ts-ignore`, `eslint-disable`, or `biome-ignore` directives without an accompanying justification comment.

#### 6. `security/hardcoded-secret`

Runs a two-stage scanner on string literals and config values introduced by the pre-commit:

1. **Known Provider Signatures:** Regexes for AWS (`AKIA...`), GitHub (`ghp_`, `github_pat_`), Stripe (`sk_live_`, `whsec_`), OpenAI/Anthropic (`sk-ant-`, `sk-proj-`), Slack, and PEM private key headers.
2. **Shannon Entropy Check:** Flags long random-looking string literals assigned to sensitive identifiers (`secret`, `token`, `apiKey`, `password`, `privateKey`) while ignoring test fixtures, UUIDs, and placeholder strings (`example`, `dummy`, `xxx`, `your_key_here`).

---

## Operating Modes

`commit-sniffer` adapts to where you are in the development lifecycle. Its default target is the **pre-commit**: untracked files plus uncommitted edits that are about to be committed.

| Mode | Command | Pre-Commit Target | Primary Use Case |
| :--- | :--- | :--- | :--- |
| **Pre-Commit (Default)** | `commit-sniffer` | Untracked files (`git ls-files --others --exclude-standard`) + uncommitted tracked edits (`git diff HEAD`) | Auditing everything about to be committed before it lands. |
| **Staged** | `commit-sniffer --staged` | `git diff --cached` | Pre-commit hooks (Husky / Lefthook) and staged tracked edits. |
| **Working Tree** | `commit-sniffer --working` | Unstaged modifications to tracked files | Checking an AI agent's edits right after a turn. |
| **Branch / PR** | `commit-sniffer --base main` | `git diff main...HEAD` | Pull Request CI checks and pre-push gates. |
| **Commit** | `commit-sniffer --commit HEAD` | Single commit (`<sha>~1..<sha>`) | Auditing a specific commit or `git bisect`. |
| **Agent Hook** | `commit-sniffer --agent` | Default pre-commit target + compact JSON feedback | Machine-readable feedback loop for Claude Code / Cursor hooks so the agent self-corrects. |
| **Explain** | `commit-sniffer explain <rule-id>` | N/A | Prints rule documentation, examples, and remediation advice. |
| **Init** | `commit-sniffer init` | N/A | Detects repo tooling (Bun/Next/Drizzle/Compose) and writes `commit-sniffer.config.ts`. |

---

## CLI Reference & Options

```text
Usage: commit-sniffer [command] [options]

Commands:
  check (default)         Run policy checks on the pre-commit (untracked + uncommitted edits)
  init                    Generate a commit-sniffer.config.ts tailored to this repo
  explain <rule-id>       Show detailed docs & examples for a specific rule
  rules                   List all active rules and their current severities

Pre-Commit Target Options:
  --staged                Inspect staged changes only (git diff --cached)
  --working               Inspect unstaged working tree changes
  --base <ref>            Compare HEAD against a base branch/ref (e.g., origin/main)
  --commit <sha>          Inspect a single commit
  --files <glob...>       Restrict analysis to specific file globs

Policy & Execution Options:
  -c, --config <path>     Path to custom config file
  --strict                Treat all warnings as errors (exit code 1)
  --only <rules>          Comma-separated list of rule IDs to run
  --skip <rules>          Comma-separated list of rule IDs to skip
  --network               Allow opt-in npm registry lookups for new dependencies
  --max-files <n>         Override blast-radius max modified files threshold
  --no-cache              Disable incremental AST/content-hash caching

Output Options:
  -f, --format <type>     Output format: pretty | compact | json | sarif | markdown
  -o, --output <file>     Write report output to a file (useful for SARIF in CI)
  --agent                 Shortcut for `--format json --quiet-pass` on the default pre-commit target
  --quiet                 Only print errors and summary
  --no-color              Disable ANSI colors
  -v, --version           Print version
  -h, --help              Print help
```

---

## Configuration & Customisation

`commit-sniffer` works out of the box with sensible defaults, or can be customized via `commit-sniffer.config.ts` (recommended), `commit-sniffer.config.mjs`, or `.commit-snifferrc.json`.

### Type-Safe Config (`commit-sniffer.config.ts`)

```ts
import { defineConfig } from "commit-sniffer";

export default defineConfig({
  // Files/directories excluded from all checks
  ignore: [
    "**/dist/**",
    "**/coverage/**",
    "**/*.generated.ts",
    "fixtures/**",
  ],

  // Override rule severities: "error" | "warn" | "off"
  rules: {
    "env/undeclared-var": "error",
    "deps/install-script": "error",
    "deps/lockfile-drift": "error",
    "security/unsafe-sink": "error",
    "security/hardcoded-secret": "error",
    "tests/test-sabotage": "error",
    "scope/sensitive-zone": "warn",
    "scope/blast-radius": "warn",
    "tests/missing-test-update": "warn",
    "types/type-escape": "off",
  },

  // Rule-specific options
  env: {
    sources: [
      ".env.example",
      "docker-compose.yml",
      "wrangler.toml",
      "src/env.ts",
    ],
    ignoreVars: ["VERCEL_URL", "NEXT_RUNTIME"],
  },

  deps: {
    allowInstallScripts: ["esbuild", "sharp", "prisma"],
    allowlist: [], // Optional: if non-empty, only listed packages are allowed without warning
    blockUnpinned: true,
  },

  scope: {
    maxFiles: 25,
    maxLinesAdded: 800,
    sensitiveZones: [
      { name: "Authentication", pattern: "src/auth/**", requireTests: true },
      { name: "Billing", pattern: "src/billing/**", requireTests: true },
      { name: "DB Migrations", pattern: "drizzle/**", requireTests: false },
      { name: "CI Workflows", pattern: ".github/workflows/**", requireTests: false },
    ],
  },

  // Register custom project-specific rules
  customRules: [
    {
      id: "custom/no-console-in-api",
      severity: "warn",
      description: "Avoid raw console.log in API routes; use structured logger.",
      matchFiles: ["src/app/api/**/*.ts"],
      check(ctx) {
        return ctx.findAddedCalls("console.log").map((hit) => ({
          line: hit.line,
          message: "Use `logger.info()` instead of `console.log()` in API routes.",
          suggestion: "Import `logger` from `@/lib/logger`.",
        }));
      },
    },
  ],
});
```

### Inline Suppressions

When an exception is intentional, suppress a single finding with a required reason:

```ts
// commit-sniffer-ignore-next-line security/unsafe-sink -- sanitized via DOMPurify above
return <div dangerouslySetInnerHTML={{ __html: cleanHtml }} />;
```

*(Suppressions without a `-- reason` are flagged in `--strict` mode so agents cannot silently bypass rules.)*

---

## Output Formats & Exit Codes

### Deterministic Exit Codes

* **`0`** — All checks passed (or only warnings when `--strict` is not set).
* **`1`** — Policy violation (`error` findings, or `warn` findings under `--strict`).
* **`2`** — Execution/configuration error (invalid config, not a git repo, invalid `--base` ref).

### Example Pretty Output

```text
commit-sniffer v0.1.0  •  mode: pre-commit  •  7 pre-commit files (64ms)

  src/app/api/checkout/route.ts
    42:18  error  env/undeclared-var     `STRIPE_TAX_MODE` is not declared in .env.example
                                         ↳ Did you mean `STRIPE_PRICE_ID`?
    67:12  error  security/unsafe-sink   Interpolated template passed to `db.execute()`
                                         ↳ Use parameterized queries or Drizzle `sql` tag.

  package.json
    19:5   error  deps/install-script    Newly added package `sketchy-helper@1.0.2` defines a `postinstall` script

  src/auth/session.ts
     1:1   warn   scope/sensitive-zone   Modified sensitive zone [Authentication] without a matching test update

────────────────────────────────────────────────────────────────────────
  ✖ 3 errors, 1 warning  (exit 1)
  Run `commit-sniffer explain <rule-id>` for remediation details.
```

### Supported Formats

* **`pretty`** — Colorized human-readable terminal report with code excerpts and suggestions.
* **`compact`** — Single-line `file:line:col [severity] rule-id message` format (IDE problem matchers).
* **`json`** — Structured machine-readable payload ideal for AI coding agents and custom scripts.
* **`sarif`** — SARIF v2.1.0 output for native GitHub Code Scanning / PR inline annotations.
* **`markdown`** — Clean summary table ready to post as a GitHub PR comment.

---

## Workflow Integrations (Git Hooks, CI, AI Agents)

### 1. Pre-Commit Hook (Lefthook / Husky)

```yaml
# lefthook.yml
pre-commit:
  commands:
    commit-sniffer:
      run: bunx commit-sniffer
```

### 2. GitHub Actions with Native PR Annotations (SARIF)

```yaml
name: commit-sniffer
on: [pull_request]

jobs:
  audit:
    runs-on: ubuntu-latest
    permissions:
      security-events: write
      contents: read
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: oven-sh/setup-bun@v2
      - run: bunx commit-sniffer --base origin/${{ github.base_ref }} --format sarif --output commit-sniffer.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: commit-sniffer.sarif
```

### 3. AI Coding Agent Post-Edit Hook (Claude Code / Cursor)

Wire `commit-sniffer --agent` into your agent's post-edit hook so the agent receives immediate structured feedback and fixes its own hallucinations before you even review the pre-commit:

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "bunx commit-sniffer --agent"
          }
        ]
      }
    ]
  }
}
```

---

## Bun TypeScript Library Setup & Repo Layout

`commit-sniffer` is built with a **Bun + TypeScript library boilerplate** that dual-ships a fast CLI binary (`bin/commit-sniffer`) and a programmatic TypeScript API (`defineConfig`, `runPreCommit`) compatible with both **Bun** and **Node.js (>= 20)**.

### Project Structure

```text
commit-sniffer/
├── src/
│   ├── cli.ts                  # CLI entrypoint (#!/usr/bin/env node) using cac/commander
│   ├── index.ts                # Public library exports (defineConfig, runPreCommit, types)
│   ├── config/
│   │   ├── loader.ts           # Loads commit-sniffer.config.ts / .commit-snifferrc.json
│   │   └── schema.ts           # Zod schema & default config
│   ├── git/
│   │   ├── pre-commit.ts       # Collects untracked files + uncommitted line ranges
│   │   └── types.ts            # PreCommitFile, AddedRange, LineRange
│   ├── ast/
│   │   ├── parser.ts           # oxc-parser wrapper + pre-commit-to-AST intersection helpers
│   │   └── queries.ts          # Reusable AST matchers (env reads, calls, JSX, imports)
│   ├── context/
│   │   ├── env-sources.ts      # .env.example, compose, wrangler.toml extractors
│   │   └── manifests.ts        # package.json & lockfile pre-commit extractors
│   ├── rules/
│   │   ├── registry.ts         # Rule registration & parallel runner
│   │   ├── env-undeclared.ts
│   │   ├── deps-install-script.ts
│   │   ├── deps-lockfile-drift.ts
│   │   ├── security-unsafe-sink.ts
│   │   ├── security-hardcoded-secret.ts
│   │   ├── scope-sensitive-zone.ts
│   │   ├── scope-blast-radius.ts
│   │   └── tests-sabotage.ts
│   └── reporters/
│       ├── pretty.ts
│       ├── compact.ts
│       ├── json.ts
│       ├── sarif.ts
│       └── markdown.ts
├── fixtures/                   # Intentionally broken pre-commits for integration tests
├── test/                       # Unit + E2E git-repo fixture tests (`bun test`)
├── package.json
├── tsconfig.json
└── README.md
```

### Key `package.json` Setup (Bun Library + npm CLI)

```json
{
  "name": "commit-sniffer",
  "version": "0.1.0",
  "description": "Deterministic pre-commit, CI, and AI-agent policy gate for files about to be committed",
  "type": "module",
  "bin": {
    "commit-sniffer": "./dist/cli.js"
  },
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js"
    }
  },
  "files": ["dist", "README.md", "LICENSE"],
  "engines": {
    "node": ">=20.0.0"
  },
  "scripts": {
    "dev": "bun run src/cli.ts",
    "build": "bun build src/cli.ts src/index.ts --outdir dist --target node --format esm --splitting && tsc --emitDeclarationOnly",
    "test": "bun test",
    "typecheck": "tsc --noEmit",
    "prepublishOnly": "bun run typecheck && bun run test && bun run build"
  }
}
```

### Local Development

```bash
# Install dependencies
bun install

# Audit the current pre-commit (untracked files + uncommitted edits)
bun run dev

# Run unit and git-fixture integration tests
bun test

# Build Node + Bun compatible dist/ and .d.ts files
bun run build
```

---

## Roadmap

* [x] Core pre-commit file collector & pre-commit-scoped AST intersection engine
* [x] v0.1.0 MVP: `env/undeclared-var`, `deps/install-script`, `deps/lockfile-drift`, `security/unsafe-sink`, `tests/test-sabotage`, `pretty` & `json` reporters
* [x] v0.2.0: `sarif` & `markdown` reporters, `scope/sensitive-zone`, `security/hardcoded-secret`, `commit-sniffer init`
* [x] v0.3.0: Opt-in `--network` npm supply-chain metadata checks (package age, deprecation, provenance)
* [x] v0.4.0: Plugin API for framework-specific packs (Next.js, Drizzle, Cloudflare Workers)
* [x] v0.5.0: Content-hash caching & benchmark suite across monorepos

---

## License

MIT © Ankur Sarkar
