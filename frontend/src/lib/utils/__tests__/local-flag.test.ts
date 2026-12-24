import { afterEach, describe, expect, test, vi } from 'vitest';
import { readFlag, setFlag } from '../local-flag.ts';

const storedGetItem = vi.mocked(localStorage.getItem).getMockImplementation();
const storedSetItem = vi.mocked(localStorage.setItem).getMockImplementation();

afterEach(() => {
	vi.restoreAllMocks();
	if (storedGetItem) vi.mocked(localStorage.getItem).mockImplementation(storedGetItem);
	if (storedSetItem) vi.mocked(localStorage.setItem).mockImplementation(storedSetItem);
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
		vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
			throw new DOMException('blocked', 'SecurityError');
		});
		vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});
		expect(setFlag('vroom.test.flag')).toBe(false);
		expect(readFlag('vroom.test.flag')).toBe(false);
	});
});
