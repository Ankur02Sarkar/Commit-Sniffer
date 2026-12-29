import { walkAst, type AstNode } from "./parser.js";

export type EnvObjectKind = "process.env" | "Bun.env" | "import.meta.env";

export interface EnvReference {
  /** Environment variable name referenced by the code. */
  name: string;
  kind: "member" | "computed" | "destructuring";
  object: EnvObjectKind;
  /** UTF-16 offset of the name token, used for line/column reporting. */
  start: number;
  end: number;
}

function asNode(value: unknown): AstNode | null {
  if (value === null || typeof value !== "object") return null;
  const candidate = value as { type?: unknown; start?: unknown; end?: unknown };
  if (typeof candidate.type !== "string") return null;
  if (typeof candidate.start !== "number" || typeof candidate.end !== "number") return null;
  return value as AstNode;
}

/** Unwrap expression wrappers that do not change the referenced value. */
export function unwrapExpression(value: unknown): AstNode | null {
  let current = asNode(value);
  while (
    current !== null &&
    (current.type === "ChainExpression" ||
      current.type === "TSAsExpression" ||
      current.type === "TSNonNullExpression" ||
      current.type === "TSSatisfiesExpression" ||
      current.type === "TSTypeAssertion" ||
      current.type === "ParenthesizedExpression")
  ) {
    current = asNode(current.expression);
  }
  return current;
}

/** Value of a string literal or an expression-free template literal. */
export function staticStringValue(node: AstNode | null): string | null {
  if (node === null) return null;
  if (node.type === "Literal") {
    return typeof node.value === "string" ? node.value : null;
  }
  if (node.type === "TemplateLiteral") {
    const expressions = node.expressions;
    const quasis = node.quasis;
    if (
      Array.isArray(expressions) &&
      expressions.length === 0 &&
      Array.isArray(quasis) &&
      quasis.length === 1
    ) {
      const element = asNode(quasis[0]);
      const value = element?.value as { cooked?: unknown; raw?: unknown } | undefined;
      if (typeof value?.cooked === "string") return value.cooked;
      if (typeof value?.raw === "string") return value.raw;
    }
  }
  return null;
}

/** Static name of a property key: identifier when not computed, string/template when computed. */
export function propertyKeyName(key: AstNode | null, computed: boolean): string | null {
  if (key === null) return null;
  if (!computed) {
    if (key.type === "Identifier" && typeof key.name === "string") return key.name;
    return null;
  }
  return staticStringValue(key);
}

function memberPropertyName(member: AstNode): string | null {
  return propertyKeyName(asNode(member.property), member.computed === true);
}

function envObjectKind(value: unknown): EnvObjectKind | null {
  const node = unwrapExpression(value);
  if (node === null || node.type !== "MemberExpression") return null;
  if (memberPropertyName(node) !== "env") return null;

  const object = unwrapExpression(node.object);
  if (object === null) return null;

  if (object.type === "Identifier") {
    if (object.name === "process") return "process.env";
    if (object.name === "Bun") return "Bun.env";
    return null;
  }

  if (object.type === "MetaProperty") {
    const meta = asNode(object.meta);
    const property = asNode(object.property);
    if (
      meta?.type === "Identifier" &&
      meta.name === "import" &&
      property?.type === "Identifier" &&
      property.name === "meta"
    ) {
      return "import.meta.env";
    }
  }

  return null;
}

function collectPatternReferences(
  patternValue: unknown,
  object: EnvObjectKind,
  out: EnvReference[],
): void {
  const pattern = asNode(patternValue);
  if (pattern === null || pattern.type !== "ObjectPattern") return;
  const properties = pattern.properties;
  if (!Array.isArray(properties)) return;

  for (const item of properties) {
    const property = asNode(item);
    if (property === null || property.type !== "Property") continue; // RestElement cannot be resolved statically
    const key = asNode(property.key);
    const name = propertyKeyName(key, property.computed === true);
    if (name === null || name === "" || key === null) continue;
    out.push({
      name,
      kind: "destructuring",
      object,
      start: key.start,
      end: key.end,
    });
  }
}

/**
 * Collect static references to environment variables:
 * member access, computed string access, and object destructuring from
 * `process.env`, `Bun.env`, and `import.meta.env`.
 */
export function collectEnvReferences(program: AstNode): EnvReference[] {
  const refs: EnvReference[] = [];

  walkAst(program, (node) => {
    if (node.type === "MemberExpression") {
      const object = envObjectKind(node.object);
      if (object === null) return;
      const property = asNode(node.property);
      if (property === null) return;
      const name = propertyKeyName(property, node.computed === true);
      if (name === null || name === "") return;
      refs.push({
        name,
        kind: node.computed === true ? "computed" : "member",
        object,
        start: property.start,
        end: property.end,
      });
      return;
    }

    if (node.type === "VariableDeclarator") {
      const object = envObjectKind(node.init);
      if (object !== null) collectPatternReferences(node.id, object, refs);
      return;
    }

    if (node.type === "AssignmentExpression" || node.type === "AssignmentPattern") {
      const object = envObjectKind(node.right);
      if (object !== null) collectPatternReferences(node.left, object, refs);
    }
  });

  return refs;
}
