import { browser } from '$app/env';
import {
	baseLocale,
	extractLocaleFromCookie,
	extractLocaleFromNavigator,
	getLocale,
	isLocale,
	setLocale,
	type Locale
} from '#lib/paraglide/runtime.js';

export type LanguageChoice = Locale | null;

export const LANGUAGE_NAMES: Record<Locale, string> = { en: 'English', es: 'Español' };

export function browserLocale(): Locale {
	return (browser && extractLocaleFromNavigator()) || baseLocale;
}

export function localeFor(choice: string | null | undefined): Locale {
	return choice && isLocale(choice) ? choice : browserLocale();
}

export type LanguageSwitch = 'unchanged' | 'reloading' | 'blocked';

export function applyLanguage(choice: string | null | undefined): LanguageSwitch {
	if (!browser) return 'unchanged';
	const next = localeFor(choice);
	if (next === getLocale()) return 'unchanged';
	setLocale(next, { reload: false });
	if (extractLocaleFromCookie() !== next) return 'blocked';
	location.reload();
	return 'reloading';
}
