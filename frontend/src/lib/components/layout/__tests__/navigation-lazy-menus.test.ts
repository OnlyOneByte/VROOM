import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const LAYOUT = join(dirname(fileURLToPath(import.meta.url)), '..');

function staticImports(file: string): string[] {
	const source = readFileSync(join(LAYOUT, file), 'utf8');
	return [
		...source.matchAll(/^\s*(?:import|export)\s+(?!type\s)[^;]*?from\s+['"]([^'"]+)['"]/gm)
	].map(match => match[1] ?? '');
}

describe('every page loads the navigation, so its menus load on first use', () => {
	test('Navigation imports no dialog code up front', () => {
		const imports = staticImports('Navigation.svelte');
		expect(imports).not.toContain('bits-ui');
		expect(imports.filter(specifier => specifier.includes('components/ui/sheet'))).toEqual([]);
		expect(imports).not.toContain('./NavPopover.svelte');
		expect(imports).not.toContain('./NavSheet.svelte');
		expect(imports).not.toContain('./nav-overlays.ts');
	});

	test('the menus come from the module Navigation imports on demand', () => {
		expect(readFileSync(join(LAYOUT, 'Navigation.svelte'), 'utf8')).toContain(
			"import('./nav-overlays.ts')"
		);
		expect(staticImports('nav-overlays.ts')).toEqual([
			'#lib/services/signup-api.ts',
			'#lib/utils/admin-access.ts',
			'./NavPopover.svelte',
			'./NavSheet.svelte',
			'./SignOutButton.svelte',
			'./InstallAppButton.svelte'
		]);
	});

	test('the install action and its icon load with the menus', () => {
		const imports = staticImports('Navigation.svelte');
		expect(imports).not.toContain('./InstallAppButton.svelte');
		expect(imports).not.toContain('#lib/utils/navigation.ts');
		expect(readFileSync(join(LAYOUT, 'Navigation.svelte'), 'utf8')).not.toMatch(
			/Download|promptInstall/
		);
	});

	test('the sign-out button and its busy state load with the menus', () => {
		const imports = staticImports('Navigation.svelte');
		expect(imports).not.toContain('./SignOutButton.svelte');
		expect(readFileSync(join(LAYOUT, 'Navigation.svelte'), 'utf8')).not.toMatch(
			/LogOut|LoaderCircle/
		);
	});
});
