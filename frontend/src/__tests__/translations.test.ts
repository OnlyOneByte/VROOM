import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { messageKeyProblems } from '../../scripts/i18n.ts';
import { getLocale, overwriteGetLocale } from '#lib/paraglide/runtime.js';
import { getSyncStatusInfo } from '#lib/utils/sync/sync-status.ts';

let dirs: string[] = [];

function project(messages: Record<string, Record<string, string>>): string {
	const dir = mkdtempSync(join(tmpdir(), 'vroom-i18n-'));
	dirs.push(dir);
	mkdirSync(join(dir, 'project.inlang'));
	mkdirSync(join(dir, 'messages'));
	writeFileSync(
		join(dir, 'project.inlang', 'settings.json'),
		JSON.stringify({ baseLocale: 'en', locales: Object.keys(messages) })
	);
	for (const [locale, entries] of Object.entries(messages)) {
		writeFileSync(join(dir, 'messages', `${locale}.json`), JSON.stringify(entries));
	}
	return dir;
}

const englishLocale = getLocale;

afterEach(() => {
	overwriteGetLocale(englishLocale);
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	dirs = [];
});

describe('translations', () => {
	it('has every English message in every locale, with the same placeholders', () => {
		expect(messageKeyProblems()).toEqual([]);
	});

	it('reports a missing, empty, extra or mismatched message', () => {
		const dir = project({
			en: { hello: 'Hello {name}', bye: 'Bye', back: 'Back' },
			es: { hello: 'Hola {nombre}', back: ' ', extra: 'Sobra' }
		});
		expect(messageKeyProblems(dir)).toEqual([
			'es: "hello" uses {nombre} but en uses {name}',
			'es: missing "bye"',
			'es: missing "back"',
			'es: "extra" is not in en'
		]);
	});

	it('shows shell text in the current locale', () => {
		const status = (pendingCount: number) =>
			getSyncStatusInfo({
				isOnline: true,
				syncStatus: 'idle',
				pendingCount,
				conflictsCount: 0,
				serverReachable: true
			}).text;
		expect([status(0), status(1), status(3)]).toEqual(['Up to date', '1 pending', '3 pending']);
		overwriteGetLocale(() => 'es');
		expect([status(0), status(1), status(3)]).toEqual(['Al día', '1 pendiente', '3 pendientes']);
	});
});
