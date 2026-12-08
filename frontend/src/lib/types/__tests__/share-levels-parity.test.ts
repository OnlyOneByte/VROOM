import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SHARE_LEVELS } from '../share';

const GRANTS_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/permissions/grants.ts'
);

function backendShareLevels(): string[] {
	const source = readFileSync(GRANTS_PATH, 'utf8');
	const list = /export const SHARE_LEVELS = \[([^\]]*)\] as const;/.exec(source)?.[1];
	if (list === undefined) throw new Error('SHARE_LEVELS not found in backend grants.ts');
	return [...list.matchAll(/'([^']+)'/g)].map(match => match[1] as string);
}

describe('share levels parity with the backend', () => {
	it('lists the same share levels, in the same order', () => {
		expect([...SHARE_LEVELS]).toEqual(backendShareLevels());
	});
});
