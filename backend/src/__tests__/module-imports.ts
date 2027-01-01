import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { type Node, SyntaxKind } from 'typescript/ast';
import {
  isAsExpression,
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isImportDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isMetaProperty,
  isModuleDeclaration,
  isNonNullExpression,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isTypeAssertion,
} from 'typescript/ast/is';
import { API } from 'typescript/async';
import { createFileSystem } from 'typescript/fs';

export const SRC_ROOT = join(import.meta.dir, '..');
export const BACKEND_ROOT = join(SRC_ROOT, '..');

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'coverage']);

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const PARSE_ROOT = '/import-guard/';
const PARSE_CONFIG = JSON.stringify({
  compilerOptions: { allowJs: true, noLib: true, noResolve: true, types: [], jsx: 'preserve' },
  include: ['**/*'],
});

function withoutWrappers(node: Node | undefined): Node | undefined {
  let inner = node;
  while (
    inner &&
    (isParenthesizedExpression(inner) ||
      isAsExpression(inner) ||
      isSatisfiesExpression(inner) ||
      isTypeAssertion(inner) ||
      isNonNullExpression(inner))
  ) {
    inner = inner.expression;
  }
  return inner;
}

function stringValue(wrapped: Node | undefined): string | undefined {
  const node = withoutWrappers(wrapped);
  if (node && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))) return node.text;
  return undefined;
}

function isRequireMethod(node: Node): boolean {
  if (!isPropertyAccessExpression(node) || node.name.text !== 'require') return false;
  const owner = node.expression;
  return (
    (isIdentifier(owner) && owner.text === 'module') ||
    (isMetaProperty(owner) && owner.keywordToken === SyntaxKind.ImportKeyword)
  );
}

function loadsModule(wrappedCallee: Node): boolean {
  const callee = withoutWrappers(wrappedCallee);
  if (!callee) return false;
  return (
    callee.kind === SyntaxKind.ImportKeyword ||
    (isIdentifier(callee) && callee.text === 'require') ||
    isRequireMethod(callee)
  );
}

function moduleSpecifierOf(node: Node): Node | undefined {
  if (isImportDeclaration(node) || isExportDeclaration(node)) return node.moduleSpecifier;
  if (isExternalModuleReference(node)) return node.expression;
  if (isModuleDeclaration(node)) return node.name;
  if (isImportTypeNode(node) && isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (isCallExpression(node) && loadsModule(node.expression)) return node.arguments[0];
  return undefined;
}

function moduleSpecifiers(root: Node): string[] {
  const found: string[] = [];
  const visit = (node: Node): undefined => {
    const specifier = stringValue(moduleSpecifierOf(node));
    if (specifier !== undefined) found.push(specifier);
    node.forEachChild(visit);
  };
  visit(root);
  return found;
}

export async function filesImporting(
  sources: Record<string, string>,
  forbidden: RegExp
): Promise<string[]> {
  const files: [string, string][] = [[`${PARSE_ROOT}tsconfig.json`, PARSE_CONFIG]];
  for (const [name, text] of Object.entries(sources)) files.push([PARSE_ROOT + name, text]);
  const api = new API({ cwd: PARSE_ROOT });
  try {
    const snapshot = await api.createSnapshot({
      openProjects: [`${PARSE_ROOT}tsconfig.json`],
      fileSystem: createFileSystem(files),
    });
    const [project] = snapshot.getProjects();
    if (!project) throw new Error('TypeScript opened no project for the import guard');
    const importers: string[] = [];
    for (const name of Object.keys(sources)) {
      const sourceFile = await project.program.getSourceFile(PARSE_ROOT + name);
      if (!sourceFile) throw new Error(`TypeScript did not parse ${name}`);
      if (moduleSpecifiers(sourceFile).some((specifier) => forbidden.test(specifier))) {
        importers.push(name);
      }
    }
    return importers;
  } finally {
    await api.close();
  }
}

function everySource(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!SKIPPED_DIRS.has(entry)) out.push(...everySource(full));
    } else if (SOURCE_FILE.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

export function liveSourceTexts(root: string = SRC_ROOT): Record<string, string> {
  return Object.fromEntries(
    everySource(root).map((file) => [relative(root, file), readFileSync(file, 'utf-8')])
  );
}
