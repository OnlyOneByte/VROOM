import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { collectSvelteFiles } from './_helpers/collect-svelte-files';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const UI_ROOT = join(SRC_ROOT, 'lib', 'components', 'ui');

const KINDS = [
	{
		name: 'Select',
		root: /<Select\.(Root|Select)\b/,
		starts: /<Select\.Trigger\b|selectPopup\.load\(/
	},
	{
		name: 'Popover',
		root: /<Popover\.(Root|Popover)\b/,
		starts: /<Popover\.Trigger\b|popoverPopup\.load\(/
	}
];

function unloaded(): string[] {
	const files = collectSvelteFiles(SRC_ROOT).filter(
		file => !file.startsWith(UI_ROOT + sep) && !file.includes(`${sep}__tests__${sep}`)
	);
	const missing: string[] = [];
	for (const file of files) {
		const source = readFileSync(file, 'utf8');
		for (const kind of KINDS) {
			if (kind.root.test(source) && !kind.starts.test(source)) {
				missing.push(`${relative(SRC_ROOT, file)} (${kind.name})`);
			}
		}
	}
	return missing;
}

describe('lazy popups', () => {
	test('every Select and Popover starts loading its popup', () => {
		expect(
			unloaded(),
			'Use the shared Trigger, or call selectPopup.load() / popoverPopup.load() before opening'
		).toEqual([]);
	});

	test('the check finds Select and Popover roots', () => {
		const roots = collectSvelteFiles(SRC_ROOT).filter(file =>
			KINDS.some(kind => kind.root.test(readFileSync(file, 'utf8')))
		);
		expect(roots.length).toBeGreaterThan(10);
	});
});
