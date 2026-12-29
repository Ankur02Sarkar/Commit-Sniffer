import type { PluginDefinition } from "../rules/types.js";
import { cloudflareWorkersPlugin } from "./packs/cloudflare-workers.js";
import { drizzlePlugin } from "./packs/drizzle.js";
import { nextjsPlugin } from "./packs/nextjs.js";

export const BUILTIN_PLUGIN_IDS = ["nextjs", "drizzle", "cloudflare-workers"] as const;
export type BuiltinPluginId = (typeof BUILTIN_PLUGIN_IDS)[number];

const PLUGIN_ALIASES: Record<string, BuiltinPluginId> = {
  nextjs: "nextjs",
  next: "nextjs",
  "next.js": "nextjs",
  drizzle: "drizzle",
  "drizzle-orm": "drizzle",
  "cloudflare-workers": "cloudflare-workers",
  cloudflare_workers: "cloudflare-workers",
  "cf-workers": "cloudflare-workers",
  cloudflare: "cloudflare-workers",
  workers: "cloudflare-workers",
};

/** Map a plugin name or alias to its canonical built-in plugin id. */
export function canonicalPluginId(name: string): BuiltinPluginId | undefined {
  return PLUGIN_ALIASES[name.trim().toLowerCase()];
}

const PLUGIN_FACTORIES: Record<BuiltinPluginId, () => PluginDefinition> = {
  nextjs: nextjsPlugin,
  drizzle: drizzlePlugin,
  "cloudflare-workers": cloudflareWorkersPlugin,
};

/** Resolve a built-in plugin by id or alias; returns a fresh definition. */
export function getBuiltinPlugin(name: string): PluginDefinition | undefined {
  const id = canonicalPluginId(name);
  if (id === undefined) return undefined;
  return PLUGIN_FACTORIES[id]();
}

/** All built-in plugin definitions, in documentation order. */
export function listBuiltinPlugins(): PluginDefinition[] {
  return BUILTIN_PLUGIN_IDS.map((id) => PLUGIN_FACTORIES[id]());
}

/** Snapshot of all built-in plugin definitions. */
export const BUILTIN_PLUGINS: readonly PluginDefinition[] = listBuiltinPlugins();

export { cloudflareWorkersPlugin, drizzlePlugin, nextjsPlugin };
