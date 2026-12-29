import type { UserConfig } from "./schema.js";
import type { CustomRuleConfig, PluginDefinition } from "../rules/types.js";

/** Identity helper that provides type checking for `commit-sniffer.config.ts`. */
export function defineConfig(config: UserConfig): UserConfig {
  return config;
}

/** Identity helper that provides type checking for custom rules in config files. */
export function defineRule(rule: CustomRuleConfig): CustomRuleConfig {
  return rule;
}

/** Identity helper that provides type checking for plugin definitions. */
export function definePlugin(plugin: PluginDefinition): PluginDefinition {
  return plugin;
}
