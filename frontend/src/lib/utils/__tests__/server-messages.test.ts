import { afterEach, describe, expect, test, vi } from 'vitest';
import {
	ApiError,
	extractErrorMessage,
	loadServerMessages,
	userFacingErrorMessage
} from '../error-handling';
import { serverMessage } from '../server-messages';

const settings = vi.hoisted(() => ({ currencyUnit: 'EUR' }));

vi.mock('#lib/stores/settings-state.svelte.ts', async () => {
	const { settingsStore } = await import('#lib/stores/settings.svelte.ts');
	return {
		settingsState: {
			get current() {
				return settingsStore.settings;
			}
		}
	};
});

vi.mock('#lib/stores/settings.svelte.ts', () => ({ settingsStore: { settings } }));

await loadServerMessages();

const inGerman = () => vi.spyOn(navigator, 'language', 'get').mockReturnValue('de-DE');

afterEach(() => {
	vi.restoreAllMocks();
	settings.currencyUnit = 'EUR';
});

describe('serverMessage', () => {
	test('formats a reading in the user’s locale', () => {
		inGerman();
		expect(
			serverMessage({ messageCode: 'MILEAGE_NOT_AFTER_EARLIER', values: { before: 12_345 } })
		).toBe('Mileage must be greater than 12.345 (from earlier entry)');
	});

	test('formats an amount cap in the user’s locale and currency', () => {
		inGerman();
		expect(
			serverMessage({
				messageCode: 'AMOUNT_TOO_HIGH',
				values: { field: 'Deductible', max: 50_000 }
			})?.replace(/\s/g, ' ')
		).toBe('Deductible must be 50.000 € or less');
		settings.currencyUnit = 'JPY';
		expect(
			serverMessage({ messageCode: 'TERM_PREMIUM_TOO_HIGH', values: { max: 1_000_000 } })
		).toContain('1.000.000');
	});

	test('falls back when the code is unknown or a value is missing', () => {
		expect(serverMessage({ messageCode: 'NO_SUCH_CODE', values: {} })).toBeNull();
		expect(serverMessage({ messageCode: 'toString', values: {} })).toBeNull();
		expect(serverMessage({ messageCode: 'ODOMETER_TOO_HIGH', values: {} })).toBeNull();
		expect(serverMessage({ messageCode: 'AMOUNT_TOO_HIGH', values: { max: 5 } })).toBeNull();
		expect(serverMessage(undefined)).toBeNull();
	});
});

describe('userFacingErrorMessage with coded server errors', () => {
	test('a coded error is shown in the user’s locale, not the server’s digits', () => {
		inGerman();
		const error = new ApiError('Mileage must be less than 41000 (from later entry)', 400, {
			messageCode: 'MILEAGE_NOT_BEFORE_LATER',
			values: { after: 41_000 }
		});
		expect(userFacingErrorMessage(error)).toBe(
			'Mileage must be less than 41.000 (from later entry).'
		);
	});

	test('a coded schema issue is shown in the user’s locale', () => {
		inGerman();
		const error = new ApiError('Invalid json', 400, {
			issues: [
				{
					path: ['endOdometer'],
					message: 'Odometer must be 10000000 or less',
					messageCode: 'ODOMETER_TOO_HIGH',
					values: { max: 10_000_000 }
				}
			]
		});
		expect(userFacingErrorMessage(error)).toBe('Odometer must be 10.000.000 or less.');
	});

	test('extractErrorMessage, which parks refused offline entries, formats a coded error too', () => {
		inGerman();
		const error = new ApiError('Mileage must be greater than 10000 (from earlier entry)', 400, {
			messageCode: 'MILEAGE_NOT_AFTER_EARLIER',
			values: { before: 10_000 }
		});
		expect(extractErrorMessage(error, 'fallback')).toBe(
			'Mileage must be greater than 10.000 (from earlier entry)'
		);
		expect(extractErrorMessage(new Error('Plain reason'), 'fallback')).toBe('Plain reason');
		expect(extractErrorMessage('not an error', 'fallback')).toBe('fallback');
	});

	test('a coded error with a bad value keeps the server’s text', () => {
		const error = new ApiError('Odometer must be 10000000 or less', 400, {
			messageCode: 'ODOMETER_TOO_HIGH',
			values: { max: 'lots' }
		});
		expect(userFacingErrorMessage(error)).toBe('Odometer must be 10000000 or less.');
	});
});
