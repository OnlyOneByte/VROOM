import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CompilerOptions } from '@inlang/paraglide-js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

interface ProjectSettings {
	baseLocale: string;
	locales: string[];
}

function readJson<T>(path: string): T {
	return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function readMessages(dir: string, locale: string): Record<string, unknown> {
	const { $schema: _schema, ...messages } = readJson<Record<string, unknown>>(
		join(dir, 'messages', `${locale}.json`)
	);
	return messages;
}

function params(text: string): string[] {
	return [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1] ?? '').sort();
}

export function messageKeyProblems(dir: string = root): string[] {
	const settings = readJson<ProjectSettings>(join(dir, 'project.inlang', 'settings.json'));
	const base = readMessages(dir, settings.baseLocale);
	const problems: string[] = [];
	for (const locale of settings.locales) {
		const messages = locale === settings.baseLocale ? base : readMessages(dir, locale);
		for (const [key, text] of Object.entries(base)) {
			const translated = messages[key];
			if (typeof translated !== 'string' || translated.trim() === '') {
				problems.push(`${locale}: missing "${key}"`);
			} else if (params(translated).join() !== params(String(text)).join()) {
				problems.push(
					`${locale}: "${key}" uses {${params(translated)}} but en uses {${params(String(text))}}`
				);
			}
		}
		for (const key of Object.keys(messages)) {
			if (!(key in base)) problems.push(`${locale}: "${key}" is not in ${settings.baseLocale}`);
		}
	}
	return problems;
}

export function messageKeysPlugin() {
	return {
		name: 'vroom-message-keys',
		buildStart() {
			const problems = messageKeyProblems();
			if (problems.length > 0) {
				throw new Error(`Translations are out of step:\n${problems.join('\n')}`);
			}
		}
	};
}

export const paraglideOptions: Pick<CompilerOptions, 'project' | 'outdir' | 'strategy'> = {
	project: './project.inlang',
	outdir: './src/lib/paraglide',
	strategy: ['cookie', 'preferredLanguage', 'baseLocale']
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const problems = messageKeyProblems();
	if (problems.length > 0) {
		console.error(`Translations are out of step:\n${problems.join('\n')}`);
		process.exit(1);
	}
	const { compile } = await import('@inlang/paraglide-js');
	await compile({
		...paraglideOptions,
		project: join(root, paraglideOptions.project),
		outdir: join(root, paraglideOptions.outdir)
	});
}
