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
```

## Commands

```text
Usage: commit-sniffer [command] [options]

Commands:
  check (default)         Run policy checks on the pre-commit (untracked + uncommitted edits)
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
  --network               Allow opt-in npm registry lookups for new dependencies
  --max-files <n>         Override blast-radius max modified files threshold
  --no-cache              Disable incremental AST/content-hash caching

Output Options:
  -f, --format <type>     Output format: pretty | compact | json
  -o, --output <file>     Write report output to a file
  --agent                 Shortcut for --format json --quiet-pass on the default pre-commit target
  --quiet-pass            Suppress output when there are no findings
  --quiet                 Only print errors and summary
  --no-color              Disable ANSI colors
  -v, --version           Print version
  -h, --help              Print help
```

## What it checks

Every rule has a unique ID, default severity (`error` | `warn` | `off`), and a deterministic detection strategy. Planned rule IDs are accepted in configuration today; each becomes active as its rule ships.

| Rule ID | Category | Default | What It Catches |
| :--- | :--- | :---: | :--- |
| `scope/blast-radius` | Governance | `warn` | Pre-commit exceeds configured file spread or added-line thresholds (classic agent runaway edit). |

Run `commit-sniffer rules` to list rules and their effective severities, and `commit-sniffer explain <rule-id>` for docs and remediation advice.

## Configuration

`commit-sniffer` works with zero configuration. To customise it, add `commit-sniffer.config.ts` (recommended), `commit-sniffer.config.mjs`, or `.commit-snifferrc.json` to your repository root, or pass `-c <path>`.

```ts
import { defineConfig } from "commit-sniffer";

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
});
```

## Output formats & exit codes

* **`pretty`** — Colorized human-readable terminal report with aligned findings and suggestions.
* **`compact`** — Single-line `file:line:col [severity] rule-id message` format for IDE problem matchers.
* **`json`** — Structured machine-readable payload with `version`, `mode`, `ok`, `exitCode`, `strict`, `files`, `findings`, and `summary`.
* **`--agent`** — Prints one-line JSON on findings and nothing on a clean pass (`--format json --quiet-pass`).

Exit codes:

* **`0`** — All checks passed (or only warnings when `--strict` is not set).
* **`1`** — Policy violation (`error` findings, or `warn` findings under `--strict`).
* **`2`** — Execution/configuration error (not a git repo, invalid ref, invalid config, bad CLI usage).

## Development

Requires [Bun](https://bun.sh). The published CLI and library also run on Node.js >= 20.

```bash
bun install         # Install dependencies
bun run dev         # Run the CLI from source (bun run src/cli.ts)
bun test            # Run unit and git-fixture integration tests
bun check           # Type check with bun
bun run build       # Build dist/cli.js, dist/index.js and .d.ts files
```

### Project structure

```text
src/
├── cli.ts                    # CLI entrypoint (cac)
├── index.ts                  # Public library exports (defineConfig, runPreCommit, types)
├── engine.ts                 # Rule selection, execution, policy evaluation, report building
├── types.ts                  # Core types (PreCommitFile, Finding, RunReport, ...)
├── errors.ts                 # Exit-code-2 error classes
├── config/
│   ├── schema.ts             # Zod schema, defaults and rule catalog
│   ├── loader.ts             # Loads .ts / .mjs / .json configs via jiti
│   └── define.ts             # defineConfig helper
├── git/
│   ├── exec.ts               # git subprocess wrapper
│   └── pre-commit.ts         # Pre-commit intake: modes, unified=0 parsing, ranges, contents
├── rules/
│   ├── types.ts              # RuleDefinition / RuleContext
│   ├── registry.ts           # Built-in rule registry
│   └── scope-blast-radius.ts # scope/blast-radius rule
└── reporters/
    ├── pretty.ts
    ├── compact.ts
    ├── json.ts
    └── index.ts              # Format dispatcher
```

## License

MIT
