import { expect } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { scriptCode } from '../test-helpers/code-comments';
import { ratchet } from '../test-helpers/debt-ratchet';

const SRC_ROOT = join(import.meta.dir, '..');
const IMPORTS_ZOD = /from\s+['"]zod['"]/;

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
const CHAINED_FORMAT = new RegExp(String.raw`\)\s*\.(${STRING_FORMATS.join('|')})\s*\(`, 'g');
const ISSUE_CODE_ENUM = /\bZodIssueCode\b/g;
const SHARED_PARAM_KEYS = new Set(['message', 'path']);
const NOT_PARAM_CALLEES = [
  'constructor',
  'json',
  'object',
  'strictObject',
  'looseObject',
  'interface',
  'extend',
  'safeExtend',
  'merge',
  'pick',
  'omit',
  'partial',
  'required',
];
const CONST_OBJECT = /\bconst\s+[\w$]+\s*(?::[^=]+)?=\s*$/;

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
  for (const name of NOT_PARAM_CALLEES) names.delete(name);
  return names;
}

const ZOD_CALLEES = zodCallees();

interface Frame {
  open: string;
  callee: string;
  role: 'argument' | 'const' | 'other';
  keys: string[];
  at: number;
}

function lineOf(code: string, index: number): number {
  return code.slice(0, index).split('\n').length;
}

function previousSignificant(code: string, index: number): number {
  let i = index - 1;
  while (i >= 0 && /\s/.test(code[i] ?? '')) i--;
  return i;
}

function calleeBefore(code: string, paren: number): string {
  const match = /([\w$]+)\s*$/.exec(code.slice(Math.max(0, paren - 80), paren));
  return match?.[1] ?? '';
}

function objectRole(code: string, brace: number, top: Frame | undefined): Frame['role'] {
  const prev = code[previousSignificant(code, brace)];
  if ((prev === '(' || prev === ',') && top?.open === '(') return 'argument';
  if (prev === '=' && CONST_OBJECT.test(code.slice(Math.max(0, brace - 200), brace))) {
    return 'const';
  }
  return 'other';
}

function isMessageParam(frame: Frame, stack: Frame[]): boolean {
  if (!frame.keys.includes('message')) return false;
  if (frame.role === 'const') return frame.keys.every((key) => SHARED_PARAM_KEYS.has(key));
  if (frame.role !== 'argument') return false;
  const call = stack.at(-1);
  return call !== undefined && ZOD_CALLEES.has(call.callee);
}

function recordKey(code: string, index: number, stack: Frame[]): number {
  const match = /^([\w$]+)\s*:(?!:)/.exec(code.slice(index, index + 80));
  const top = stack.at(-1);
  if (!match) return index + 1;
  const prev = code[previousSignificant(code, index)];
  if (top?.open === '{' && (prev === '{' || prev === ',')) top.keys.push(match[1] ?? '');
  return index + (match[1]?.length ?? 1);
}

function openFrame(code: string, i: number, stack: Frame[]): Frame {
  const open = code[i] ?? '';
  if (open === '{')
    return { open, callee: '', role: objectRole(code, i, stack.at(-1)), keys: [], at: i };
  return {
    open,
    callee: open === '(' ? calleeBefore(code, i) : '',
    role: 'other',
    keys: [],
    at: i,
  };
}

function startsIdentifier(code: string, i: number): boolean {
  return /[A-Za-z_$]/.test(code[i] ?? '') && !/[\w$.]/.test(code[i - 1] ?? '');
}

function messageParamLines(code: string): number[] {
  const stack: Frame[] = [];
  const lines: number[] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i] ?? '';
    if ('([{'.includes(c)) {
      stack.push(openFrame(code, i, stack));
    } else if (')]}'.includes(c)) {
      const frame = stack.pop();
      if (frame?.open === '{' && isMessageParam(frame, stack)) lines.push(lineOf(code, frame.at));
    } else if (startsIdentifier(code, i)) {
      i = recordKey(code, i, stack);
      continue;
    }
    i++;
  }
  return lines;
}

function deprecatedZodSites(file: string, source: string): string[] {
  if (!IMPORTS_ZOD.test(source)) return [];
  const code = scriptCode(source);
  const sites: string[] = [];
  for (const match of code.matchAll(CHAINED_FORMAT)) {
    sites.push(
      `${file}:${lineOf(code, match.index + match[0].indexOf('.'))} · chained .${match[1]}()`
    );
  }
  for (const match of code.matchAll(ISSUE_CODE_ENUM)) {
    sites.push(`${file}:${lineOf(code, match.index)} · ZodIssueCode`);
  }
  for (const line of messageParamLines(code)) sites.push(`${file}:${line} · message param`);
  return sites;
}

function productionSources(dir: string = SRC_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!['__tests__', 'test-helpers', 'node_modules'].includes(entry)) {
        out.push(...productionSources(full));
      }
    } else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts') && !entry.includes('.test.')) {
      out.push(full);
    }
  }
  return out;
}

function scanSources(): string[] {
  return productionSources().flatMap((file) =>
    deprecatedZodSites(relative(SRC_ROOT, file), readFileSync(file, 'utf8'))
  );
}

const flagged = (source: string) =>
  deprecatedZodSites('x.ts', `import { z } from 'zod';\n${source}`);

ratchet({
  name: 'no deprecated zod 4 API (chained string formats, ZodIssueCode, the message param)',
  scan: scanSources,
  tolerated: [],
  guidance:
    'Use the zod 4 forms instead: z.email()/z.uuid()/z.iso.datetime() (or .check(z.email(msg)) to keep a ' +
    "custom message off the type error), the 'custom' code literal, and `error:` instead of `message:` in " +
    'schema and refine params.',
  probe: () => {
    expect(flagged('const a = z.string().email();')).toEqual(['x.ts:2 · chained .email()']);
    expect(flagged('const a = z.string()\n  .trim()\n  .datetime({ offset: true });')).toEqual([
      'x.ts:4 · chained .datetime()',
    ]);
    expect(flagged('ctx.addIssue({ code: z.ZodIssueCode.custom, message: "m" });')).toEqual([
      'x.ts:2 · ZodIssueCode',
    ]);
    expect(flagged('const a = z.string().refine((v) => !!v, { message: "m" });')).toEqual([
      'x.ts:2 · message param',
    ]);
    expect(flagged('const a = z.string({\n  message: "m",\n});')).toEqual([
      'x.ts:2 · message param',
    ]);
    expect(flagged(['const a = z.enum(["a"], { message: `m $', '{x}` });'].join(''))).toEqual([
      'x.ts:2 · message param',
    ]);
    expect(flagged('const MSG = { message: "m", path: ["a"] };')).toEqual([
      'x.ts:2 · message param',
    ]);
    expect(
      flagged(
        [
          'const a = z.email().check(z.email("m"));',
          'const b = z.iso.datetime({ offset: true, error: "m" });',
          'const c = z.coerce.date();',
          'ctx.addIssue({ code: "custom", message: "m", path: ["a"] });',
          'logger.warn("w", { message: err.message });',
          'return c.json({ success: true, message: "Saved" });',
          'const limits = { global: { windowMs: 1, limit: 1, message: "Too many" } };',
          'const issues = [{ path: issue.path, message: issue.message }];',
          'const body = z.object({ message: z.string().min(1, "m") });',
          'const more = body.extend({ message: z.string() });',
          'const text = "z.string().email() { message: x }";',
        ].join('\n')
      )
    ).toEqual([]);
    expect(deprecatedZodSites('x.ts', 'const a = schema.string().email();')).toEqual([]);
  },
});
