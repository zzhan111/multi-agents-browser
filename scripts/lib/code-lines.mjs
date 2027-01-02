// For scripts/check-repo.sh: the code of JavaScript and TypeScript files, line by line, with the
// comments taken out as TypeScript's parser finds them, so a "/*" in a string, a template or a
// regular expression starts no comment, and a "*/" outside one ends nothing. An awk over the raw
// text cannot tell those apart.
// Usage: node scripts/lib/code-lines.mjs <file>...
// Prints, for each line that holds code, "<file>\x1f<line number>\x1f<code, lower case>\x1f<the line as written>".
import { readFileSync } from "node:fs";
import ts from "typescript";

const SEP = "\x1f";
const out = [];
for (const file of process.argv.slice(2)) {
  const text = readFileSync(file, "utf8");
  const kind = /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : /\.(ts|mts|cts)$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const code = text.split("");
  const blank = (ranges) => {
    for (const r of ranges ?? []) for (let i = r.pos; i < r.end; i++) if (code[i] !== "\n" && code[i] !== "\r") code[i] = " ";
  };
  // Every comment lies before a token or after it on its line; the file's last token is EndOfFile.
  const visit = (node) => {
    blank(ts.getLeadingCommentRanges(text, node.pos));
    blank(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  const lines = text.split("\n");
  code.join("").split("\n").forEach((line, i) => {
    if (line.trim()) out.push([file, i + 1, line.toLowerCase(), lines[i].replace(/\r$/, "")].join(SEP));
  });
}
process.stdout.write(out.length ? `${out.join("\n")}\n` : "");
