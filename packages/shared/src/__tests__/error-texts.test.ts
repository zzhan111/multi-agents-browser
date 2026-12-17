/**
 * Batch 3 item 16, without naming call sites: parse every source file and
 * check each literal that becomes an error, hint or action against
 * errorInfoProblems. A literal reaches the caller when it is
 *   - an argument of errorResponse / HintedError / hintedError / usageError / exitJsonError / fail / new Error
 *   - the value of an `error`, `hint` or `action` property in an object literal
 * Template substitutions and other expressions are unknown text; ?: and ??/||
 * branches are checked one at a time, `+` joins its parts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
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

/** Every way `node` can evaluate to text built from literals; `hole` stands for the unknown parts. */
function texts(node: ts.Expression, hole: string): string[] {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return texts(node.expression, hole);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text + node.templateSpans.map((s) => hole + s.literal.text).join("")];
  if (ts.isConditionalExpression(node)) return [...texts(node.whenTrue, hole), ...texts(node.whenFalse, hole)];
  if (ts.isArrayLiteralExpression(node)) {
    const lines = node.elements.flatMap((e) => (ts.isExpression(e) ? texts(e, hole) : []));
    return lines.length ? [lines.join("\n")] : [];
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) return [...texts(node.left, hole), ...texts(node.right, hole)];
    if (op === ts.SyntaxKind.PlusToken) {
      const left = texts(node.left, hole);
      const right = texts(node.right, hole);
      if (!left.length && !right.length) return [];
      return (left.length ? left : [hole]).flatMap((l) => (right.length ? right : [hole]).map((r) => l + r));
    }
  }
  return [];
}

interface Found { where: string; role: Role; text: string }

function scan(file: string): Found[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const found: Found[] = [];
  const add = (node: ts.Expression | undefined, role: Role) => {
    if (!node) return;
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    // Unknown parts: a neutral word in an error, a non-letter in a hint.
    for (const text of texts(node, role === "error" ? "X" : "〓")) found.push({ where: `${relative(packagesDir, file)}:${line}`, role, text });
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression.getText(source);
      const a = node.arguments ?? ts.factory.createNodeArray<ts.Expression>();
      if (callee === "errorResponse") { add(a[2], "error"); add(a[3], "hint"); add(a[4], "action"); }
      else if (callee === "HintedError" || callee === "hintedError") { add(a[1], "error"); add(a[2], "hint"); add(a[3], "action"); }
      else if (callee === "usageError") { add(a[0], "error"); add(a[1], "hint"); }
      else if (callee === "exitJsonError" || callee === "Error") add(a[0], "error");
      else if (callee === "fail") add(a[1], "error");
    }
    if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent)) {
      const name = node.name.getText(source);
      if (name === "error" || name === "hint" || name === "action") add(node.initializer, name);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("every error, hint and action written in the source follows the wording rule", () => {
  const files = ["cli", "daemon", "mcp", "shared"].flatMap((p) => sourceFiles(join(packagesDir, p, "src")));
  const found = files.flatMap(scan);
  assert.ok(found.filter((f) => f.role === "hint").length > 40, `the scan sees the hints (${found.length} texts)`);
  const problems = found.flatMap((f) => errorInfoProblems({ [f.role]: f.text }).map((p) => `${f.where} ${p}`));
  assert.deepEqual(problems, []);
});
