import type { UserConfig } from "./schema.js";

/** Identity helper that provides type checking for `commit-sniffer.config.ts`. */
export function defineConfig(config: UserConfig): UserConfig {
  return config;
}
