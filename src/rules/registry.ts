import { envUndeclaredRule } from "./env-undeclared.js";
import { blastRadiusRule } from "./scope-blast-radius.js";
import type { RuleDefinition } from "./types.js";

/** All built-in rules, in documentation order. */
export const BUILTIN_RULES: RuleDefinition[] = [envUndeclaredRule, blastRadiusRule];

export function listRules(): RuleDefinition[] {
  return [...BUILTIN_RULES];
}

export function getRule(id: string): RuleDefinition | undefined {
  return BUILTIN_RULES.find((rule) => rule.id === id);
}
