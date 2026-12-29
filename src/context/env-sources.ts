import { promises as fs } from "node:fs";
import { basename, extname, isAbsolute, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { parseSource, walkAst, type AstNode } from "../ast/parser.js";

export type EnvSourceKind = "dotenv" | "compose" | "wrangler" | "zod";

export interface EnvSourceSummary {
  /** Configured source path (repository-relative). */
  path: string;
  kind: EnvSourceKind;
  vars: string[];
}

export interface EnvGroundTruth {
  /** Union of every variable declared by an existing source file. */
  declared: Set<string>;
  /** Configured sources that existed and were parsed. */
  sources: EnvSourceSummary[];
  /** All configured source paths, in order. */
  configured: string[];
}

const JS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

/** Load declared env variable names from configured .env, compose, wrangler and Zod schema files. */
export async function loadEnvGroundTruth(
  root: string,
  configuredSources: readonly string[],
): Promise<EnvGroundTruth> {
  const declared = new Set<string>();
  const sources: EnvSourceSummary[] = [];

  for (const source of configuredSources) {
    const abs = isAbsolute(source) ? source : resolve(root, source);
    let text: string;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile()) continue;
      text = await fs.readFile(abs, "utf8");
    } catch {
      continue;
    }

    const kind = classifySource(source);
    let vars: string[];
    try {
      vars = extractVars(kind, source, text);
    } catch {
      continue;
    }

    const unique = [...new Set(vars)];
    for (const name of unique) declared.add(name);
    sources.push({ path: source, kind, vars: unique });
  }

  return { declared, sources, configured: [...configuredSources] };
}

function classifySource(source: string): EnvSourceKind {
  const ext = extname(source).toLowerCase();
  const base = basename(source).toLowerCase();
  if (JS_EXTENSIONS.has(ext)) return "zod";
  if (ext === ".yaml" || ext === ".yml") return "compose";
  if (ext === ".toml" || base === "wrangler.toml") return "wrangler";
  return "dotenv";
}

function extractVars(kind: EnvSourceKind, source: string, text: string): string[] {
  switch (kind) {
    case "dotenv":
      return extractDotenv(text);
    case "compose":
      return extractCompose(text);
    case "wrangler":
      return extractWrangler(text);
    case "zod":
      return extractZodKeys(source, text);
  }
}

const DOTENV_LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

function extractDotenv(text: string): string[] {
  const vars: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = DOTENV_LINE_RE.exec(line);
    if (match !== null) vars.push(match[1] as string);
  }
  return vars;
}

function extractCompose(text: string): string[] {
  const vars: string[] = [];
  const doc: unknown = parseYaml(text);
  if (!isRecord(doc)) return vars;
  const services = doc.services;
  if (!isRecord(services)) return vars;

  for (const service of Object.values(services)) {
    if (!isRecord(service)) continue;
    const environment = service.environment;
    if (Array.isArray(environment)) {
      for (const item of environment) {
        if (typeof item === "string") {
          const name = (item.split("=")[0] ?? "").trim();
          if (name !== "") vars.push(name);
        } else if (isRecord(item)) {
          for (const key of Object.keys(item)) vars.push(key);
        }
      }
    } else if (isRecord(environment)) {
      for (const key of Object.keys(environment)) vars.push(key);
    }
  }
  return vars;
}

function extractWrangler(text: string): string[] {
  const vars: string[] = [];
  const doc: unknown = parseToml(text);
  if (!isRecord(doc)) return vars;

  collectRecordKeys(doc.vars, vars);
  if (isRecord(doc.env)) {
    for (const env of Object.values(doc.env)) {
      if (isRecord(env)) collectRecordKeys(env.vars, vars);
    }
  }
  return vars;
}

function collectRecordKeys(value: unknown, out: string[]): void {
  if (!isRecord(value)) return;
  for (const key of Object.keys(value)) out.push(key);
}

const ZOD_OBJECT_METHODS = new Set(["object", "strictObject", "looseObject"]);

function extractZodKeys(source: string, text: string): string[] {
  const vars: string[] = [];
  const parsed = parseSource(source, text);

  walkAst(parsed.program, (node, parent) => {
    if (node.type !== "CallExpression") return;
    if (!isZodObjectCall(node)) return;

    // Only root schema definitions (`const env = z.object({...})`, `export default z.object({...})`),
    // not nested sub-schemas inside property values.
    const isRootInit =
      (parent?.type === "VariableDeclarator" && parent.init === node) ||
      (parent?.type === "ExportDefaultDeclaration" && parent.declaration === node) ||
      (parent?.type === "AssignmentExpression" && parent.right === node);
    if (!isRootInit) return;

    const args = node.arguments;
    if (!Array.isArray(args)) return;
    const argument = args[0] as AstNode | undefined;
    if (argument?.type !== "ObjectExpression" || !Array.isArray(argument.properties)) return;

    for (const item of argument.properties) {
      const property = item as AstNode;
      if (property?.type !== "Property" || property.computed === true) continue;
      const key = property.key as AstNode | undefined;
      if (key?.type === "Identifier" && typeof key.name === "string") {
        vars.push(key.name);
      } else if (key?.type === "Literal" && typeof key.value === "string") {
        vars.push(key.value);
      }
    }
  });

  return vars;
}

function isZodObjectCall(node: AstNode): boolean {
  const callee = node.callee as AstNode | undefined;
  if (callee?.type !== "MemberExpression" || callee.computed === true) return false;
  const object = callee.object as AstNode | undefined;
  const property = callee.property as AstNode | undefined;
  if (object?.type !== "Identifier" || object.name !== "z") return false;
  if (property?.type !== "Identifier" || typeof property.name !== "string") return false;
  return ZOD_OBJECT_METHODS.has(property.name);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
