import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';

const PAGE_SRC = readFileSync(`${process.cwd()}/src/routes/analytics/+page.svelte`, 'utf8');
const staticImports = PAGE_SRC.split('\n').filter(line => /^\s*import\s(?!type\b)/.test(line));

describe('the analytics page loads its empty states on demand', () => {
	test('the empty-state views are not part of the first load', () => {
		const loaded = staticImports.join('\n');
		expect(loaded).not.toContain('AnalyticsEmptyState');
		expect(loaded).not.toContain('NoVehiclesEmptyState');
		expect(loaded).not.toContain('empty-state.svelte');
		expect(PAGE_SRC).toContain("import('#lib/components/analytics/AnalyticsEmptyState.svelte')");
	});
});
