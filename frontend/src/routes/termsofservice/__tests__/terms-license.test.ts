import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render, screen } from '@testing-library/svelte';
import { describe, expect, test } from 'vitest';
import Page from '../+page.svelte';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../..');

function declaredLicense(packageDir: string): string {
	const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, packageDir, 'package.json'), 'utf8'));
	return manifest.license as string;
}

describe('Terms of Service license', () => {
	test('names the license the packages declare', () => {
		const frontend = declaredLicense('frontend');
		expect(declaredLicense('backend')).toBe(frontend);

		render(Page);

		const link = screen.getByRole('link', { name: /License/ });
		expect(link).toHaveAttribute('href', 'https://github.com/OnlyOneByte/vroom/blob/main/LICENSE');
		const spdxBase = frontend.replace(/-(or-later|only)$/, '');
		expect(link.textContent).toContain(spdxBase);
		expect(link.textContent).not.toMatch(/\bMIT\b/);
	});
});
