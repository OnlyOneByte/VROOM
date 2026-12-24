import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type {
  CallExpression,
  Expression,
  ImportDeclaration,
  MemberName,
  Node,
  ObjectLiteralElementLike,
  ObjectLiteralExpression,
  SourceFile,
} from 'typescript/unstable/ast';
import {
  isCallExpression,
  isIdentifier,
  isImportDeclaration,
  isNamedImports,
  isNamespaceImport,
  isNonNullExpression,
  isObjectLiteralExpression,
  isParenthesizedExpression,
  isPropertyAccessExpression,
  isPropertyAssignment,
  isShorthandPropertyAssignment,
  isStringLiteral,
} from 'typescript/unstable/ast/is';
import { API } from 'typescript/unstable/async';
import { createVirtualFileSystem } from 'typescript/unstable/fs';
import { ratchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');
const VIRTUAL_ROOT = '/no-deprecated-zod';

const CHAINED_FORMATS = new Set(['email', 'uuid', 'datetime']);
const FACTORY_NAMESPACES = new Set(['iso', 'coerce']);
const SHAPE_FIRST_FACTORIES = new Set([
  'enum',
  'interface',
  'literal',
  'looseObject',
  'nativeEnum',
  'object',
  'strictObject',
]);
const DATA_FACTORIES = new Set([
  'config',
  'decode',
  'decodeAsync',
  'encode',
  'encodeAsync',
  'flattenError',
  'formatError',
  'fromJSONSchema',
  'parse',
  'parseAsync',
  'prettifyError',
  'registry',
  'safeDecode',
  'safeDecodeAsync',
  'safeEncode',
  'safeEncodeAsync',
  'safeParse',
  'safeParseAsync',
  'toJSONSchema',
  'treeifyError',
]);
const PARAM_METHODS = new Set([
  ...CHAINED_FORMATS,
  'endsWith',
  'finite',
  'gt',
  'gte',
  'includes',
  'int',
  'length',
  'lowercase',
  'lt',
  'lte',
  'max',
  'min',
  'multipleOf',
  'negative',
  'nonempty',
  'nonnegative',
  'nonpositive',
  'positive',
  'refine',
  'regex',
  'safe',
  'size',
  'startsWith',
  'step',
  'superRefine',
  'uppercase',
]);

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

function isZodNamespacePath(expression: Expression, zod: Set<string>): boolean {
  const target = unwrap(expression);
  if (isZodIdentifier(target, zod)) return true;
  return (
    isPropertyAccessExpression(target) &&
    FACTORY_NAMESPACES.has(target.name.text) &&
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
    isZodNamespacePath(callee.expression, zod)
  );
}

function paramArguments(call: CallExpression, zod: Set<string>): ObjectLiteralExpression[] {
  const callee = unwrap(call.expression);
  if (!isPropertyAccessExpression(callee)) return [];
  const method = callee.name.text;
  const objects = call.arguments.filter(isObjectLiteralExpression);
  if (isZodNamespacePath(callee.expression, zod)) {
    if (DATA_FACTORIES.has(method)) return [];
    if (!SHAPE_FIRST_FACTORIES.has(method)) return objects;
    return objects.filter((arg) => arg !== call.arguments[0]);
  }
  return PARAM_METHODS.has(method) && chainCalls(callee.expression, zod) ? objects : [];
}

function keyText(name: Node): string | undefined {
  return isIdentifier(name) || isStringLiteral(name) ? name.text : undefined;
}

function isMessageKey(property: ObjectLiteralElementLike): boolean {
  const named = isShorthandPropertyAssignment(property) || isPropertyAssignment(property);
  return named && keyText(property.name) === 'message';
}

function chainedFormat(call: CallExpression, zod: Set<string>): MemberName | undefined {
  const callee = unwrap(call.expression);
  if (!isPropertyAccessExpression(callee) || !CHAINED_FORMATS.has(callee.name.text)) {
    return undefined;
  }
  const calls = chainCalls(callee.expression, zod);
  return calls?.some((c) => isStringFactory(c, zod)) ? callee.name : undefined;
}

function sitesIn({ file, source, zod }: ZodFile): string[] {
  const sites: string[] = [];
  const at = (node: Node, what: string) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    sites.push(`${file}:${line} · ${what}`);
  };
  const visit = (node: Node): void => {
    if (isIdentifier(node) && node.text === 'ZodIssueCode') at(node, 'ZodIssueCode');
    if (isCallExpression(node)) {
      const format = chainedFormat(node, zod);
      if (format) at(format, `chained .${format.text}()`);
      for (const arg of paramArguments(node, zod)) {
        for (const key of arg.properties.filter(isMessageKey)) at(key, 'message param');
      }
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
  [`${ZOD}ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'm' });`]: ['ZodIssueCode'],
  [`import { ZodIssueCode } from 'zod';`]: ['ZodIssueCode'],
  [`${ZOD}const a = z.string().min(1, { message: 'x' });`]: ['message param'],
  [`${ZOD}const message = 'm';\nconst a = z.string().refine((v) => !!v, { message });`]: [
    '2 · message param',
  ],
  [`${ZOD}const a = z.object({ a: z.number() }).superRefine(check, { message: 'm' });`]: [
    'message param',
  ],
  [`${ZOD}const a = z.string({\n  message: 'm',\n});`]: ['2 · message param'],
  [`${ZOD}const a = z.json({ message: 'bad JSON' });`]: ['message param'],
  [`${ZOD}const a = z.enum<typeof P>(P, { message: 'm' });`]: ['message param'],
  [`${ZOD}const a = z.custom<string>((v) => typeof v === 'string', { message: 'bad' });`]: [
    'message param',
  ],
  [`${ZOD}const a = z.object({ x: z.string() }, { message: 'bad shape' });`]: ['message param'],
  [`${ZOD}const a = z.iso.datetime({ offset: true, message: 'm' });`]: ['message param'],
  [`${ZOD}const a = z.email({ 'message': 'm' });`]: ['message param'],
  [`${ZOD}const a = z.object({ a: z.string().trim().max(3, { message: 'm' }) });`]: [
    'message param',
  ],
  [`${ZOD}const a = (z.array(z.string())!).nonempty({ message: 'm' });`]: ['message param'],
  ["import { z as zod } from 'zod'; const a = zod.string().min(1, { message: 'm' });"]: [
    'message param',
  ],
  ["import * as v from 'zod/v4'; const a = v.string().email();"]: ['chained .email()'],
};

const NEGATIVE = [
  `${ZOD}const eventArb = fc.record({ message: fc.string() });`,
  `${ZOD}const payload = { message: 'Hello' };`,
  `${ZOD}ctx.addIssue({ code: 'custom', message: 'm', path: ['a'] });`,
  `${ZOD}return c.json({ success: false, message: 'Bad' }, 400);`,
  `${ZOD}return c.json(createErrorResponse('ValidationError', message, { message }), 400);`,
  `${ZOD}throw new HTTPException(400, { message: 'Bad' });`,
  `${ZOD}logger.warn('w', { message: err.message });`,
  `${ZOD}const limits = { global: { windowMs: 1, limit: 1, message: 'Too many' } };`,
  `${ZOD}const body = z.object({ message: z.string().min(1, 'm') });`,
  `${ZOD}const kinds = z.enum({ message: 'message' });`,
  `${ZOD}z.object({ a: z.string() }).safeParse({ message: 'x' });`,
  `${ZOD}z.object({ a: z.string() }).extend({ message: z.string() }).pick({ message: true });`,
  `${ZOD}z.object({ message: z.string() }).default({ message: 'x' });`,
  `${ZOD}z.parse(schema, { message: 'x' });`,
  `${ZOD}body.min(1, { message: 'x' });`,
  `${ZOD}const ok = z.string().refine(({ message }) => !!message, { error: 'm' });`,
  `${ZOD}const a = z.email().check(z.email('m'));`,
  `${ZOD}const b = z.iso.datetime({ offset: true, error: 'm' });`,
  `${ZOD}const d = z.uuid();`,
  `${ZOD}const text = "z.string().email() z.ZodIssueCode { message: x }";`,
  `${ZOD}// z.string().min(1, { message: 'x' }) and z.ZodIssueCode`,
  "const z = other; const a = z.string().email().min(1, { message: 'x' });",
  `${ZOD}const a = fc.string().email();`,
];

const live = Object.fromEntries(
  backendSources()
    .map((file) => [relative(SRC_ROOT, file), readFileSync(file, 'utf8')] as const)
    .filter(([, text]) => /\bzod\b|ZodIssueCode/.test(text))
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
  name: 'no deprecated zod 4 API (string formats chained on z.string(), ZodIssueCode, the message param)',
  scan: () => Object.keys(live).flatMap((file) => scanned.get(file) ?? []),
  tolerated: [],
  guidance:
    'Use the zod 4 forms instead: z.email()/z.uuid()/z.iso.datetime() (or .check(z.email(msg)) to keep a ' +
    "custom message off the type error), the 'custom' code literal, and `error:` instead of `message:` in " +
    'schema and refine params.',
  probe: () => {
    for (const [text, sites] of Object.entries(POSITIVE)) {
      expect({ text, sites: probeSites(text) }).toEqual({ text, sites: expected(sites) });
    }
    for (const text of NEGATIVE) {
      expect({ text, sites: probeSites(text) }).toEqual({ text, sites: [] });
    }
  },
});
