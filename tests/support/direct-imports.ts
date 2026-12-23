import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { Plugin } from "vitest/config";

const SOURCE = /\.tsx?$/;

/**
 * In a test an import through an index.ts leads straight to the file that defines the name. Through it a test file loaded 188
 * of 256 source files, so nearly every change seemed to touch nearly every test. What is not loaded cannot matter either,
 * so `vitest --changed` may trust this. The release is built from the real imports, and the bench loads that build.
 */
export function directImports(root: string): Plugin {
  const parsed = new Map<string, ts.SourceFile>();
  const parse = (file: string, text = readFileSync(file, "utf8")): ts.SourceFile =>
    ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const statementsOf = (file: string): readonly ts.Statement[] => {
    const known = parsed.get(file) ?? parse(file);
    parsed.set(file, known);
    return known.statements;
  };
  const find = (from: string, name: string): string | null => {
    const base = name.startsWith("@/") ? path.join(root, name.slice(2)) : name.startsWith(".") ? path.resolve(path.dirname(from), name) : null;
    if (base === null) return null;
    return [base, base + ".ts", base + ".tsx", path.join(base, "index.ts")]
      .find((file) => SOURCE.test(file) && existsSync(file) && statSync(file).isFile()) ?? null;
  };
  /** A file that only hands on what others define. One with a statement of its own does something when it is loaded. */
  const onlyHandsOn = (file: string): boolean =>
    statementsOf(file).every((statement) => ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined);
  const defines = (statement: ts.Statement, name: string): boolean => {
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)) return false;
    if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(({ name: own }) => ts.isIdentifier(own) && own.text === name);
    return "name" in statement && (statement.name as ts.Identifier | undefined)?.text === name;
  };
  /** The file that defines an exported name, and what it is called there. Null: leave the import as it is. */
  const homeOf = (file: string, name: string, seen = new Set<string>()): { file: string; name: string } | null => {
    if (seen.has(file)) return null;
    seen.add(file);
    if (!onlyHandsOn(file)) {
      const isHere = statementsOf(file).some((statement) => defines(statement, name) ||
        (ts.isExportDeclaration(statement) && statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.some((element) => element.name.text === name)));
      if (isHere) return { file, name };
    }
    for (const statement of statementsOf(file)) {
      if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined) continue;
      const next = find(file, (statement.moduleSpecifier as ts.StringLiteral).text);
      if (next === null) continue;
      if (statement.exportClause === undefined) {
        const home = homeOf(next, name, seen);
        if (home !== null) return home;
      } else if (ts.isNamedExports(statement.exportClause)) {
        const element = statement.exportClause.elements.find(({ name: own }) => own.text === name);
        if (element !== undefined) return homeOf(next, (element.propertyName ?? element.name).text, seen);
      }
    }
    return null;
  };

  return {
    name: "graph-orchestrator:direct-imports",
    enforce: "pre",
    transform(code, id) {
      const file = path.normalize(id);
      if (!file.startsWith(root + path.sep) || file.includes("node_modules") || !SOURCE.test(file)) return null;
      parsed.delete(file);
      const source = parse(file, code);
      let result = code;
      for (const statement of [...source.statements].reverse()) {
        if (!ts.isImportDeclaration(statement)) continue;
        const clause = statement.importClause;
        if (clause === undefined || clause.isTypeOnly || clause.name !== undefined || clause.namedBindings === undefined || !ts.isNamedImports(clause.namedBindings)) continue;
        const target = find(file, (statement.moduleSpecifier as ts.StringLiteral).text);
        if (target === null || !onlyHandsOn(target)) continue;
        const start = statement.getStart(source);
        const direct = clause.namedBindings.elements.filter(({ isTypeOnly }) => !isTypeOnly).map((element) => {
          const asked = (element.propertyName ?? element.name).text;
          const home = homeOf(target, asked) ?? { file: target, name: asked };
          return "import { " + home.name + " as " + element.name.text + " } from " + JSON.stringify(home.file.split(path.sep).join("/")) + ";";
        });
        // The lines keep their numbers, so an error still names the right one.
        const lineBreaks = "\n".repeat(code.slice(start, statement.end).split("\n").length - 1);
        result = result.slice(0, start) + direct.join(" ") + lineBreaks + result.slice(statement.end);
      }
      return result === code ? null : { code: result, map: null };
    },
  };
}
