/**
 * Batch 3 item 16, without naming call sites: parse every source file and
 * check each text that becomes an error, hint or action against
 * errorInfoProblems. A text reaches the caller when it is
 *   - an argument of errorResponse / HintedError / hintedError / usageError / exitUsage /
 *     exitJsonError / fail / new Error (or any *Error class)
 *   - the value of an `error`, `hint` or `action` property in an object literal,
 *     including `{ error }` shorthand and quoted keys
 * Texts are followed through constants, variables, function return values
 * (across packages), template interpolations, ?: and ??/|| branches, `+`,
 * `+=` and `[...].join(sep)`. Anything else is unknown text (a hole).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { errorInfoProblems } from "../errors.js";

type Role = "error" | "hint" | "action";

const packagesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "node_modules" || name === "dist" ? [] : sourceFiles(path);
    return /\.ts$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

interface Found { where: string; role: Role; text: string }

/** Scan the given files as one program, so names resolve to their declarations, also across packages. */
export function scanSources(files: string[]): Found[] {
  const program = ts.createProgram(files, {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    baseUrl: packagesDir,
    paths: { "@ma-browser/shared": ["shared/src/index.ts"] },
  });
  const checker = program.getTypeChecker();
  const found: Found[] = [];
  const MAX = 64;

  const declarationOf = (node: ts.Node): ts.Declaration | undefined => {
    let symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
  };

  /** The expressions a function body returns (not those of nested functions). */
  const returnsOf = (fn: ts.SignatureDeclaration): ts.Expression[] => {
    const body = (fn as ts.FunctionLikeDeclaration).body;
    if (!body) return [];
    if (!ts.isBlock(body)) return [body];
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(body, visit);
    return out;
  };

  /** `x += "..."` appended to a variable after its declaration. */
  const appendsTo = (decl: ts.VariableDeclaration): ts.Expression[] => {
    const scope = decl.getSourceFile();
    const out: ts.Expression[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken && ts.isIdentifier(n.left) && declarationOf(n.left) === decl) out.push(n.right);
      ts.forEachChild(n, visit);
    };
    visit(scope);
    return out;
  };

  /** Every way `node` can evaluate to text; `hole` stands for unknown parts, [] for "not text". */
  const texts = (node: ts.Expression, hole: string, seen: Set<ts.Node> = new Set()): string[] => {
    if (seen.has(node) || seen.size > 40) return [];
    seen = new Set(seen).add(node);
    const t = (n: ts.Expression) => texts(n, hole, seen);
    const orHole = (n: ts.Expression) => { const r = t(n); return r.length ? r : [hole]; };
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) return t(node.expression);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
    if (ts.isTemplateExpression(node)) {
      let out = [node.head.text];
      for (const span of node.templateSpans) {
        const parts = orHole(span.expression);
        out = out.flatMap((o) => parts.map((p) => o + p + span.literal.text)).slice(0, MAX);
      }
      return out;
    }
    if (ts.isConditionalExpression(node)) return [...t(node.whenTrue), ...t(node.whenFalse)];
    if (ts.isArrayLiteralExpression(node)) {
      const lines = node.elements.flatMap((e) => (ts.isExpression(e) && !ts.isSpreadElement(e) ? orHole(e)[0] : []));
      return lines.length ? [lines.join("\n")] : [];
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return [...t(node.left), ...t(node.right)];
      if (op === ts.SyntaxKind.PlusToken) {
        const left = t(node.left);
        const right = t(node.right);
        if (!left.length && !right.length) return [];
        return (left.length ? left : [hole]).flatMap((l) => (right.length ? right : [hole]).map((r) => l + r)).slice(0, MAX);
      }
      return [];
    }
    if (ts.isCallExpression(node)) {
      // [...].join(sep)
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join" && ts.isArrayLiteralExpression(node.expression.expression)) {
        const sep = node.arguments[0] ? t(node.arguments[0])[0] ?? hole : ",";
        const parts = node.expression.expression.elements.map((e) => (ts.isExpression(e) ? orHole(e)[0] : hole));
        return [parts.join(sep)];
      }
      const decl = declarationOf(node.expression);
      if (decl && ts.isFunctionLike(decl) && !decl.getSourceFile().isDeclarationFile) return returnsOf(decl).flatMap(t).slice(0, MAX);
      return [];
    }
    if (ts.isIdentifier(node)) {
      const decl = declarationOf(node);
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer && !decl.getSourceFile().isDeclarationFile) {
        const base = t(decl.initializer);
        const extra = appendsTo(decl).flatMap(orHole);
        return extra.length ? base.flatMap((b) => [b, b + extra.join("")]) : base;
      }
      return [];
    }
    return [];
  };

  // TypeScript names files with forward slashes; on Windows, join() gives backslashes.
  const wanted = new Set(files.map((f) => f.replace(/\\/g, "/")));
  const scanned = program.getSourceFiles().filter((s) => !s.isDeclarationFile && wanted.has(s.fileName));
  // A scan that silently finds none of its files would pass every check.
  if (scanned.length !== wanted.size) {
    throw new Error(`scanned ${scanned.length} of ${wanted.size} files; missing e.g. ${[...wanted].find((f) => !scanned.some((s) => s.fileName === f))}`);
  }
  for (const source of scanned) {
    const add = (node: ts.Expression | undefined, role: Role) => {
      if (!node) return;
      const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      // Unknown parts: a neutral word in an error, a non-letter in a hint.
      // An unknown interpolation stands in as 〓 in a hint (not English prose) and as an
      // ASCII word in an error or action (a tab id, a path), so neither is judged as prose.
      for (const text of texts(node, role === "hint" ? "〓" : "X")) found.push({ where: `${relative(packagesDir, source.fileName)}:${line}`, role, text });
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText(source);
        const a = node.arguments ?? ts.factory.createNodeArray<ts.Expression>();
        if (callee === "errorResponse") { add(a[2], "error"); add(a[3], "hint"); add(a[4], "action"); }
        else if (callee === "HintedError" || callee === "hintedError") { add(a[1], "error"); add(a[2], "hint"); add(a[3], "action"); }
        else if (callee === "usageError") { add(a[0], "error"); add(a[1], "hint"); }
        else if (callee === "exitUsage") { add(a[1], "error"); add(a[2], "hint"); add(a[3], "action"); }
        else if (callee === "exitJsonError" || /^(?:[A-Z]\w*)?Error$/.test(callee) && callee !== "HintedError") {
          add(a[0], "error");
          // An error class of our own (RemoteError, ...) whose constructor takes `hint` / `action` parameters.
          const cls = ts.isNewExpression(node) ? declarationOf(ts.isPropertyAccessExpression(node.expression) ? node.expression.name : node.expression) : undefined;
          const ctor = cls && ts.isClassDeclaration(cls) ? cls.members.find(ts.isConstructorDeclaration) : undefined;
          ctor?.parameters.forEach((p, i) => {
            const name = p.name.getText();
            if (name === "hint" || name === "action") add(a[i], name);
          });
        }
        else if (callee === "fail") add(a[1], "error");
      }
      if (ts.isObjectLiteralExpression(node.parent ?? node) && (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))) {
        const name = node.name.getText(source).replace(/^["']|["']$/g, "");
        // `action` is also the protocol's command name ({ action: "click" }): only an error object's action is a fix command.
        const siblings = (node.parent as ts.ObjectLiteralExpression).properties.map((p) => p.name?.getText(source).replace(/^["']|["']$/g, ""));
        const isErrorObject = siblings.includes("error") || siblings.includes("hint");
        if (name === "error" || name === "hint" || (name === "action" && isErrorObject)) add(ts.isPropertyAssignment(node) ? node.initializer : node.name, name);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const files = ["cli", "daemon", "mcp", "shared"].flatMap((p) => sourceFiles(join(packagesDir, p, "src")));
const found = scanSources(files);

test("every error, hint and action written in the source follows the wording rule", (t) => {
  t.diagnostic(`scanned ${files.length} files, ${found.length} texts`);
  assert.ok(found.filter((f) => f.role === "hint").length > 40, `the scan sees the hints (${found.length} texts)`);
  const problems = found.flatMap((f) => errorInfoProblems({ [f.role]: f.text }).map((p) => `${f.where} ${p}`));
  assert.deepEqual(problems, []);
});

test("the scan follows constants, return values, shorthand properties, interpolations and joins", () => {
  // Each leak below is reachable only through one of those paths, as STALE_DAEMON_HINT
  // (a const) and explainCdpFailure (a return value in another file) were in review round 3.
  const dir = mkdtempSync(join(tmpdir(), "error-texts-"));
  try {
    writeFileSync(join(dir, "lib.ts"), `export function why(port: number) { if (port) return "Nothing on " + port + "; start Chrome with a port"; return "x"; }\n`);
    writeFileSync(join(dir, "use.ts"), [
      `import { why } from "./lib.js";`,
      `const STALE = "Daemon is old. Restart the daemon so both match";`,
      `const tail = "stop the daemon instead";`,
      `export function a() { throw new Error(STALE); }`,
      `export function b() { throw new Error(why(1)); }`,
      `export function c() { const error = "Cannot detach; " + tail; const hint = "默认浏览器不能断开。"; return { error, hint }; }`,
      `export function d(n: number) { return { "error": \`Bad input \${n}; \${tail}\`, hint: "x" }; }`,
      `export function e() { throw new TypeError(["Upload failed", "use --force to upload"].join("; ")); }`,
      `export function f() { let m = "Tab has no binding"; m += " — claim it first"; throw new Error(m); }`,
      `export function g() { return { error: "Tab gone", hint: "标签没了。", action: "restart the browser" }; }`,
      `export function h() { return { action: "click" }; }`,
      `class LinkError extends Error { constructor(m: string, readonly hint: string, readonly action: string) { super(m); } }`,
      `export function i() { throw new LinkError("Link down", "链接断了。", "reconnect the link"); }`,
      `export function j() { throw new LinkError("Link down", "The link is down", "ma-browser status"); }`,
    ].join("\n"));
    const leaks = scanSources([join(dir, "lib.ts"), join(dir, "use.ts")])
      .filter((f) => errorInfoProblems({ [f.role]: f.text }).length)
      .map((f) => `${f.where.replace(/^.*[\\/]/, "")} ${f.text}`);
    for (const line of [4, 5, 6, 7, 8, 9, 10, 13, 14]) assert.ok(leaks.some((l) => l.startsWith(`use.ts:${line} `)), `line ${line} is caught:\n${leaks.join("\n")}`);
    assert.ok(!leaks.some((l) => l.startsWith("use.ts:11 ")), "a protocol request's action is not a fix command");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
