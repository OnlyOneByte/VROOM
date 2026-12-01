import { describe, expect, test } from 'vitest';
import { initialsOf } from '../initials.ts';

describe('initialsOf', () => {
	test.each([
		['Sam Rivera', 'SR'],
		['alex  marie owner', 'AM'],
		['kim@example.com', 'K'],
		['   ', ''],
		[null, ''],
		[undefined, '']
	])('%s gives %s', (name, initials) => {
		expect(initialsOf(name)).toBe(initials);
	});
});
