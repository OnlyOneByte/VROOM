import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFlag, setFlag } from '../local-flag.ts';

afterEach(() => {
	vi.restoreAllMocks();
	localStorage.clear();
});

describe('local flags', () => {
	test('a flag reads false until it is set, then true', () => {
		expect(readFlag('vroom.test.flag')).toBe(false);
		expect(setFlag('vroom.test.flag')).toBe(true);
		expect(readFlag('vroom.test.flag')).toBe(true);
		expect(localStorage.getItem('vroom.test.flag')).toBe('1');
	});

	test('blocked storage reads as unset and setting it does not throw', () => {
		vi.spyOn(localStorage, 'getItem').mockImplementationOnce(() => {
			throw new DOMException('blocked', 'SecurityError');
		});
		vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});
		expect(setFlag('vroom.test.flag')).toBe(false);
		expect(readFlag('vroom.test.flag')).toBe(false);
	});
});
