import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { ratchet } from './_helpers/debt-ratchet';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const FAINT_RING =
	/(?:^|[\s"'`:])(?:ring|outline)-(?:\([^)\s]*\)|[a-z][a-z0-9-]*)\/(?:\d+|\[[^\]\s]+\])/;

function isFaint(line: string): boolean {
	return FAINT_RING.test(line);
}

function collectStyledSources(dir: string, acc: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (['node_modules', '.svelte-kit', '__tests__'].includes(entry.name)) continue;
			collectStyledSources(full, acc);
		} else if (/\.(svelte|ts|css)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
			acc.push(full);
		}
	}
	return acc;
}

function scan(): string[] {
	const offenders: string[] = [];
	for (const file of collectStyledSources(SRC_ROOT)) {
		const rel = relative(SRC_ROOT, file).split('\\').join('/');
		readFileSync(file, 'utf8')
			.split('\n')
			.forEach((line, idx) => {
				if (isFaint(line)) offenders.push(`${rel}:${idx + 1}`);
			});
	}
	return offenders;
}

ratchet({
	name: 'rings and outlines are drawn at full strength (no alpha-faded ring colour)',
	scan,
	tolerated: [],
	guidance:
		'Faint focus ring(s) found. An alpha modifier such as ring-ring/50 measures about 1.7:1, ' +
		'below the 3:1 WCAG 1.4.11 asks of a focus indicator. Use focus-visible:ring-[3px] ' +
		'focus-visible:ring-ring (or ring-foreground on a tinted surface), never ring-<colour>/NN ' +
		'(docs/conventions/UIQuality.md, Accessibility > Focus):',
	probe: () => {
		for (const bad of [
			'class="focus-visible:ring-ring/50 focus-visible:ring-[3px]"',
			"'has-[>:focus-visible]:ring-ring/50'",
			'focus-within:ring-ring/50',
			'@apply border-border outline-ring/50;',
			'aria-disabled:focus-visible:ring-destructive/40',
			'focus-within:ring-destructive/20',
			'aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40',
			"isActive ? 'ring-ring/60 ring-2' : ''",
			'focus-visible:ring-ring/[0.5]',
			'focus-visible:ring-ring/[50%]',
			'focus-visible:ring-(--ring)/50',
			'ring-chart-1/50'
		]) {
			expect(isFaint(bad), bad).toBe(true);
		}
		for (const ok of [
			'focus-visible:ring-ring focus-visible:ring-[3px]',
			'focus-visible:ring-foreground',
			'aria-invalid:ring-destructive aria-invalid:border-destructive',
			'hover:bg-destructive/90 focus-visible:ring-destructive',
			'ring-offset-2 ring-inset focus-visible:ring-(--ring) outline-[Highlight]',
			'@apply border-border outline-ring;'
		]) {
			expect(isFaint(ok), ok).toBe(false);
		}
		expect(collectStyledSources(SRC_ROOT).length).toBeGreaterThan(100);
	}
});
