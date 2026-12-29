import { isLockfilePath } from "./lockfiles.js";

export type ConfigFileKind =
  | "dotenv"
  | "json"
  | "yaml"
  | "toml"
  | "ini"
  | "shell"
  | "dockerfile"
  | "pem";

export interface ConfigValueEntry {
  /** Config key / env var name when the format associates a value with one. */
  key: string | null;
  /** Decoded/unescaped value as it should be scanned. */
  value: string;
  /** 0-based UTF-16 offsets of the raw value span inside the line text (for redaction). */
  start: number;
  end: number;
}

/** Determine whether a path is a supported config file format for secret scanning. */
export function detectConfigFileKind(filePath: string): ConfigFileKind | null {
  if (isLockfilePath(filePath)) return null;
  const slash = filePath.lastIndexOf("/");
  const base = (slash === -1 ? filePath : filePath.slice(slash + 1)).toLowerCase();

  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return "dotenv";
  if (base === ".envrc") return "shell";
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base.endsWith(".json")) return "json";
  if (base.endsWith(".yaml") || base.endsWith(".yml")) return "yaml";
  if (base.endsWith(".toml")) return "toml";
  if (
    base.endsWith(".ini") ||
    base.endsWith(".properties") ||
    base.endsWith(".conf") ||
    base.endsWith(".cfg")
  ) {
    return "ini";
  }
  if (base.endsWith(".sh") || base.endsWith(".bash") || base.endsWith(".zsh")) return "shell";
  if (base.endsWith(".pem") || base.endsWith(".key")) return "pem";
  return null;
}

/** Extract key/value candidates from a single line of a config file. */
export function extractConfigValues(
  kind: ConfigFileKind,
  lineText: string,
): ConfigValueEntry[] {
  switch (kind) {
    case "dotenv":
    case "shell":
      return extractKeyValue(
        lineText,
        /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/,
        ["#"],
      );
    case "ini":
      return extractIni(lineText);
    case "toml":
      return extractToml(lineText);
    case "yaml":
      return extractYaml(lineText);
    case "dockerfile":
      return extractDockerfile(lineText);
    case "json":
      return extractJson(lineText);
    case "pem":
      return extractPem(lineText);
  }
}

function extractKeyValue(
  line: string,
  pattern: RegExp,
  commentChars: readonly string[],
): ConfigValueEntry[] {
  const match = pattern.exec(line);
  if (match === null) return [];
  const parsed = parseClippedValue(line, match[0].length, commentChars);
  if (parsed === null) return [];
  return [{ key: match[2] ?? null, value: parsed.value, start: parsed.start, end: parsed.end }];
}

function extractIni(line: string): ConfigValueEntry[] {
  const trimmed = line.trimStart();
  if (trimmed === "" || trimmed.startsWith(";") || trimmed.startsWith("#") || trimmed.startsWith("[")) {
    return [];
  }
  const match = /^\s*([A-Za-z0-9_.-]+)\s*[:=]\s*/.exec(line);
  if (match === null) return [];
  const parsed = parseClippedValue(line, match[0].length, [";", "#"]);
  if (parsed === null) return [];
  return [{ key: match[1] ?? null, value: parsed.value, start: parsed.start, end: parsed.end }];
}

function extractToml(line: string): ConfigValueEntry[] {
  const trimmed = line.trimStart();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("[")) return [];
  const match = /^\s*("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*=\s*/.exec(line);
  if (match === null) return [];
  const parsed = parseClippedValue(line, match[0].length, ["#"]);
  if (parsed === null) return [];
  return [
    {
      key: stripQuotes(match[1] ?? ""),
      value: parsed.value,
      start: parsed.start,
      end: parsed.end,
    },
  ];
}

function extractYaml(line: string): ConfigValueEntry[] {
  const trimmed = line.trimStart();
  if (
    trimmed === "" ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("%") ||
    trimmed === "---" ||
    trimmed === "..."
  ) {
    return [];
  }

  const envList = /^\s*-\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*/.exec(line);
  if (envList !== null) {
    const parsed = parseClippedValue(line, envList[0].length, ["#"]);
    if (parsed === null) return [];
    return [{ key: envList[1] ?? null, value: parsed.value, start: parsed.start, end: parsed.end }];
  }

  const mapping =
    /^(\s*-\s+|\s*)((?:"[^"]*")|(?:'[^']*')|(?:[A-Za-z0-9_.-]+))\s*:\s*/.exec(line);
  if (mapping !== null) {
    const parsed = parseClippedValue(line, mapping[0].length, ["#"]);
    if (parsed === null) return [];
    return [
      {
        key: stripQuotes(mapping[2] ?? ""),
        value: parsed.value,
        start: parsed.start,
        end: parsed.end,
      },
    ];
  }

  const listItem = /^\s*-\s+/.exec(line);
  if (listItem !== null) {
    const parsed = parseClippedValue(line, listItem[0].length, ["#"]);
    if (parsed === null) return [];
    return [{ key: null, value: parsed.value, start: parsed.start, end: parsed.end }];
  }

  return [];
}

function extractDockerfile(line: string): ConfigValueEntry[] {
  const trimmed = line.trimStart();
  if (trimmed === "" || trimmed.startsWith("#")) return [];
  const match = /^\s*(?:ENV|ARG)\s+([A-Za-z_][A-Za-z0-9_]*)(?:=|\s+)\s*/.exec(line);
  if (match === null) return [];
  const parsed = parseClippedValue(line, match[0].length, ["#"]);
  if (parsed === null) return [];
  return [{ key: match[1] ?? null, value: parsed.value, start: parsed.start, end: parsed.end }];
}

function extractJson(line: string): ConfigValueEntry[] {
  const entries: ConfigValueEntry[] = [];
  const pattern =
    /"((?:[^"\\]|\\.)*)"\s*:\s*"((?:[^"\\]|\\.)*)"/dg;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    const rawKey = match[1] ?? "";
    const rawValue = match[2] ?? "";
    if (rawValue === "") continue;
    const indices = (
      match as RegExpExecArray & { indices?: Array<[number, number] | undefined> }
    ).indices;
    const span = indices?.[2];
    if (span === undefined) continue;
    entries.push({
      key: decodeJsonString(rawKey),
      value: decodeJsonString(rawValue),
      start: span[0],
      end: span[1],
    });
  }
  return entries;
}

function extractPem(line: string): ConfigValueEntry[] {
  const trimmed = line.trim();
  if (trimmed === "") return [];
  const start = line.indexOf(trimmed);
  return [{ key: null, value: trimmed, start, end: start + trimmed.length }];
}

interface ParsedValue {
  value: string;
  start: number;
  end: number;
}

/**
 * Parse a value starting at `rawIndex`: strip matching quotes or trailing inline
 * comments (preceded by whitespace), and return the inner value span within the line.
 */
function parseClippedValue(
  line: string,
  rawIndex: number,
  commentChars: readonly string[],
): ParsedValue | null {
  let i = rawIndex;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  if (i >= line.length) return null;

  const first = line[i];
  if (first === '"' || first === "'" || first === "`") {
    let j = i + 1;
    while (j < line.length) {
      const ch = line[j];
      if (first === '"' && ch === "\\") {
        j += 2;
        continue;
      }
      if (ch === first) break;
      j++;
    }
    const innerStart = i + 1;
    const innerEnd = Math.min(j, line.length);
    if (innerEnd <= innerStart) return null;
    return { value: line.slice(innerStart, innerEnd), start: innerStart, end: innerEnd };
  }

  let end = line.length;
  for (let j = i; j < line.length; j++) {
    const ch = line[j] as string;
    if (
      j > i &&
      commentChars.includes(ch) &&
      (line[j - 1] === " " || line[j - 1] === "\t")
    ) {
      end = j;
      break;
    }
  }
  let raw = line.slice(i, end);
  raw = raw.replace(/[ \t\r]+$/, "");
  if (raw === "") return null;
  return { value: raw, start: i, end: i + raw.length };
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' || first === "'" || first === "`") && last === first) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function decodeJsonString(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(`"${raw}"`);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}
