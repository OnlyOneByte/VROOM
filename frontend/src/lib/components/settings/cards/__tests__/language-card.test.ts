import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { UserSettings } from '#lib/types/index.ts';

const { getSettings, updateSettings, applyLanguage } = vi.hoisted(() => ({
	getSettings: vi.fn<() => Promise<UserSettings>>(),
	updateSettings: vi.fn<(updates: Partial<UserSettings>) => Promise<UserSettings>>(),
	applyLanguage: vi.fn<(choice: string | null) => 'unchanged' | 'reloading' | 'blocked'>()
}));

vi.mock('#lib/services/settings-api.ts', () => ({
	settingsApi: {
		getSettings: () => getSettings(),
		updateSettings: (updates: Partial<UserSettings>) => updateSettings(updates)
	}
}));

vi.mock('#lib/utils/language.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/language.ts')>()),
	applyLanguage: (choice: string | null) => applyLanguage(choice)
}));

const { settingsStore } = await import('#lib/stores/settings.svelte.ts');
const { appStore } = await import('#lib/stores/app.svelte.ts');
const LanguageCard = (await import('../LanguageCard.svelte')).default;

function settingsWith(language: UserSettings['language']): UserSettings {
	return { id: 's1', userId: 'u1', language } as UserSettings;
}

beforeEach(async () => {
	vi.clearAllMocks();
	settingsStore.reset();
	getSettings.mockResolvedValue(settingsWith(null));
	updateSettings.mockImplementation(async updates => settingsWith(updates.language ?? null));
	applyLanguage.mockReturnValue('unchanged');
	await settingsStore.load();
});

afterEach(() => {
	cleanup();
});

describe('LanguageCard', () => {
	test('offers Auto and each language by its own name, with Auto checked when none is saved', () => {
		render(LanguageCard);
		expect(screen.getByRole('radiogroup', { name: 'Language' })).toBeInTheDocument();
		expect(screen.getByRole('radio', { name: 'Auto' })).toHaveAttribute('aria-checked', 'true');
		expect(screen.getByRole('radio', { name: 'English' })).toHaveAttribute('aria-checked', 'false');
		expect(screen.getByRole('radio', { name: 'Español' })).toHaveAttribute('aria-checked', 'false');
	});

	test('checks the saved language', async () => {
		getSettings.mockResolvedValue(settingsWith('es'));
		await settingsStore.load();
		render(LanguageCard);
		expect(screen.getByRole('radio', { name: 'Español' })).toHaveAttribute('aria-checked', 'true');
	});

	test('choosing Español saves it to the account and switches the page', async () => {
		render(LanguageCard);
		await fireEvent.click(screen.getByRole('radio', { name: 'Español' }));
		await waitFor(() => expect(applyLanguage).toHaveBeenCalledWith('es'));
		expect(updateSettings).toHaveBeenCalledWith({ language: 'es' });
		expect(screen.getByRole('radio', { name: 'Español' })).toHaveAttribute('aria-checked', 'true');
	});

	test('choosing Auto clears the saved language so the browser decides', async () => {
		getSettings.mockResolvedValue(settingsWith('es'));
		await settingsStore.load();
		render(LanguageCard);
		await fireEvent.click(screen.getByRole('radio', { name: 'Auto' }));
		await waitFor(() => expect(applyLanguage).toHaveBeenCalledWith(null));
		expect(updateSettings).toHaveBeenCalledWith({ language: null });
	});

	test('a failed save says so, keeps the old choice and leaves the page as it is', async () => {
		const showError = vi.spyOn(appStore, 'showError');
		updateSettings.mockRejectedValue(new Error('offline'));
		render(LanguageCard);
		await fireEvent.click(screen.getByRole('radio', { name: 'Español' }));
		await waitFor(() => expect(showError).toHaveBeenCalled());
		expect(showError.mock.calls[0]?.[0]).toMatch(/^Couldn't change the language\./);
		expect(applyLanguage).not.toHaveBeenCalled();
		expect(screen.getByRole('radio', { name: 'Auto' })).toHaveAttribute('aria-checked', 'true');
	});

	test('a browser that blocks the language cookie says so', async () => {
		const showError = vi.spyOn(appStore, 'showError');
		applyLanguage.mockReturnValue('blocked');
		render(LanguageCard);
		await fireEvent.click(screen.getByRole('radio', { name: 'Español' }));
		await waitFor(() => expect(showError).toHaveBeenCalled());
		expect(showError.mock.calls[0]?.[0]).toMatch(/blocked the cookie/);
		expect(screen.getByRole('radio', { name: 'Español' })).toHaveAttribute('aria-checked', 'true');
	});

	test('a saved language this app does not offer shows as Auto', async () => {
		getSettings.mockResolvedValue({ ...settingsWith(null), language: 'fr' as never });
		await settingsStore.load();
		render(LanguageCard);
		expect(screen.getByRole('radio', { name: 'Auto' })).toHaveAttribute('aria-checked', 'true');
	});
});
