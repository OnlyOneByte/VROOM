import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), '..', '+page.svelte');

describe("the vehicle page's More actions menu loads on first use", () => {
	test('the page imports no popover code up front', () => {
		const source = readFileSync(PAGE, 'utf8');
		const staticImports = [
			...source.matchAll(/^\s*import\s+(?!type\s)[^;]*?from\s+['"]([^'"]+)['"]/gm)
		].map(match => match[1] ?? '');
		expect(staticImports.filter(specifier => specifier.includes('ui/popover'))).toEqual([]);
		expect(staticImports).not.toContain('bits-ui');
		expect(staticImports).not.toContain('#lib/components/vehicles/VehicleActionsMenu.svelte');
		expect(source).toContain("import('#lib/components/vehicles/VehicleActionsMenu.svelte')");
	});
});
