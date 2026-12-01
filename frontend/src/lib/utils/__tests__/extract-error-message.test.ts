import { describe, expect, test, vi } from 'vitest';
import { extractErrorMessage } from '../error-handling';

describe('extractErrorMessage', () => {
	test("an Error's own message wins over the fallback", () => {
		expect(extractErrorMessage(new Error('boom'), 'fallback')).toBe('boom');
	});

	test('a subclass of Error is still unwrapped to its message', () => {
		class CustomError extends Error {}
		expect(extractErrorMessage(new CustomError('specific'), 'fallback')).toBe('specific');
	});

	test('a non-Error throw falls back to the literal', () => {
		expect(extractErrorMessage('a string', 'fallback')).toBe('fallback');
		expect(extractErrorMessage({ message: 'lookalike' }, 'fallback')).toBe('fallback');
		expect(extractErrorMessage(undefined, 'fallback')).toBe('fallback');
		expect(extractErrorMessage(null, 'fallback')).toBe('fallback');
		expect(extractErrorMessage(42, 'fallback')).toBe('fallback');
	});

	test('an Error with an empty message returns the empty string (does NOT fall back)', () => {
		expect(extractErrorMessage(new Error(''), 'fallback')).toBe('');
	});

	test('a coded error shows the server text until the formatter loads, then the local text', async () => {
		const coded = Object.assign(new Error('Odometer must be 9999999 or less'), {
			details: { messageCode: 'ODOMETER_TOO_HIGH', values: { max: 1_000_000 } }
		});
		expect(extractErrorMessage(coded, 'fallback')).toBe('Odometer must be 9999999 or less');
		await vi.waitFor(() =>
			expect(extractErrorMessage(coded, 'fallback')).toMatch(
				/^Odometer must be 1\D?000\D?000 or less$/
			)
		);
	});
});
