import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, '..', '+page.svelte'), 'utf8');

describe('/expenses import and export tools on mobile', () => {
	test('the inline import/export buttons render only from sm: up', () => {
		expect(SRC).toMatch(/class="hidden sm:flex[^"]*">\s*\{@render importExportActions\('outline'/);
	});

	test('below sm and on a short viewport: the same actions sit behind one 40px icon-only menu trigger', () => {
		expect(SRC).toMatch(
			/class="hidden sm:flex[^"]*\bshort:hidden\b[^"]*">\s*\{@render importExportActions/
		);
		expect(SRC).toMatch(/<div class="shrink-0 sm:hidden short:block">\s*<Popover\.Root/);
		expect(SRC).toMatch(
			/variant="outline" size="icon-lg" aria-label=\{m\.exp_tools\(\)\}>\s*<Ellipsis[^>]*\/>\s*<\/Button>/
		);
		expect(SRC).toMatch(/<Popover\.Content[\s\S]{0,120}\{@render importExportActions\('ghost'/);
		expect(SRC).toMatch(/<Popover\.Content[^>]*gap-2/);
	});
});
