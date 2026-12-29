import { depsInstallScriptRule } from "./deps-install-script.js";
import { depsLockfileDriftRule } from "./deps-lockfile-drift.js";
import { depsUnpinnedSuspiciousRule } from "./deps-unpinned-suspicious.js";
import { envUndeclaredRule } from "./env-undeclared.js";
import { blastRadiusRule } from "./scope-blast-radius.js";
import { securityUnsafeSinkRule } from "./security-unsafe-sink.js";
import { testsSabotageRule } from "./tests-sabotage.js";
import type { RuleDefinition } from "./types.js";

/** All built-in rules, in documentation order. */
export const BUILTIN_RULES: RuleDefinition[] = [
  envUndeclaredRule,
  depsInstallScriptRule,
  depsUnpinnedSuspiciousRule,
  depsLockfileDriftRule,
  securityUnsafeSinkRule,
  blastRadiusRule,
  testsSabotageRule,
];

export function listRules(): RuleDefinition[] {
  return [...BUILTIN_RULES];
}

export function getRule(id: string): RuleDefinition | undefined {
  return BUILTIN_RULES.find((rule) => rule.id === id);
}
