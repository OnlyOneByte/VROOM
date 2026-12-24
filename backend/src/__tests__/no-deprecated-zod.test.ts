import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  CallExpression,
  Expression,
  ImportDeclaration,
  MemberName,
  ModuleExportName,
  Node,
  SourceFile,
} from 'typescript/unstable/ast';
import {
  isCallExpression,
  isElementAccessExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isNamespaceImport,
  isNonNullExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isStringLiteral,
} from 'typescript/unstable/ast/is';
import { API } from 'typescript/unstable/async';
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { ratchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');
const VIRTUAL_ROOT = '/no-deprecated-zod';

const CHAINED_FORMATS = new Set(['email', 'uuid', 'datetime']);
const STRING_NAMESPACES = new Set(['coerce']);

interface ZodFile {
  file: string;
  source: SourceFile;
  zod: Set<string>;
}

function isZodModule(declaration: ImportDeclaration): boolean {
  const specifier = declaration.moduleSpecifier;
  return isStringLiteral(specifier) && /^zod(\/|$)/.test(specifier.text);
}

function zodBindings(declaration: ImportDeclaration): string[] {
  const clause = declaration.importClause;
  const bindings = clause?.namedBindings;
  const names = clause?.name ? [clause.name.text] : [];
  if (bindings && isNamespaceImport(bindings)) names.push(bindings.name.text);
  if (bindings && isNamedImports(bindings)) {
    for (const element of bindings.elements) {
      if ((element.propertyName ?? element.name).text === 'z') names.push(element.name.text);
    }
  }
  return names;
}

function zodNamespaces(source: SourceFile): Set<string> {
  return new Set(
    source.statements
      .filter(isImportDeclaration)
      .filter(isZodModule)
      .flatMap((declaration) => zodBindings(declaration))
  );
}

function unwrap(expression: Expression): Expression {
  let current = expression;
  while (isNonNullExpression(current) || isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

function isZodIdentifier(expression: Expression, zod: Set<string>): boolean {
  const target = unwrap(expression);
  return isIdentifier(target) && zod.has(target.text);
}

function isStringNamespacePath(expression: Expression, zod: Set<string>): boolean {
  const target = unwrap(expression);
  if (isZodIdentifier(target, zod)) return true;
  return (
    isPropertyAccessExpression(target) &&
    STRING_NAMESPACES.has(target.name.text) &&
    isZodIdentifier(target.expression, zod)
  );
}

function chainCalls(expression: Expression, zod: Set<string>): CallExpression[] | undefined {
  const calls: CallExpression[] = [];
  let current = unwrap(expression);
  while (isCallExpression(current) || isPropertyAccessExpression(current)) {
    if (isCallExpression(current)) calls.push(current);
    current = unwrap(current.expression);
  }
  return isZodIdentifier(current, zod) && calls.length > 0 ? calls : undefined;
}

function isStringFactory(call: CallExpression, zod: Set<string>): boolean {
  const callee = unwrap(call.expression);
  return (
    isPropertyAccessExpression(callee) &&
    callee.name.text === 'string' &&
    isStringNamespacePath(callee.expression, zod)
  );
}

function chainedFormat(call: CallExpression, zod: Set<string>): MemberName | undefined {
  const callee = unwrap(call.expression);
  if (!isPropertyAccessExpression(callee) || !CHAINED_FORMATS.has(callee.name.text)) {
    return undefined;
  }
  const calls = chainCalls(callee.expression, zod);
  return calls?.some((c) => isStringFactory(c, zod)) ? callee.name : undefined;
}

const ISSUE_CODE = 'ZodIssueCode';

function issueCodeImports(source: SourceFile): ModuleExportName[] {
  return source.statements
    .filter(isImportDeclaration)
    .filter(isZodModule)
    .flatMap((declaration) => {
      const bindings = declaration.importClause?.namedBindings;
      if (!bindings || !isNamedImports(bindings)) return [];
      return bindings.elements
        .map((element) => element.propertyName ?? element.name)
        .filter((name) => name.text === ISSUE_CODE);
    });
}

function zodIssueCodeMember(node: Node, zod: Set<string>): Node | undefined {
  if (isPropertyAccessExpression(node)) {
    return node.name.text === ISSUE_CODE && isZodIdentifier(node.expression, zod)
      ? node.name
      : undefined;
  }
  if (!isElementAccessExpression(node)) return undefined;
  const key = node.argumentExpression;
  return isStringLiteral(key) && key.text === ISSUE_CODE && isZodIdentifier(node.expression, zod)
    ? key
    : undefined;
}

function sitesIn({ file, source, zod }: ZodFile): string[] {
  const sites: string[] = [];
  const at = (node: Node, what: string) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    sites.push(`${file}:${line} · ${what}`);
  };
  for (const name of issueCodeImports(source)) at(name, ISSUE_CODE);
  const visit = (node: Node): void => {
    const issueCode = zodIssueCodeMember(node, zod);
    if (issueCode) at(issueCode, ISSUE_CODE);
    if (isCallExpression(node)) {
      const format = chainedFormat(node, zod);
      if (format) at(format, `chained .${format.text}()`);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return sites;
}

async function deprecatedZodSites(files: Record<string, string>): Promise<Map<string, string[]>> {
  const virtual = Object.fromEntries(
    Object.entries(files).map(([name, text]) => [`${VIRTUAL_ROOT}/${name}`, text])
  );
  const config = `${VIRTUAL_ROOT}/tsconfig.json`;
  virtual[config] = JSON.stringify({
    compilerOptions: { noLib: true, noResolve: true, types: [] },
    files: Object.keys(files),
  });
  const api = new API({ cwd: VIRTUAL_ROOT, fs: createVirtualFileSystem(virtual) });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: [config] });
    const program = snapshot.getProject(config)?.program;
    const result = new Map<string, string[]>();
    for (const file of Object.keys(files)) {
      const source = await program?.getSourceFile(`${VIRTUAL_ROOT}/${file}`);
      if (!source) throw new Error(`TypeScript did not parse ${file}`);
      result.set(file, sitesIn({ file, source, zod: zodNamespaces(source) }));
    }
    return result;
  } finally {
    await api.close();
  }
}

function backendSources(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'node_modules') out.push(...backendSources(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

const ZOD = "import { z } from 'zod'; ";

const POSITIVE: Record<string, string[]> = {
  [`${ZOD}const a = z.string().email();`]: ['chained .email()'],
  [`${ZOD}const a = z.string()\n  .trim()\n  .datetime({ offset: true });`]: [
    '3 · chained .datetime()',
  ],
  [`${ZOD}const a = z.coerce.string().uuid();`]: ['chained .uuid()'],
  [`${ZOD}const a = z.string().min(1).optional().unwrap().email('m');`]: ['chained .email()'],
  [`${ZOD}const a = (z.string()!).uuid();`]: ['chained .uuid()'],
  [`${ZOD}ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'm' });`]: ['ZodIssueCode'],
  [`${ZOD}ctx.addIssue({ code: z['ZodIssueCode'].custom, message: 'm' });`]: ['ZodIssueCode'],
  [`import { ZodIssueCode } from 'zod';`]: ['ZodIssueCode'],
  [`import { ZodIssueCode as Codes } from 'zod/v4';`]: ['ZodIssueCode'],
  ["import * as v from 'zod'; const c = v.ZodIssueCode.custom;"]: ['ZodIssueCode'],
  ["import { z as zod } from 'zod'; const a = zod.string().datetime();"]: ['chained .datetime()'],
  ["import * as v from 'zod/v4'; const a = v.string().email();"]: ['chained .email()'],
};

const NEGATIVE = [
  `${ZOD}ctx.addIssue({ code: 'custom', message: 'm', path: ['a'] });`,
  `${ZOD}const a = z.email().check(z.email('m'));`,
  `${ZOD}const a = z.string().check(z.email('m'));`,
  `${ZOD}const b = z.iso.datetime({ offset: true, error: 'm' });`,
  `${ZOD}const d = z.uuid();`,
  `${ZOD}const e = z.number().int().email;`,
  `${ZOD}const f = schema.email();`,
  `${ZOD}const g = z.object({ email: z.email() }).shape.email;`,
  `${ZOD}const h = z.catch(z.object({ message: z.string() }), { message: 'fallback' });`,
  `${ZOD}const i = z.string().check(z.meta({ message: 'display label' }));`,
  `${ZOD}const codes = { ZodIssueCodeLike: 'custom' }['ZodIssueCodeLike'];`,
  "const labels = { 'ZodIssueCode': 'Issue code' }; export const label = labels['ZodIssueCode'];",
  "const metricLabels: Record<string, string> = {}; export const label = metricLabels['ZodIssueCode'];",
  `${ZOD}const labels = { ZodIssueCode: 'Issue code' }; const l = labels['ZodIssueCode'];`,
  `${ZOD}const l = labels.ZodIssueCode;`,
  `${ZOD}const ZodIssueCode = 'local'; const l = ZodIssueCode;`,
  "import { ZodIssueCode } from './issue-codes';",
  `${ZOD}const text = "z.string().email() z.ZodIssueCode";`,
  `${ZOD}// z.string().email() and z.ZodIssueCode`,
  'const z = other; const a = z.string().email();',
  `${ZOD}const a = fc.string().email();`,
];

const live = Object.fromEntries(
  backendSources()
    .map((file) => [relative(SRC_ROOT, file), readFileSync(file, 'utf8')] as const)
    .filter(([, text]) => /\bzod\b/.test(text))
);
const probes = Object.fromEntries(
  [...Object.keys(POSITIVE), ...NEGATIVE].map((text, i) => [`probe-${i}.ts`, text])
);
const scanned = await deprecatedZodSites({ ...live, ...probes });

function probeSites(text: string): string[] {
  const file = Object.keys(probes).find((name) => probes[name] === text) ?? '';
  return (scanned.get(file) ?? []).map((site) => site.slice(file.length + 1));
}

function expected(sites: string[]): string[] {
  return sites.map((site) => (/^\d+ · /.test(site) ? site : `1 · ${site}`));
}

ratchet({
  name: 'no deprecated zod 4 API (string formats chained on z.string(), ZodIssueCode)',
  scan: () => Object.keys(live).flatMap((file) => scanned.get(file) ?? []),
  tolerated: [],
  guidance:
    'Use the zod 4 forms instead: z.email()/z.uuid()/z.iso.datetime() (or .check(z.email(msg)) to keep a ' +
    "custom message off the type error) and the 'custom' code literal.",
  probe: () => {
    for (const [text, sites] of Object.entries(POSITIVE)) {
      expect({ text, sites: probeSites(text) }).toEqual({ text, sites: expected(sites) });
    }
    for (const text of NEGATIVE) {
      expect({ text, sites: probeSites(text) }).toEqual({ text, sites: [] });
    }
  },
});
