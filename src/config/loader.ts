import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { ConfigError } from "../errors.js";
import { parseUserConfig, resolveConfig, type ResolvedConfig } from "./schema.js";

export const CONFIG_FILES = [
  "commit-sniffer.config.ts",
  "commit-sniffer.config.mjs",
  ".commit-snifferrc.json",
] as const;

export interface LoadConfigOptions {
  cwd: string;
  configPath?: string;
}

export interface LoadedConfig {
  config: ResolvedConfig;
  /** Absolute path to the loaded config file, or null when defaults were used. */
  source: string | null;
}

/** Discover and load the project configuration, falling back to defaults. */
export async function loadConfig(options: LoadConfigOptions): Promise<LoadedConfig> {
  const cwd = options.cwd;
  let filePath: string | undefined;

  if (options.configPath !== undefined && options.configPath !== "") {
    filePath = resolve(cwd, options.configPath);
    if (!existsSync(filePath)) {
      throw new ConfigError(`Config file not found: ${options.configPath}`);
    }
  } else {
    for (const name of CONFIG_FILES) {
      const candidate = resolve(cwd, name);
      if (existsSync(candidate)) {
        filePath = candidate;
        break;
      }
    }
  }

  if (filePath === undefined) {
    return { config: resolveConfig(), source: null };
  }

  const display = relative(cwd, filePath) || filePath;
  const raw = await loadRawConfig(filePath, display);
  return { config: parseUserConfig(raw, display), source: filePath };
}

async function loadRawConfig(filePath: string, display: string): Promise<unknown> {
  const ext = extname(filePath).toLowerCase();

  if (ext === ".json") {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (err) {
      throw new ConfigError(`Failed to read config (${display}): ${errorMessage(err)}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (err) {
      throw new ConfigError(`Failed to parse JSON config (${display}): ${errorMessage(err)}`);
    }
  }

  if (![".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"].includes(ext)) {
    throw new ConfigError(
      `Unsupported config file extension "${ext || "(none)"}" (${display}). Expected .ts, .mjs, .js, or .json.`,
    );
  }

  // Allow `import { defineConfig } from "commit-sniffer"` inside TS/MJS configs
  // even when the package is not installed in the target repository.
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    moduleCache: false,
    alias: { "commit-sniffer": publicEntryPath() },
  });

  let mod: unknown;
  try {
    mod = await jiti.import(filePath);
  } catch (err) {
    throw new ConfigError(`Failed to load config (${display}): ${errorMessage(err)}`);
  }

  if (mod === null || typeof mod !== "object" || !("default" in mod)) {
    throw new ConfigError(`Config file must have a default export (${display})`);
  }
  return (mod as { default: unknown }).default;
}

/** Resolve the public `commit-sniffer` entry in both source and built layouts. */
function publicEntryPath(): string {
  const candidates = ["../index.ts", "../index.js", "./index.ts", "./index.js"];
  for (const rel of candidates) {
    const candidate = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(candidate)) return candidate;
  }
  return fileURLToPath(new URL("../index.js", import.meta.url));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
