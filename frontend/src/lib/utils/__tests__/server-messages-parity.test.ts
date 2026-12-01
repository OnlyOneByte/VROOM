import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SERVER_MESSAGE_CODES } from '../server-messages';

const BACKEND_MESSAGES_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/utils/coded-messages.ts'
);

function backendMessageCodes(): string[] {
	const src = readFileSync(BACKEND_MESSAGES_PATH, 'utf8');
	const block = src.match(/const\s+MESSAGE_TEXT\s*=\s*\{([\s\S]*?)\n\}\s*satisfies/);
	if (!block?.[1]) throw new Error(`MESSAGE_TEXT not found in ${BACKEND_MESSAGES_PATH}`);
	return [...block[1].matchAll(/^ {2}([A-Z][A-Z0-9_]*):/gm)].map(m => m[1] as string);
}

describe('server message codes parity with the backend', () => {
	it('formats exactly the codes the backend sends', () => {
		const backend = backendMessageCodes();
		expect(backend.length).toBeGreaterThan(5);
		expect([...SERVER_MESSAGE_CODES].sort()).toEqual([...backend].sort());
	});
});
