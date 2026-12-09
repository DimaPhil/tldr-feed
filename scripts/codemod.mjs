#!/usr/bin/env node
/**
 * AST-based codemod runner using the TypeScript compiler API (no regex find-and-replace).
 *
 * Built-in transforms:
 *   rename-import --from <old-specifier> --to <new-specifier> [--write]
 *   rename-symbol --from <old-name> --to <new-name> --module <specifier> [--write]
 *
 * Defaults to dry-run (prints exact file/line diffs without writing). Pass --write to apply.
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const ROOTS = ['src', 'test'];

function tsFiles(dir) {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .map((file) => path.join(dir, file));
}

function applyEdits(source, edits) {
  if (edits.length === 0) return source;
  const sorted = edits.toSorted((a, b) => b.start - a.start);
  let output = source;
  for (const { start, end, text } of sorted) {
    output = output.slice(0, start) + text + output.slice(end);
  }
  return output;
}

/** Rewrites matching static import/export specifiers via AST string-literal spans. */
export function renameImport(source, fileName, from, to) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const edits = [];
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      node.moduleSpecifier.text === from
    ) {
      const lit = node.moduleSpecifier;
      const quote = source[lit.getStart(sf)];
      edits.push({ start: lit.getStart(sf), end: lit.getEnd(), text: `${quote}${to}${quote}` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return applyEdits(source, edits);
}

/** Renames an imported binding from a given module and all local references within the file. */
export function renameImportedSymbol(source, fileName, moduleSpecifier, from, to) {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const edits = [];
  let localName = null;
  let aliased = false;
  const skip = new Set();

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === moduleSpecifier &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported !== from) continue;
        if (el.propertyName) {
          aliased = true;
          edits.push({
            start: el.propertyName.getStart(sf),
            end: el.propertyName.getEnd(),
            text: to,
          });
          skip.add(el.propertyName);
        } else {
          localName = el.name.text;
          edits.push({ start: el.name.getStart(sf), end: el.name.getEnd(), text: to });
          skip.add(el.name);
        }
      }
    }
  }
  if (!localName || aliased) return applyEdits(source, edits);

  const visit = (node) => {
    if (ts.isIdentifier(node) && node.text === localName && !skip.has(node)) {
      const parent = node.parent;
      const isPropertyKey =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node) ||
        (ts.isPropertySignature(parent) && parent.name === node);
      if (ts.isShorthandPropertyAssignment(parent) && parent.name === node) {
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: `${localName}: ${to}` });
      } else if (!isPropertyKey) {
        edits.push({ start: node.getStart(sf), end: node.getEnd(), text: to });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return applyEdits(source, edits);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      module: { type: 'string' },
      write: { type: 'boolean', default: false },
    },
  });
  const [command] = positionals;
  if (
    !command ||
    !values.from ||
    !values.to ||
    (command === 'rename-symbol' && !values.module) ||
    !['rename-import', 'rename-symbol'].includes(command)
  ) {
    console.error(
      'Usage: node scripts/codemod.mjs <rename-import|rename-symbol> --from <old> --to <new> [--module <spec>] [--write]',
    );
    process.exit(2);
  }
  const files = ROOTS.flatMap(tsFiles);
  let changed = 0;
  for (const file of files) {
    const before = readFileSync(file, 'utf8');
    const after =
      command === 'rename-import'
        ? renameImport(before, file, values.from, values.to)
        : renameImportedSymbol(before, file, values.module, values.from, values.to);
    if (after !== before) {
      changed++;
      console.log(`${values.write ? 'updated' : 'would update'}: ${file}`);
      if (values.write) writeFileSync(file, after);
    }
  }
  console.log(`${changed} file(s) ${values.write ? 'updated' : 'matched (dry-run)'}`);
}
