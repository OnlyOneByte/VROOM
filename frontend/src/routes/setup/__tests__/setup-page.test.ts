import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SignupMode, SignupSettings } from '#lib/services/signup-api.ts';
import type { User } from '#lib/types/user.ts';

const api = vi.hoisted(() => ({
	getSettings: vi.fn<() => Promise<SignupSettings>>(),
	completeSetup: vi.fn<(mode: SignupMode) => Promise<SignupSettings>>()
}));
vi.mock('#lib/services/signup-api.ts', () => ({ signupApi: api }));
vi.mock('#lib/services/api-client.ts', () => ({
	apiClient: {
		post: (_path: string, body: { mode: SignupMode }) => api.completeSetup(body.mode)
	}
}));
const goto = vi.hoisted(() => vi.fn());
vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const showError = vi.fn();
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore: { showError } }));
vi.mock('#lib/stores/auth.svelte.ts', async () => ({
	authStore: (await import('./auth-double.svelte.ts')).authDouble
}));
const { authDouble: auth } = await import('./auth-double.svelte.ts');
const { ApiError } = await import('#lib/utils/error-handling.ts');

const SetupPage = (await import('../+page.svelte')).default;

const SETTINGS: SignupSettings = {
	mode: 'invite',
	modeLocked: false,
	allowedDomains: [],
	domainsLocked: false
};
const ADMIN: User = {
	id: 'u1',
	email: 'alex@example.com',
	displayName: 'Alex',
	createdAt: '',
	updatedAt: '',
	setupPending: true
};

beforeEach(() => {
	vi.clearAllMocks();
	auth.user = { ...ADMIN };
	api.getSettings.mockResolvedValue(SETTINGS);
	api.completeSetup.mockImplementation(async mode => ({ ...SETTINGS, mode }));
});
afterEach(cleanup);

describe('First-run setup page', () => {
	test('offers the four modes with Invite only chosen, and the recovery command', async () => {
		render(SetupPage);
		expect(await screen.findByRole('radio', { name: /Invite only/ })).toBeChecked();
		for (const name of [/Approval/, /^Open/, /Just me/]) {
			expect(screen.getByRole('radio', { name })).not.toBeChecked();
		}
		expect(screen.getByRole('heading', { level: 1, name: 'You’re the admin' })).toBeVisible();
		expect(screen.getByText('bun run admin:recover --email alex@example.com')).toBeVisible();
	});

	test('the chosen mode is saved, setup is marked done and the garage opens', async () => {
		render(SetupPage);
		await fireEvent.click(await screen.findByRole('radio', { name: /Approval/ }));
		await fireEvent.click(screen.getByRole('button', { name: 'Continue to my garage' }));

		await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard', { replaceState: true }));
		expect(api.completeSetup).toHaveBeenCalledWith('approval');
		expect(auth.user?.setupPending).toBe(false);
	});

	test('a server someone already set up sends them on instead of refusing', async () => {
		api.completeSetup.mockRejectedValue(new ApiError('This server is already set up', 409));
		render(SetupPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Continue to my garage' }));

		await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard', { replaceState: true }));
		expect(showError).not.toHaveBeenCalled();
		expect(auth.user?.setupPending).toBe(false);
	});

	test('leaves as soon as the server says setup is already done', async () => {
		render(SetupPage);
		await screen.findByRole('radio', { name: /Invite only/ });
		expect(goto).not.toHaveBeenCalled();

		auth.user = { ...ADMIN, setupPending: false };

		await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard', { replaceState: true }));
	});

	test('a mode set on the server is shown, locked, and kept', async () => {
		api.getSettings.mockResolvedValue({ ...SETTINGS, mode: 'closed', modeLocked: true });
		render(SetupPage);

		expect(await screen.findByRole('radio', { name: /Just me/ })).toBeChecked();
		expect(screen.getByRole('radio', { name: /Invite only/ })).toBeDisabled();
		expect(screen.getByTestId('setup-mode-locked')).toHaveTextContent('SIGNUP_MODE');
		await fireEvent.click(screen.getByRole('button', { name: 'Continue to my garage' }));
		await waitFor(() => expect(api.completeSetup).toHaveBeenCalledWith('closed'));
	});

	test('a failed save says why and stays on the page', async () => {
		api.completeSetup.mockRejectedValue(new Error('This server is already set up'));
		render(SetupPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Continue to my garage' }));

		await waitFor(() => expect(showError).toHaveBeenCalled());
		expect(showError.mock.calls[0]?.[0]).toContain("Couldn't finish setting up.");
		expect(goto).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Continue to my garage' })).toBeEnabled();
	});

	test('a failed load offers a retry', async () => {
		api.getSettings.mockRejectedValueOnce(new Error('offline'));
		render(SetupPage);
		await fireEvent.click(await screen.findByRole('button', { name: /Retry|Try again/ }));
		expect(await screen.findByRole('radio', { name: /Invite only/ })).toBeVisible();
	});

	test('someone with nothing to set up goes straight to the garage', async () => {
		auth.user = { ...ADMIN, setupPending: false };
		render(SetupPage);
		await waitFor(() => expect(goto).toHaveBeenCalledWith('/dashboard', { replaceState: true }));
		expect(api.getSettings).not.toHaveBeenCalled();
	});
});
