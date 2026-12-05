import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/svelte';

const { goto, logLoadFailure } = vi.hoisted(() => ({
	goto: vi.fn(async () => {}),
	logLoadFailure: vi.fn()
}));

vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: { serverRules: async () => [] } }));
vi.mock('#lib/stores/settings.svelte.ts', () => ({ settingsStore: { settings: null } }));
vi.mock('#lib/utils/error-handling.ts', () => ({ logLoadFailure }));
vi.mock('#lib/components/settings/settings-anchor.ts', () => {
	throw new Error('chunk failed');
});

const { currentAnchorId } = await import('../anchor-id.ts');
const SettingsSearchResults = (await import('../SettingsSearchResults.svelte')).default;

afterEach(() => {
	cleanup();
	history.replaceState(null, '', '/');
});

describe('currentAnchorId', () => {
	test.each([
		['/settings#currency', 'currency'],
		['/settings#s%C3%A9curit%C3%A9', 'sécurité'],
		['/settings#%', '%'],
		['/settings', '']
	])('%s reads as "%s"', (url, id) => {
		history.replaceState(null, '', url);
		expect(currentAnchorId()).toBe(id);
	});
});

describe('SettingsSearchResults', () => {
	test('when moving to the setting the page is at fails to load, it says so in the log', async () => {
		history.replaceState(null, '', '/settings/display#currency');
		let onkeydown: ((event: KeyboardEvent) => void) | undefined;
		render(SettingsSearchResults, {
			props: {
				uid: 's',
				query: 'currency',
				beforeOpen: async () => {},
				get onkeydown() {
					return onkeydown;
				},
				set onkeydown(handler) {
					onkeydown = handler;
				}
			}
		});
		expect(await screen.findByRole('option', { name: /Currency/ })).toBeInTheDocument();
		const input = document.createElement('input');
		document.body.append(input);
		input.addEventListener('keydown', event => onkeydown?.(event));
		await fireEvent.keyDown(input, { key: 'Enter' });
		await vi.waitFor(() =>
			expect(logLoadFailure).toHaveBeenCalledWith(expect.any(Error), "Couldn't move to the setting")
		);
		expect(goto).toHaveBeenCalledWith('/settings/display#currency');
		input.remove();
	});
});
