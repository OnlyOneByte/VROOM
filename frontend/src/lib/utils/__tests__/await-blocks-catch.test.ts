import { readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { collectSvelteFiles } from './_helpers/collect-svelte-files';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function uncaughtAwaits(source: string): number[] {
	const open: { line: number; caught: boolean }[] = [];
	const missing: number[] = [];
	const withoutComments = source.replace(/<!--[\s\S]*?-->/g, comment =>
		comment.replace(/[^\n]/g, '')
	);
	withoutComments.split('\n').forEach((text, index) => {
		for (const [tag] of text.matchAll(/\{\s*#await\b|\{\s*:catch\b|\{\s*\/await\s*\}/g)) {
			if (/#await/.test(tag)) open.push({ line: index + 1, caught: false });
			else if (/:catch/.test(tag)) {
				const last = open.at(-1);
				if (last) last.caught = true;
			} else {
				const block = open.pop();
				if (block && !block.caught) missing.push(block.line);
			}
		}
	});
	return missing;
}

describe('await blocks', () => {
	test('the scan finds an await block with no catch branch, nested or inline', () => {
		expect(uncaughtAwaits('{#await p then m}<m.default />{/await}')).toEqual([1]);
		expect(uncaughtAwaits('{#await p then m}\n<m.default />\n{:catch}\n{/await}')).toEqual([]);
		expect(
			uncaughtAwaits('{#await a then x}\n{#await b then y}{/await}\n{:catch}\n{/await}')
		).toEqual([2]);
		expect(uncaughtAwaits('{#await p then m}<m.default />{/await }')).toEqual([1]);
		expect(
			uncaughtAwaits('{#await p then m}\n<!-- {:catch} -->\n<m.default />\n{/await}')
		).toEqual([1]);
		expect(uncaughtAwaits('<!--\n{#await p}\n-->\n{#await q then m}{/await}')).toEqual([4]);
	});

	test('every await block has a catch branch, so a failed load never crashes the page', () => {
		const files = collectSvelteFiles(SRC_ROOT).filter(
			file => !file.includes(`${sep}__tests__${sep}`)
		);
		const missing = files.flatMap(file =>
			uncaughtAwaits(readFileSync(file, 'utf8')).map(
				line => `${relative(SRC_ROOT, file).replace(/\\/g, '/')}:${line}`
			)
		);
		expect(
			missing,
			'Add a {:catch} branch. For a lazy-loaded part, load it with lazyChunk from ' +
				'#lib/utils/lazy-chunk.svelte.ts: show LoadErrorCard with onRetry={chunk.retry} for a ' +
				'section, use chunk.open() to show a toast for a dialog, or leave the branch empty ' +
				'for a decorative part.'
		).toEqual([]);
	});
});
