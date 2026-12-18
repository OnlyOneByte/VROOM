import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { messageKeyProblems } from '../../scripts/i18n.ts';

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

afterEach(() => {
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
});
