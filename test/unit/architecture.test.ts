import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { renameImport, renameImportedSymbol } from '../../scripts/codemod.mjs';
import { loadConfig } from '../../src/config.js';
import { createContainer } from '../../src/container.js';
import type { Sql } from '../../src/db/client.js';
import type { SecretBox } from '../../src/settings/secret-box.js';

const root = new URL('../../', import.meta.url);
const rootPath = path.resolve(import.meta.dirname, '../..');

const tsFiles = (dir: string): string[] =>
  readdirSync(new URL(dir, root), { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => `${dir}/${name.replaceAll('\\', '/')}`);

const read = (file: string) => readFileSync(new URL(file, root), 'utf8');

function parse(file: string): ts.SourceFile {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, kind);
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

interface ImportEdge {
  specifier: string;
  resolved: string | null;
  typeOnly: boolean;
}

function importsOf(file: string): ImportEdge[] {
  const sf = parse(file);
  const edges: ImportEdge[] = [];
  walk(sf, (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      let typeOnly = false;
      if (ts.isImportDeclaration(node) && node.importClause) {
        if (node.importClause.isTypeOnly) {
          typeOnly = true;
        } else if (
          !node.importClause.name &&
          node.importClause.namedBindings &&
          ts.isNamedImports(node.importClause.namedBindings) &&
          node.importClause.namedBindings.elements.length > 0 &&
          node.importClause.namedBindings.elements.every((el) => el.isTypeOnly)
        ) {
          typeOnly = true;
        }
      } else if (ts.isExportDeclaration(node) && node.isTypeOnly) {
        typeOnly = true;
      }
      const resolved = specifier.startsWith('.')
        ? path.posix
            .normalize(path.posix.join(path.posix.dirname(file), specifier))
            .replace(/\.js$/, '')
        : null;
      edges.push({ specifier, resolved, typeOnly });
    }
  });
  return edges;
}

/** Allowed runtime (non-type) cross-layer dependencies in `src/`. */
const LAYER_DEPS: Record<string, readonly string[]> = {
  lib: [],
  domain: [],
  'media-ingest': ['lib'],
  llm: ['lib'],
  sources: ['domain', 'lib'],
  article: ['lib', 'sources'],
  db: ['article', 'domain', 'lib'],
  settings: ['db', 'lib', 'media-ingest'],
  channels: ['lib'],
  analysis: ['article', 'domain', 'lib', 'media-ingest', 'sources'],
  digest: ['article', 'domain', 'lib'],
  monitor: ['lib'],
  showcase: ['article', 'domain', 'lib'],
  web: ['article', 'channels', 'digest', 'domain', 'lib', 'media-ingest', 'settings', 'sources'],
};

const layerOf = (file: string): string => {
  const parts = file.replace(/^src\//, '').split('/');
  return parts.length === 1 ? '(root)' : parts[0]!;
};

const SQL_UNSAFE_ALLOWLIST = new Set(['src/db/migrate.ts']);

const isLoop = (node: ts.Node) =>
  ts.isForStatement(node) ||
  ts.isForOfStatement(node) ||
  ts.isForInStatement(node) ||
  ts.isWhileStatement(node) ||
  ts.isDoStatement(node);

const isSqlTag = (expr: ts.Expression): boolean => {
  if (ts.isIdentifier(expr)) return expr.text === 'sql' || expr.text === 'tx';
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === 'sql';
  return false;
};

describe('architecture (AST-enforced)', () => {
  it('only the composition root constructs services, repos and providers', () => {
    const pattern =
      /^\w+(?:Repo|Provider|Store|Client|Registry|Service|Queue|Monitor|Analyzer|Feed)$/;
    const offenders: string[] = [];
    for (const file of tsFiles('src')) {
      if (['src/container.ts', 'src/main.ts'].includes(file)) continue;
      walk(parse(file), (node) => {
        if (
          ts.isNewExpression(node) &&
          ts.isIdentifier(node.expression) &&
          pattern.test(node.expression.text)
        ) {
          offenders.push(`${file}: new ${node.expression.text}`);
        }
      });
    }
    expect(offenders, 'construct these in src/container.ts and pass them in').toEqual([]);
  });

  it('every source folder is registered and parses through a tested, I/O-free mapper', () => {
    const folders = readdirSync(new URL('src/sources', root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    const container = createContainer(
      {} as Sql,
      {} as SecretBox,
      loadConfig({ DATABASE_URL: 'postgres://unused' }),
    );
    expect(
      container.sources
        .list()
        .map((provider) => provider.id)
        .toSorted(),
    ).toEqual(folders.toSorted());

    const unitTestImports = new Set(
      tsFiles('test/unit').flatMap((file) => importsOf(file).map((edge) => edge.resolved)),
    );
    for (const folder of folders) {
      const mapper = `src/sources/${folder}/${folder}-mapper.ts`;
      const sf = parse(mapper);
      const forbiddenCalls: string[] = [];
      walk(sf, (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isIdentifier(node.expression) &&
          node.expression.text === 'fetch'
        ) {
          forbiddenCalls.push('fetch()');
        }
      });
      const forbiddenImports = importsOf(mapper)
        .filter((edge) => !edge.typeOnly)
        .map((edge) => edge.specifier)
        .filter((spec) =>
          /^(?:node:(?:fs|http|https|net)\b|\.\.\/\.\.\/(?:db|settings)\/|\.\.\/\.\.\/lib\/(?:http|sse)\.js$)/.test(
            spec,
          ),
        );
      expect(
        [...forbiddenCalls, ...forbiddenImports],
        `${mapper} must stay I/O-free: fetch in the provider`,
      ).toEqual([]);
      expect(
        unitTestImports.has(`src/sources/${folder}/${folder}-mapper`),
        `no unit test imports ${mapper}`,
      ).toBe(true);
    }
  });

  it('enforces the layered module dependency DAG and keeps views pure', () => {
    const violations: string[] = [];
    for (const file of tsFiles('src')) {
      const from = layerOf(file);
      const allowed = LAYER_DEPS[from];
      const isView = file.startsWith('src/web/views/');
      for (const edge of importsOf(file)) {
        if (edge.typeOnly) continue;
        // Only db/ may import postgres.
        if (edge.specifier === 'postgres' && from !== 'db') {
          violations.push(`${file} imports postgres (only src/db/ may touch the driver)`);
        }
        // Views stay pure JSX: no DB, settings, monitor, queue, HTTP, SSE or Node I/O.
        if (isView) {
          if (edge.specifier.startsWith('node:')) {
            violations.push(`${file} imports ${edge.specifier} (views must stay I/O-free)`);
          }
          if (
            edge.resolved &&
            /^src\/(?:db|settings|monitor|analysis|channels|llm|lib\/(?:http|sse))\b/.test(
              edge.resolved,
            )
          ) {
            violations.push(`${file} imports ${edge.resolved} (views must stay pure presentation)`);
          }
        }
        if (!allowed || !edge.resolved?.startsWith('src/')) continue;
        const to = layerOf(`${edge.resolved}.ts`);
        if (to !== from && !allowed.includes(to)) {
          violations.push(`${file} (${from}) must not runtime-import ${edge.resolved} (${to})`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('has no circular module dependencies in src/', () => {
    const files = tsFiles('src');
    const byStem = new Map(files.map((file) => [file.replace(/\.tsx?$/, ''), file]));
    const adj = new Map<string, string[]>();
    for (const file of files) {
      const deps = importsOf(file)
        .filter((edge) => !edge.typeOnly && edge.resolved)
        .map((edge) => byStem.get(edge.resolved!))
        .filter((target): target is string => Boolean(target));
      adj.set(file, deps);
    }
    const state = new Map<string, 'visiting' | 'done'>();
    const stack: string[] = [];
    const cycles: string[] = [];
    const dfs = (file: string) => {
      state.set(file, 'visiting');
      stack.push(file);
      for (const next of adj.get(file) ?? []) {
        if (state.get(next) === 'visiting') {
          const start = stack.indexOf(next);
          cycles.push([...stack.slice(start), next].join(' -> '));
        } else if (!state.has(next)) {
          dfs(next);
        }
      }
      stack.pop();
      state.set(file, 'done');
    };
    for (const file of files) if (!state.has(file)) dfs(file);
    expect(cycles).toEqual([]);
  });

  it('routes every post enqueue through AnalysisQueue so idle workers wake immediately', () => {
    const allowed = new Set(['src/analysis/analysis-queue.ts', 'src/db/posts-repo.ts']);
    const violations: string[] = [];
    for (const file of tsFiles('src')) {
      if (allowed.has(file)) continue;
      walk(parse(file), (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          (node.expression.name.text === 'enqueue' ||
            node.expression.name.text === 'queueFollowed') &&
          node.expression.expression.getText().endsWith('posts')
        ) {
          violations.push(`${file}: ${node.expression.getText()}(...)`);
        }
      });
    }
    expect(
      violations,
      'call queue.enqueue / queue.queueFollowed instead of posts.* so idle workers wake',
    ).toEqual([]);
  });

  it('restricts sql.unsafe to explicitly audited call sites and bans per-row SQL loops', () => {
    const unsafeViolations: string[] = [];
    const loopViolations: string[] = [];

    for (const file of tsFiles('src')) {
      const sf = parse(file);
      const visit = (node: ts.Node, inLoop: boolean) => {
        if (
          ts.isPropertyAccessExpression(node) &&
          node.name.text === 'unsafe' &&
          isSqlTag(node.expression) &&
          !SQL_UNSAFE_ALLOWLIST.has(file)
        ) {
          unsafeViolations.push(`${file}: ${node.getText(sf)}`);
        }
        if (
          inLoop &&
          file !== 'src/db/migrate.ts' &&
          ts.isAwaitExpression(node) &&
          ts.isTaggedTemplateExpression(node.expression) &&
          isSqlTag(node.expression.tag)
        ) {
          loopViolations.push(`${file}: await ${node.expression.tag.getText(sf)}\`...\``);
        }
        const nextInLoop = inLoop || isLoop(node);
        const enteringFn =
          ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node);
        ts.forEachChild(node, (child) => visit(child, enteringFn ? false : nextInLoop));
      };
      visit(sf, false);
    }
    expect(unsafeViolations, 'new sql.unsafe call sites require audit').toEqual([]);
    expect(loopViolations, 'batch SQL queries instead of per-row loops (Neon ~70 ms RTT)').toEqual(
      [],
    );
  });

  it('names the columns it reads: pooled prepared statements outlive a migration', () => {
    const offenders: string[] = [];
    for (const file of tsFiles('src')) {
      walk(parse(file), (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ['selectAll', 'returningAll'].includes(node.expression.name.text)
        )
          offenders.push(`${file}: ${node.expression.name.text}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('never reads .env files in source or scripts', () => {
    const offenders: string[] = [];
    const candidates = [
      ...tsFiles('src'),
      ...readdirSync(path.join(rootPath, 'scripts'))
        .filter((f) => /\.m?js$/.test(f))
        .map((f) => `scripts/${f}`),
    ];
    for (const file of candidates) {
      walk(parse(file), (node) => {
        if (ts.isStringLiteral(node) && /(?:^|\/)\.env(?:\.|$)/.test(node.text)) {
          offenders.push(`${file}: "${node.text}"`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  it('AST codemod rewrites imports and symbols without touching comments, strings or keys', () => {
    const sample = [
      "// keep './old.js' and oldFn in comments",
      "import { oldFn } from './old.js';",
      "const obj = { oldFn: 'oldFn', ref: oldFn, x: other.oldFn() };",
      'const y = { oldFn };',
    ].join('\n');
    const renamedImp = renameImport(sample, 'sample.ts', './old.js', './new.js');
    expect(renamedImp).toContain("// keep './old.js' and oldFn in comments");
    expect(renamedImp).toContain("import { oldFn } from './new.js';");

    const renamedSym = renameImportedSymbol(sample, 'sample.ts', './old.js', 'oldFn', 'newFn');
    expect(renamedSym).toContain("// keep './old.js' and oldFn in comments");
    expect(renamedSym).toContain("import { newFn } from './old.js';");
    expect(renamedSym).toContain("const obj = { oldFn: 'oldFn', ref: newFn, x: other.oldFn() };");
    expect(renamedSym).toContain('const y = { oldFn: newFn };');
  });
});
