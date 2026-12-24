import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { applyLanguage, browserLocale, localeFor } from '#lib/utils/language.ts';
import { cookieName, getLocale } from '#lib/paraglide/runtime.js';

const reload = vi.fn();

function browserLanguages(languages: string[]) {
	vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages);
}

function clearCookie() {
	document.cookie = `${cookieName}=; path=/; max-age=0`;
}

beforeEach(() => {
	clearCookie();
	vi.stubGlobal('location', { ...window.location, reload });
});

afterEach(() => {
	clearCookie();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	reload.mockReset();
});

describe('language', () => {
	test('the browser locale is the first supported browser language, else English', () => {
		browserLanguages(['fr-FR', 'es-MX', 'en']);
		expect(browserLocale()).toBe('es');
		browserLanguages(['fr-FR', 'de']);
		expect(browserLocale()).toBe('en');
	});

	test('a saved language wins over the browser, and anything else follows the browser', () => {
		browserLanguages(['es-ES']);
		expect(localeFor('en')).toBe('en');
		expect(localeFor(null)).toBe('es');
		expect(localeFor(undefined)).toBe('es');
		expect(localeFor('xx')).toBe('es');
	});

	test('applying the current locale does nothing', () => {
		browserLanguages(['en-US']);
		expect(applyLanguage(getLocale())).toBe('unchanged');
		expect(reload).not.toHaveBeenCalled();
	});

	test('applying another locale stores it in the cookie and reloads once', () => {
		browserLanguages(['en-US']);
		expect(applyLanguage('es')).toBe('reloading');
		expect(document.cookie).toContain(`${cookieName}=es`);
		expect(reload).toHaveBeenCalledTimes(1);
	});

	test('a browser that blocks the cookie is reported and never reloads', () => {
		browserLanguages(['en-US']);
		const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
		Object.defineProperty(document, 'cookie', { configurable: true, get: () => '', set: () => {} });
		try {
			expect(applyLanguage('es')).toBe('blocked');
		} finally {
			if (cookie) Object.defineProperty(document, 'cookie', cookie);
		}
		expect(reload).not.toHaveBeenCalled();
	});
});
