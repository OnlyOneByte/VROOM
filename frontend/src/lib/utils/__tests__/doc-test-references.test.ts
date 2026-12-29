import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');
const DOC_ROOTS = [
	'docs',
	'README.md',
	'CLAUDE.md',
	'CONTRIBUTING.md',
	'frontend/README.md',
	'frontend/e2e/README.md'
];
const CODE_ROOTS = [
	'frontend/src',
	'frontend/e2e',
	'frontend/e2e-a11y',
	'frontend/screenshots',
	'frontend/scripts',
	'backend/src',
	'backend/scripts'
];
const TEST_NAME = /(?<![\w.*-])([\w-]+\.(?:test|spec)\.ts)\b/g;
const PLACEHOLDER = /-0*N+\./;

function files(root: string, keep: (name: string) => boolean): string[] {
	const path = join(REPO_ROOT, root);
	if (!existsSync(path)) return [];
	if (!statSync(path).isDirectory()) return keep(path) ? [path] : [];
	return readdirSync(path, { recursive: true, encoding: 'utf8' })
		.filter(name => !name.split(/[\\/]/).includes('node_modules') && keep(name))
		.map(name => join(path, name));
}

const docs = DOC_ROOTS.flatMap(root => files(root, name => name.endsWith('.md')));
const testNames = new Set(
	CODE_ROOTS.flatMap(root => files(root, name => /\.(test|spec)\.ts$/.test(name))).map(file =>
		basename(file)
	)
);

describe('test files named in the docs', () => {
	it('all exist, so a doc never points at a check that was renamed or removed', () => {
		const missing = docs.flatMap(doc =>
			[...readFileSync(doc, 'utf8').matchAll(TEST_NAME)]
				.map(match => match[1] as string)
				.filter(name => !PLACEHOLDER.test(name) && !testNames.has(name))
				.map(name => `${relative(REPO_ROOT, doc)}: ${name}`)
		);
		expect(docs.length, 'found almost no docs').toBeGreaterThan(5);
		expect(testNames.size, 'found almost no test files').toBeGreaterThan(100);
		expect(missing).toEqual([]);
	});
});
