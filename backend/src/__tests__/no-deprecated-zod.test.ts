import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { scriptCode } from '../test-helpers/code-comments';
import { ratchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');

const STRING_FORMATS = [
  'email',
  'url',
  'jwt',
  'emoji',
  'guid',
  'uuid',
  'uuidv4',
  'uuidv6',
  'uuidv7',
  'nanoid',
  'cuid',
  'cuid2',
  'ulid',
  'base64',
  'base64url',
  'xid',
  'ksuid',
  'ipv4',
  'ipv6',
  'cidrv4',
  'cidrv6',
  'e164',
  'datetime',
  'date',
  'time',
  'duration',
];
const FORMAT_CALL = new RegExp(String.raw`\.\s*(${STRING_FORMATS.join('|')})\s*\(`, 'g');
const FORMAT_FACTORY_RECEIVERS = new Set(['z', 'iso', 'coerce', 'fc']);
const ISSUE_CODE_ENUM = /\bZodIssueCode\b/g;
const DATA_ARGUMENT_CALLEES = new Set([
  'apply',
  'catch',
  'constructor',
  'decode',
  'decodeAsync',
  'default',
  'describe',
  'encode',
  'encodeAsync',
  'fromJSONSchema',
  'includes',
  'json',
  'map',
  'meta',
  'parse',
  'parseAsync',
  'prefault',
  'register',
  'safeDecode',
  'safeDecodeAsync',
  'safeEncode',
  'safeEncodeAsync',
  'safeParse',
  'safeParseAsync',
  'set',
  'spa',
  'toJSONSchema',
  'validate',
  'validateAsync',
]);
const SHAPE_FIRST_CALLEES = new Set([
  'enum',
  'extend',
  'interface',
  'literal',
  'looseObject',
  'merge',
  'nativeEnum',
  'object',
  'omit',
  'partial',
  'pick',
  'required',
  'safeExtend',
  'strictObject',
]);
const BINDING = /\b(?:const|let|var)\s+([\w$]+)\s*(?::[^=;]+)?=\s*$/;

function zodCallees(): Set<string> {
  const names = new Set(Object.keys(z).filter((k) => typeof z[k as keyof typeof z] === 'function'));
  const samples: object[] = [
    z.string(),
    z.number(),
    z.boolean(),
    z.date(),
    z.object({}),
    z.array(z.string()),
    z.enum(['a']),
    z.union([z.string(), z.number()]),
    z.email(),
  ];
  for (const sample of samples) {
    for (let proto = sample; proto && proto !== Object.prototype; ) {
      for (const key of Object.getOwnPropertyNames(proto)) names.add(key);
      proto = Object.getPrototypeOf(proto);
    }
    for (const key of Object.keys(sample)) names.add(key);
  }
  return names;
}

const ZOD_CALLEES = zodCallees();

interface Call {
  callee: string;
  arg: number;
}

interface Frame {
  open: string;
  at: number;
  call?: Call;
  arg: number;
  callee: string;
  binding?: string;
  keys: string[];
  spreads: string[];
}

interface ObjectLiteral {
  keys: string[];
  spreads: string[];
}

interface Scan {
  arguments: (ObjectLiteral & { line: number })[];
  bindings: Map<string, ObjectLiteral>;
  passed: { name: string; line: number }[];
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split('\n').length;
}

function previousSignificant(code: string, index: number): number {
  let i = index - 1;
  while (i >= 0 && /\s/.test(code[i] ?? '')) i--;
  return i;
}

function nextSignificant(code: string, index: number): string {
  let i = index;
  while (i < code.length && /\s/.test(code[i] ?? '')) i++;
  return code.slice(i, i + 2);
}

function isParamPosition(call: Call | undefined): call is Call {
  if (!call || !ZOD_CALLEES.has(call.callee) || DATA_ARGUMENT_CALLEES.has(call.callee)) {
    return false;
  }
  return !SHAPE_FIRST_CALLEES.has(call.callee) || call.arg > 0;
}

function argumentSlot(code: string, at: number, top: Frame | undefined): Call | undefined {
  const prev = code[previousSignificant(code, at)];
  if (top?.open !== '(' || (prev !== '(' && prev !== ',' && prev !== '.')) return undefined;
  return { callee: top.callee, arg: top.arg };
}

function openFrame(code: string, i: number, top: Frame | undefined): Frame {
  const open = code[i] ?? '';
  const frame: Frame = { open, at: i, arg: 0, callee: '', keys: [], spreads: [] };
  if (open === '(') {
    frame.callee = /([\w$]+)\s*$/.exec(code.slice(Math.max(0, i - 80), i))?.[1] ?? '';
  } else if (open === '{') {
    frame.call = argumentSlot(code, i, top);
    frame.binding = BINDING.exec(code.slice(Math.max(0, i - 200), i))?.[1];
  }
  return frame;
}

function closeObject(code: string, frame: Frame, scan: Scan): void {
  const literal = { keys: frame.keys, spreads: frame.spreads };
  if (isParamPosition(frame.call))
    scan.arguments.push({ ...literal, line: lineOf(code, frame.at) });
  if (frame.binding) scan.bindings.set(frame.binding, literal);
}

function isSpread(code: string, index: number): boolean {
  const prev = previousSignificant(code, index);
  return code.slice(prev - 2, prev + 1) === '...';
}

function recordName(code: string, index: number, name: string, stack: Frame[], scan: Scan): void {
  const top = stack.at(-1);
  const prev = code[previousSignificant(code, index)];
  const next = nextSignificant(code, index + name.length);
  if (top?.open === '{') {
    if (isSpread(code, index)) top.spreads.push(name);
    else if ((prev === '{' || prev === ',') && (/^:(?!:)/.test(next) || /^[,}]/.test(next))) {
      top.keys.push(name);
    }
  } else if (top?.open === '(' && /^[,)]/.test(next)) {
    const call = argumentSlot(code, index, top);
    if (isParamPosition(call) && (prev !== '.' || isSpread(code, index))) {
      scan.passed.push({ name, line: lineOf(code, index) });
    }
  }
}

function recordQuotedKey(source: string, code: string, i: number, stack: Frame[]): number {
  const close = code.indexOf(code[i] ?? '', i + 1);
  const top = stack.at(-1);
  const prev = code[previousSignificant(code, i)];
  if (
    top?.open === '{' &&
    (prev === '{' || prev === ',') &&
    /^:(?!:)/.test(nextSignificant(code, close + 1))
  ) {
    top.keys.push(source.slice(i + 1, close));
  }
  return close + 1;
}

interface Walker {
  source: string;
  code: string;
  stack: Frame[];
  scan: Scan;
}

function stepPunctuation(w: Walker, i: number, c: string): void {
  if ('([{'.includes(c)) {
    w.stack.push(openFrame(w.code, i, w.stack.at(-1)));
  } else if (')]}'.includes(c)) {
    const frame = w.stack.pop();
    if (frame?.open === '{') closeObject(w.code, frame, w.scan);
  } else if (c === ',') {
    const top = w.stack.at(-1);
    if (top?.open === '(') top.arg++;
  }
}

function stepName(w: Walker, i: number): number {
  const name = /^[\w$]+/.exec(w.code.slice(i, i + 80))?.[0] ?? '';
  if (w.code[previousSignificant(w.code, i)] !== '.' || isSpread(w.code, i)) {
    recordName(w.code, i, name, w.stack, w.scan);
  }
  return i + Math.max(name.length, 1);
}

function step(w: Walker, i: number): number {
  const c = w.code[i] ?? '';
  if (c === "'" || c === '"') return recordQuotedKey(w.source, w.code, i, w.stack);
  if (/[A-Za-z_$]/.test(c) && !/[\w$]/.test(w.code[i - 1] ?? '')) return stepName(w, i);
  stepPunctuation(w, i, c);
  return i + 1;
}

function walk(source: string, code: string): Scan {
  const w: Walker = {
    source,
    code,
    stack: [],
    scan: { arguments: [], bindings: new Map(), passed: [] },
  };
  for (let i = 0; i < code.length; ) i = step(w, i);
  return w.scan;
}

function carriesMessage(
  literal: ObjectLiteral,
  bindings: Map<string, ObjectLiteral>,
  seen = new Set<ObjectLiteral>()
): boolean {
  if (seen.has(literal)) return false;
  seen.add(literal);
  if (literal.keys.includes('message')) return true;
  return literal.spreads.some((name) => {
    const spread = bindings.get(name);
    return spread !== undefined && carriesMessage(spread, bindings, seen);
  });
}

function messageParamLines(source: string, code: string): number[] {
  const scan = walk(source, code);
  const inline = scan.arguments.filter((arg) => carriesMessage(arg, scan.bindings));
  const passed = scan.passed.filter(({ name }) => {
    const bound = scan.bindings.get(name);
    return bound !== undefined && carriesMessage(bound, scan.bindings);
  });
  return [...inline, ...passed].map(({ line }) => line).sort((a, b) => a - b);
}

function chainedFormatSites(code: string): { line: number; format: string }[] {
  const sites: { line: number; format: string }[] = [];
  for (const match of code.matchAll(FORMAT_CALL)) {
    const end = previousSignificant(code, match.index);
    const receiver = /([\w$]+)$/.exec(code.slice(Math.max(0, end - 80), end + 1))?.[1];
    const member = code[previousSignificant(code, end - (receiver?.length ?? 0) + 1)] === '.';
    if (receiver && FORMAT_FACTORY_RECEIVERS.has(receiver) && !(receiver === 'z' && member)) {
      continue;
    }
    sites.push({ line: lineOf(code, match.index), format: match[1] ?? '' });
  }
  return sites;
}

function deprecatedZodSites(file: string, source: string): string[] {
  const code = scriptCode(source);
  const sites: string[] = [];
  for (const { line, format } of chainedFormatSites(code)) {
    sites.push(`${file}:${line} · chained .${format}()`);
  }
  for (const match of code.matchAll(ISSUE_CODE_ENUM)) {
    sites.push(`${file}:${lineOf(code, match.index)} · ZodIssueCode`);
  }
  for (const line of messageParamLines(source, code)) sites.push(`${file}:${line} · message param`);
  return sites;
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

function scanSources(): string[] {
  return backendSources().flatMap((file) =>
    deprecatedZodSites(relative(SRC_ROOT, file), readFileSync(file, 'utf8'))
  );
}

const flagged = (source: string) => deprecatedZodSites('x.ts', source);
const lines = (...source: string[]) => flagged(source.join('\n'));

ratchet({
  name: 'no deprecated zod 4 API (chained string formats, ZodIssueCode, the message param)',
  scan: scanSources,
  tolerated: [],
  guidance:
    'Use the zod 4 forms instead: z.email()/z.uuid()/z.iso.datetime() (or .check(z.email(msg)) to keep a ' +
    "custom message off the type error), the 'custom' code literal, and `error:` instead of `message:` in " +
    'schema and refine params.',
  probe: () => {
    expect(flagged('const a = z.string().email();')).toEqual(['x.ts:1 · chained .email()']);
    expect(lines('const a = z.string()', '  .trim()', '  .datetime({ offset: true });')).toEqual([
      'x.ts:3 · chained .datetime()',
    ]);
    expect(lines('const s = z.string().trim();', 's.email();')).toEqual([
      'x.ts:2 · chained .email()',
    ]);
    expect(flagged('const a = schemas.id.uuid();')).toEqual(['x.ts:1 · chained .uuid()']);
    expect(flagged('ctx.addIssue({ code: z.ZodIssueCode.custom, message: "m" });')).toEqual([
      'x.ts:1 · ZodIssueCode',
    ]);
    expect(flagged('const a = z.string().refine((v) => !!v, { message: "m" });')).toEqual([
      'x.ts:1 · message param',
    ]);
    expect(lines('const a = z.string({', '  message: "m",', '});')).toEqual([
      'x.ts:1 · message param',
    ]);
    expect(flagged(['const a = z.enum(["a"], { message: `m $', '{x}` });'].join(''))).toEqual([
      'x.ts:1 · message param',
    ]);
    expect(lines('const message = "m";', 'const a = z.string({ message });')).toEqual([
      'x.ts:2 · message param',
    ]);
    expect(lines('const message = "m";', 'const a = z.email({ message });')).toEqual([
      'x.ts:2 · message param',
    ]);
    expect(flagged('const a = z.string().min(1, { "message": "m" });')).toEqual([
      'x.ts:1 · message param',
    ]);
    expect(flagged('const a = z.object({ x: z.string() }, { message: "bad shape" });')).toEqual([
      'x.ts:1 · message param',
    ]);
    expect(
      lines('const opts = { offset: true, message: "m" };', 'const a = z.iso.datetime(opts);')
    ).toEqual(['x.ts:2 · message param']);
    expect(
      lines(
        'const MSG = { message: "m", path: ["a"] };',
        'const a = z.object({ a: z.number() }).refine(check, MSG);',
        'const b = z.string().refine(check, { ...MSG, path: ["b"] });'
      )
    ).toEqual(['x.ts:2 · message param', 'x.ts:3 · message param']);
    expect(
      lines(
        'const a = z.email().check(z.email("m"));',
        'const b = z.iso.datetime({ offset: true, error: "m" });',
        'const c = z.coerce.date();',
        'const d = z.uuid();',
        'const e = fc.date({ min });',
        'ctx.addIssue({ code: "custom", message: "m", path: ["a"] });',
        'logger.warn("w", { message: err.message });',
        'return c.json({ success: true, message: "Saved" });',
        'const limits = { global: { windowMs: 1, limit: 1, message: "Too many" } };',
        'const issues = [{ path: issue.path, message: issue.message }];',
        'const body = z.object({ message: z.string().min(1, "m") });',
        'body.safeParse({ message: "Hello" });',
        'body.parse({ message });',
        'const more = body.extend({ message: z.string() });',
        'const picked = body.pick({ message: true });',
        'const kinds = z.enum({ message: "message" });',
        'const fallback = body.default({ message: "x" });',
        'const payload = { message: "Hello" };',
        'body.safeParse(payload);',
        'const text = "z.string().email() { message: x }";',
        'const ok = z.string().refine(({ message }) => !!message, { error: "m" });',
        'throw new HTTPException(400, { message: "Bad" });'
      )
    ).toEqual([]);
  },
});
