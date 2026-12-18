import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function readMessages(locale) {
	const messages = JSON.parse(readFileSync(join(root, 'messages', `${locale}.json`), 'utf8'));
	delete messages.$schema;
	return messages;
}

function params(text) {
	return [...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort();
}

export function messageKeyProblems() {
	const settings = JSON.parse(readFileSync(join(root, 'project.inlang', 'settings.json'), 'utf8'));
	const base = readMessages(settings.baseLocale);
	const problems = [];
	for (const locale of settings.locales) {
		const messages = locale === settings.baseLocale ? base : readMessages(locale);
		for (const [key, text] of Object.entries(base)) {
			const translated = messages[key];
			if (typeof translated !== 'string' || translated.trim() === '') {
				problems.push(`${locale}: missing "${key}"`);
			} else if (params(translated).join() !== params(text).join()) {
				problems.push(`${locale}: "${key}" uses {${params(translated)}} but en uses {${params(text)}}`);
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
