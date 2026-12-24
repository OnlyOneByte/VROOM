import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const REPO_ROOT = join(import.meta.dir, '../../..');

const SCAN_ROOTS = ['backend/src', 'frontend/src', 'frontend/e2e', 'frontend/scripts'];
const CONFIG_DIRS = ['backend', 'frontend'];
const CONFIG_FILE = /\.config\.(ts|js|mjs|cjs)$/;
const SKIP_DIRS = new Set(['node_modules', '.svelte-kit', 'build', 'dist']);
const GENERATED_DIRS = new Set([join(REPO_ROOT, 'frontend/src/lib/paraglide')]);
const SCRIPT_EXT = /\.(ts|js|mjs|cjs)$/;
const DIRECTIVE =
  /^(biome-ignore|eslint-disable|eslint-enable|@ts-expect-error|@ts-ignore|@ts-nocheck|prettier-ignore|svelte-ignore|@vitest-environment|<reference|v8 ignore|c8 ignore|istanbul ignore)/;

const REGEX_AFTER_CHAR = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_AFTER_WORD = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'yield',
  'await',
]);

function normalize(raw: string): string {
  return raw
    .replace(/^\/\/+/, '')
    .replace(/^\/\*+/, '')
    .replace(/\*+\/$/, '')
    .replace(/^<!--/, '')
    .replace(/-->$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*?\s?/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isDirective(text: string): boolean {
  return text === '' || DIRECTIVE.test(text);
}

function skipString(src: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < src.length && src[i] !== quote && src[i] !== '\n') {
    i += src[i] === '\\' ? 2 : 1;
  }
  return i + 1;
}

function skipRegex(src: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < src.length && src[i] !== '\n') {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) break;
    i++;
  }
  i++;
  while (i < src.length && /[a-z]/i.test(src[i] ?? '')) i++;
  return i;
}

function regexAllowed(src: string, slash: number): boolean {
  let i = slash - 1;
  while (i >= 0 && /\s/.test(src[i] ?? '')) i--;
  if (i < 0) return true;
  const c = src[i] ?? '';
  if (REGEX_AFTER_CHAR.has(c)) return true;
  if (!/[\w$]/.test(c)) return false;
  let start = i;
  while (start >= 0 && /[\w$]/.test(src[start] ?? '')) start--;
  return REGEX_AFTER_WORD.has(src.slice(start + 1, i + 1));
}

interface LexState {
  src: string;
  i: number;
  depth: number;
  templateDepths: number[];
  out: string[];
  blanks: [number, number][];
}

function resumeTemplate(s: LexState, from: number): number {
  let j = from;
  while (j < s.src.length) {
    const c = s.src[j];
    if (c === '\\') {
      j += 2;
    } else if (c === '`') {
      s.blanks.push([from, j]);
      return j + 1;
    } else if (c === '$' && s.src[j + 1] === '{') {
      s.blanks.push([from, j]);
      s.templateDepths.push(s.depth);
      s.depth++;
      return j + 2;
    } else {
      j++;
    }
  }
  return j;
}

function takeComment(s: LexState): boolean {
  if (s.src[s.i] !== '/') return false;
  const next = s.src[s.i + 1];
  if (next !== '/' && next !== '*') return false;
  const end = next === '/' ? s.src.indexOf('\n', s.i) : s.src.indexOf('*/', s.i + 2);
  const stop = end === -1 ? s.src.length : next === '/' ? end : end + 2;
  s.out.push(s.src.slice(s.i, stop));
  s.blanks.push([s.i, stop]);
  s.i = stop;
  return true;
}

function skipLiteral(s: LexState): boolean {
  const start = s.i;
  const c = s.src[start] ?? '';
  if (c === '"' || c === "'") {
    s.i = skipString(s.src, start, c);
    s.blanks.push([start + 1, s.i - 1]);
  } else if (c === '`') {
    s.i = resumeTemplate(s, start + 1);
  } else if (c === '/' && regexAllowed(s.src, start)) {
    s.i = skipRegex(s.src, start);
    s.blanks.push([start, s.i]);
  } else {
    return false;
  }
  return true;
}

function trackBrace(s: LexState): boolean {
  const c = s.src[s.i];
  if (c === '{') {
    s.depth++;
    s.i++;
    return true;
  }
  if (c !== '}') return false;
  s.depth--;
  if (s.templateDepths.at(-1) === s.depth) {
    s.templateDepths.pop();
    s.i = resumeTemplate(s, s.i + 1);
  } else {
    s.i++;
  }
  return true;
}

function lex(src: string): LexState {
  const s: LexState = { src, i: 0, depth: 0, templateDepths: [], out: [], blanks: [] };
  while (s.i < src.length) {
    if (!takeComment(s) && !skipLiteral(s) && !trackBrace(s)) s.i++;
  }
  return s;
}

export function scriptComments(src: string): string[] {
  return lex(src).out;
}

export function scriptCode(src: string): string {
  const chars = src.split('');
  for (const [from, to] of lex(src).blanks) {
    for (let i = from; i < Math.min(to, chars.length); i++) {
      if (chars[i] !== '\n') chars[i] = ' ';
    }
  }
  return chars.join('');
}

function cssComments(source: string): string[] {
  return source.match(/\/\*[\s\S]*?\*\//g) ?? [];
}

export function svelteComments(source: string): string[] {
  const out: string[] = [];
  const scripts = /<script\b[^>]*>([\s\S]*?)<\/script>/g;
  const styles = /<style\b[^>]*>([\s\S]*?)<\/style>/g;
  for (const match of source.matchAll(scripts)) out.push(...scriptComments(match[1] ?? ''));
  for (const match of source.matchAll(styles)) out.push(...cssComments(match[1] ?? ''));
  const markup = source.replace(scripts, '').replace(styles, '');
  out.push(...(markup.match(/<!--[\s\S]*?-->/g) ?? []));
  return out;
}

export function commentsIn(path: string, source: string): string[] {
  let raw: string[] = [];
  if (path.endsWith('.svelte') || path.endsWith('.html')) raw = svelteComments(source);
  else if (path.endsWith('.css')) raw = cssComments(source);
  else if (SCRIPT_EXT.test(path)) raw = scriptComments(source);
  return raw.map(normalize).filter((text) => !isDirective(text));
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (!SKIP_DIRS.has(entry) && !GENERATED_DIRS.has(full)) walk(full, out);
    } else if (/\.(ts|js|mjs|cjs|svelte|css|html)$/.test(entry)) {
      out.push(full);
    }
  }
}

export function scanCodeComments(): string[] {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) walk(join(REPO_ROOT, root), files);
  for (const dir of CONFIG_DIRS) {
    for (const entry of readdirSync(join(REPO_ROOT, dir))) {
      if (CONFIG_FILE.test(entry)) files.push(join(REPO_ROOT, dir, entry));
    }
  }
  return files.flatMap((file) => {
    const rel = relative(REPO_ROOT, file);
    return commentsIn(file, readFileSync(file, 'utf8')).map((text) => `${rel}: ${text}`);
  });
}
