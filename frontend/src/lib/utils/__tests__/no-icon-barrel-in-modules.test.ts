import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const ICON_BARREL_IMPORT = /from\s+['"]@lucide\/svelte['"]/;

function collectModules(dir: string, acc: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
			collectModules(full, acc);
		} else if (entry.name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(entry.name)) {
			acc.push(full);
		}
	}
	return acc;
}

describe('plain .ts modules import icons one by one', () => {
	const modules = collectModules(SRC_ROOT);

	test('the scan found modules', () => {
		expect(modules.length).toBeGreaterThan(50);
	});

	test('no .ts module imports the whole @lucide/svelte barrel', () => {
		const offenders = modules
			.filter(file => ICON_BARREL_IMPORT.test(readFileSync(file, 'utf8')))
			.map(file => relative(SRC_ROOT, file).split('\\').join('/'));

		expect(
			offenders,
			`Import each icon from '@lucide/svelte/icons/<name>' in .ts modules. The barrel makes every importer, such as the sync code, load all icons, which takes seconds in tests:\n${offenders.join('\n')}`
		).toEqual([]);
	});
});
