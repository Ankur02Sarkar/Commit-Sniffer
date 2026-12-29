import { describe, expect, test } from "bun:test";
import { runPreCommit } from "../src/engine.js";
import type { RunReport } from "../src/types.js";
import { createRepo } from "./helpers/git-repo.js";

async function scan(source: string, filePath = "src/app.tsx"): Promise<RunReport> {
  const repo = createRepo();
  try {
    repo.write(filePath, source);
    return await runPreCommit({ cwd: repo.dir, only: ["security/unsafe-sink"] });
  } finally {
    repo.cleanup();
  }
}

function lineNumbers(report: RunReport): Array<number | undefined> {
  return report.findings.map((finding) => finding.line);
}

describe("security/unsafe-sink: XSS sinks", () => {
  test("flags dangerouslySetInnerHTML, innerHTML/outerHTML assignments and document.write", async () => {
    const lines = [
      "export const el = <div dangerouslySetInnerHTML={{ __html: html }} />;",
      "target.innerHTML = userInput;",
      "target.outerHTML = userInput;",
      'target["innerHTML"] = userInput;',
      "document.write(userInput);",
      "window.document.write(userInput);",
      "target.textContent = userInput;",
      "const x = target.innerHTML;",
      'const obj = { innerHTML: "ok" };',
      "",
    ];
    const report = await scan(lines.join("\n"), "src/app.tsx");

    expect(lineNumbers(report)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(report.exitCode).toBe(1);

    const jsx = report.findings[0]!;
    expect(jsx.ruleId).toBe("security/unsafe-sink");
    expect(jsx.severity).toBe("error");
    expect(jsx.file).toBe("src/app.tsx");
    expect(jsx.line).toBe(1);
    expect(jsx.column).toBe(lines[0]!.indexOf("dangerouslySetInnerHTML") + 1);
    expect(jsx.endLine).toBe(1);
    expect(jsx.excerpt).toBe(lines[0]);
    expect(jsx.message).toBe(
      "Unsafe JSX attribute `dangerouslySetInnerHTML` can inject unsanitized HTML",
    );
    expect(jsx.suggestion).toContain("DOMPurify");

    const inner = report.findings[1]!;
    expect(inner.message).toBe(
      "Direct assignment to `.innerHTML` can inject unsanitized HTML",
    );
    expect(inner.column).toBe(1);
    expect(inner.excerpt).toBe("target.innerHTML = userInput;");

    expect(report.findings[2]!.message).toContain("`.outerHTML`");
    expect(report.findings[3]!.message).toContain("`.innerHTML`");
    expect(report.findings[4]!.message).toBe(
      "`document.write()` writes raw HTML into the document",
    );
    expect(report.findings[5]!.message).toBe(
      "`window.document.write()` writes raw HTML into the document",
    );
  });

  test("safe JSX and text assignments are not flagged", async () => {
    const report = await scan(
      [
        "export const el = <div>{safeText}</div>;",
        "target.textContent = safeText;",
        "el.setAttribute('title', text);",
        "",
      ].join("\n"),
      "src/safe.tsx",
    );
    expect(report.findings).toEqual([]);
  });
});

describe("security/unsafe-sink: code execution", () => {
  test("flags eval, Function constructors and string timers", async () => {
    const lines = [
      "eval(code);",
      "globalThis.eval(code);",
      "window.eval(code);",
      'const f = new Function("a", "return a");',
      'const g = Function("return 1");',
      'setTimeout("alert(1)", 100);',
      "setInterval(`tick(${x})`, 100);",
      "setTimeout(() => {}, 100);",
      "setTimeout(fn, 100);",
      "const fn = Function;",
      "const safe = JSON.parse(text);",
      "",
    ];
    const report = await scan(lines.join("\n"), "src/code.ts");

    expect(lineNumbers(report)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "`eval()` executes dynamically generated code",
      "`globalThis.eval()` executes dynamically generated code",
      "`window.eval()` executes dynamically generated code",
      "`new Function()` executes dynamically generated code",
      "`Function()` executes dynamically generated code",
      "`setTimeout()` with a string argument executes code",
      "`setInterval()` with a string argument executes code",
    ]);
    expect(report.findings[3]!.excerpt).toBe('const f = new Function("a", "return a");');
  });
});

describe("security/unsafe-sink: command injection", () => {
  test("flags exec/execSync/Bun.spawn/Bun.$ with interpolated commands only", async () => {
    const lines = [
      "exec(`ls ${dir}`);",
      "cp.execSync(`rm -rf ${target}`);",
      'exec("echo " + name);',
      'exec("echo static");',
      "exec(`echo static`);",
      "Bun.spawn([`sh`, `-c`, `echo ${input}`]);",
      'Bun.spawn(["ls", "-la"]);',
      "Bun.spawnSync(`ls ${dir}`);",
      "Bun.$`cat ${file}`;",
      "Bun.$`ls`;",
      'Bun.$("echo " + name);',
      "cp.exec({ command: `echo ${x}` });",
      "",
    ];
    const report = await scan(lines.join("\n"), "src/commands.ts");

    expect(lineNumbers(report)).toEqual([1, 2, 3, 6, 8, 9, 11, 12]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "Command built from interpolated template passed to `exec()`",
      "Command built from interpolated template passed to `cp.execSync()`",
      "Command built from interpolated template passed to `exec()`",
      "Command built from interpolated template passed to `Bun.spawn()`",
      "Command built from interpolated template passed to `Bun.spawnSync()`",
      "Command built from interpolated template passed to `Bun.$`",
      "Command built from interpolated template passed to `Bun.$()`",
      "Command built from interpolated template passed to `cp.exec()`",
    ]);
    expect(report.findings[0]!.suggestion).toContain("Pass command arguments as an array");
  });
});

describe("security/unsafe-sink: SQL injection", () => {
  test("flags interpolated templates passed to query/execute/raw unless using a safe SQL tag", async () => {
    const lines = [
      "db.query(`SELECT * FROM users WHERE id = ${id}`);",
      "db.execute(`DELETE FROM t WHERE id = ${id}`);",
      "db.raw(`SELECT ${col} FROM t`);",
      'connection["query"](`SELECT ${x}`);',
      "db.query(sql`SELECT * FROM users WHERE id = ${id}`);",
      "db.execute(Prisma.sql`SELECT * FROM t WHERE id = ${id}`);",
      "db.raw(db.sql`SELECT ${id}`);",
      "db.execute(otherTag`SELECT ${id}`);",
      "db.execute(sql.raw`SELECT ${id}`);",
      "db.query(`SELECT * FROM users`);",
      'db.query("SELECT 1");',
      "const q = sql`SELECT ${id}`;",
      "",
    ];
    const report = await scan(lines.join("\n"), "src/sql.ts");

    expect(lineNumbers(report)).toEqual([1, 2, 3, 4, 8, 9]);
    expect(report.findings.map((f) => f.message)).toEqual([
      "Interpolated template passed to `db.query()`",
      "Interpolated template passed to `db.execute()`",
      "Interpolated template passed to `db.raw()`",
      "Interpolated template passed to `connection.query()`",
      "Interpolated template passed to `db.execute()`",
      "Interpolated template passed to `db.execute()`",
    ]);
    expect(report.findings[0]!.suggestion).toContain("parameterized queries");
  });
});

describe("security/unsafe-sink: scoping and AST precision", () => {
  test("reports only added lines and ignores comments, strings and TS wrappers where appropriate", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/legacy.ts",
        [
          "eval(oldCode);",
          "target.innerHTML = oldHtml;",
          "db.query(`SELECT ${oldId}`);",
          "",
        ].join("\n"),
      );
      repo.commit("legacy");

      // Only a clean line appended: legacy sinks are outside the added ranges.
      repo.write(
        "src/legacy.ts",
        [
          "eval(oldCode);",
          "target.innerHTML = oldHtml;",
          "db.query(`SELECT ${oldId}`);",
          "export const ok = true;",
          "",
        ].join("\n"),
      );
      const cleanAppend = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
      });
      expect(cleanAppend.findings).toEqual([]);

      // Modifying the sink line flags it.
      repo.write(
        "src/legacy.ts",
        [
          "eval(newCode);",
          "target.innerHTML = oldHtml;",
          "db.query(`SELECT ${oldId}`);",
          "export const ok = true;",
          "",
        ].join("\n"),
      );
      const modified = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
      });
      expect(modified.findings).toHaveLength(1);
      expect(modified.findings[0]!.line).toBe(1);
      expect(modified.findings[0]!.excerpt).toBe("eval(newCode);");

      // Comments and string literals never match.
      repo.write(
        "src/comments.ts",
        [
          "// eval(x); el.innerHTML = y;",
          '/* new Function("x") setTimeout("y") */',
          'const s = "db.query(`SELECT ${id}`)";',
          "const t = 'eval(code)';",
          "",
        ].join("\n"),
      );
      const withComments = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
      });
      expect(withComments.findings).toHaveLength(1);
      expect(withComments.findings[0]!.file).toBe("src/legacy.ts");
    } finally {
      repo.cleanup();
    }
  });

  test("unwraps TypeScript assertions around callees and members", async () => {
    const report = await scan(
      ["(eval as any)(code);", "entry!.innerHTML = userHtml;", ""].join("\n"),
      "src/typed.ts",
    );
    expect(lineNumbers(report)).toEqual([1, 2]);
    expect(report.findings[0]!.message).toBe("`eval()` executes dynamically generated code");
    expect(report.findings[1]!.message).toContain("`.innerHTML`");
  });

  test("respects severity overrides", async () => {
    const repo = createRepo();
    try {
      repo.write(".commit-snifferrc.json", JSON.stringify({ rules: { "security/unsafe-sink": "off" } }));
      repo.commit("config");
      repo.write("src/app.ts", "eval(code);\n");
      const off = await runPreCommit({ cwd: repo.dir, only: ["security/unsafe-sink"] });
      expect(off.findings).toEqual([]);

      repo.write(".commit-snifferrc.json", JSON.stringify({ rules: { "security/unsafe-sink": "warn" } }));
      repo.add(".commit-snifferrc.json");
      repo.git("commit", "-q", "-m", "warn");
      const warn = await runPreCommit({ cwd: repo.dir, only: ["security/unsafe-sink"] });
      expect(warn.findings[0]!.severity).toBe("warn");
      expect(warn.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });
});

describe("security/unsafe-sink: inline suppressions", () => {
  test("suppresses the PLAN example and multi-line call spans", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/component.tsx",
        [
          "export function C({ cleanHtml }: { cleanHtml: string }) {",
          "  // commit-sniffer-ignore-next-line security/unsafe-sink -- sanitized via DOMPurify above",
          "  return <div dangerouslySetInnerHTML={{ __html: cleanHtml }} />;",
          "}",
          "",
          "// commit-sniffer-ignore-next-line security/unsafe-sink -- vetted at call start",
          "db.execute(",
          "  `SELECT * FROM t WHERE id = ${id}`,",
          ");",
          "db.execute(",
          "  // commit-sniffer-ignore-next-line security/unsafe-sink -- vetted inside args",
          "  `SELECT * FROM t WHERE id = ${id}`,",
          ");",
          "",
        ].join("\n"),
      );

      const report = await runPreCommit({ cwd: repo.dir, only: ["security/unsafe-sink"] });
      expect(report.findings).toEqual([]);
      expect(report.exitCode).toBe(0);

      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
        strict: true,
      });
      expect(strict.findings).toEqual([]);
      expect(strict.exitCode).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  test("a wrong rule id does not suppress and a reasonless directive is flagged in strict mode", async () => {
    const repo = createRepo();
    try {
      repo.write(
        "src/a.ts",
        [
          "// commit-sniffer-ignore-next-line tests/test-sabotage -- wrong rule",
          "eval(a);",
          "// commit-sniffer-ignore-next-line security/unsafe-sink",
          "eval(b);",
          "",
        ].join("\n"),
      );

      const normal = await runPreCommit({ cwd: repo.dir, only: ["security/unsafe-sink"] });
      expect(normal.findings).toHaveLength(1);
      expect(normal.findings[0]!.line).toBe(2);

      const strict = await runPreCommit({
        cwd: repo.dir,
        only: ["security/unsafe-sink"],
        strict: true,
      });
      expect(strict.findings.map((f) => [f.ruleId, f.line])).toEqual([
        ["security/unsafe-sink", 2],
        ["suppression/no-reason", 3],
      ]);
      expect(strict.exitCode).toBe(1);
    } finally {
      repo.cleanup();
    }
  });
});
