// Fails when `src/` has unused value exports, unreachable source files, or unused `dependencies`.
// Uses the TypeScript compiler API so type-only exports used in signatures are distinguished cleanly.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = process.cwd();
const configPath = path.join(root, 'tsconfig.json');
const config = ts.readConfigFile(configPath, ts.sys.readFile).config;
const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
const program = ts.createProgram(parsed.fileNames, parsed.options);
const checker = program.getTypeChecker();

const rel = (file) => path.relative(root, file).replaceAll(path.sep, '/');
const srcRoot = path.join(root, 'src') + path.sep;

// 1. Collect all imported bindings across src/ and test/, plus runtime graph edges from src/.
const importedSymbols = new Set();
const importedPackages = new Set();
const graph = new Map();

for (const sf of program.getSourceFiles()) {
  if (sf.isDeclarationFile) continue;
  const from = sf.fileName;
  const fromSrc = from.startsWith(srcRoot);
  if (fromSrc && !graph.has(from)) graph.set(from, new Set());

  const visit = (node) => {
    // Handle static imports/exports and createRequire().resolve(...)
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (fromSrc && !spec.startsWith('.') && !spec.startsWith('node:')) {
        const pkg = spec.startsWith('@')
          ? spec.split('/').slice(0, 2).join('/')
          : spec.split('/')[0];
        importedPackages.add(pkg);
      }
      const sym = checker.getSymbolAtLocation(node.moduleSpecifier);
      const target =
        sym?.valueDeclaration && ts.isSourceFile(sym.valueDeclaration)
          ? sym.valueDeclaration.fileName
          : null;
      if (target) {
        if (fromSrc && target.startsWith(srcRoot)) graph.get(from).add(target);
        if (
          ts.isImportDeclaration(node) &&
          node.importClause?.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings)
        ) {
          for (const el of node.importClause.namedBindings.elements) {
            importedSymbols.add(`${target}::${(el.propertyName ?? el.name).text}`);
          }
        } else {
          importedSymbols.add(`${target}::*`);
        }
      }
    }
    if (
      fromSrc &&
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'resolve' &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const spec = node.arguments[0].text;
      const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      importedPackages.add(pkg);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

const errors = [];

// 2. Every exported runtime value in src/ (except src/main.ts) must be imported somewhere.
for (const sf of program.getSourceFiles()) {
  if (
    sf.isDeclarationFile ||
    !sf.fileName.startsWith(srcRoot) ||
    rel(sf.fileName) === 'src/main.ts'
  )
    continue;
  const modSym = checker.getSymbolAtLocation(sf);
  if (!modSym) continue;
  for (const exp of checker.getExportsOfModule(modSym)) {
    const resolved = exp.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exp) : exp;
    const isValue = Boolean(resolved.flags & ts.SymbolFlags.Value);
    if (!isValue) continue;
    if (
      !importedSymbols.has(`${sf.fileName}::${exp.name}`) &&
      !importedSymbols.has(`${sf.fileName}::*`)
    ) {
      errors.push(`unused export: ${rel(sf.fileName)} → ${exp.name}`);
    }
  }
}

// 3. Every .ts/.tsx file in src/ must be reachable from src/main.ts.
const reachable = new Set();
const stack = [path.join(root, 'src', 'main.ts')];
while (stack.length > 0) {
  const current = stack.pop();
  if (reachable.has(current)) continue;
  reachable.add(current);
  for (const next of graph.get(current) ?? []) stack.push(next);
}
const allSrcFiles = readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((name) => /\.tsx?$/.test(name))
  .map((name) => path.join(root, 'src', name));
for (const file of allSrcFiles) {
  if (!reachable.has(file)) errors.push(`unreachable source file: ${rel(file)}`);
}

// 4. Every runtime dependency in package.json must be imported in src/.
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
for (const dep of Object.keys(manifest.dependencies ?? {})) {
  if (!importedPackages.has(dep)) errors.push(`unused runtime dependency: ${dep}`);
}

if (errors.length > 0) {
  console.error(`dead-code check failed (${errors.length}):\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
