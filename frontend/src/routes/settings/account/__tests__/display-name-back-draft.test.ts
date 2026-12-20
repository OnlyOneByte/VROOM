import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { User } from '#lib/types/index.ts';

type Snapshot = { id: string; capture: () => string | null; restore: (key: string | null) => void };

const { nav, page, authApi } = vi.hoisted(() => ({
	nav: { snapshots: [] as Snapshot[] },
	page: { url: new URL('https://app.example/settings/account') },
	authApi: {
		getLinkedAccounts: vi.fn(async () => []),
		getProviders: vi.fn(async () => []),
		getSessions: vi.fn(async () => []),
		getAccountEvents: vi.fn(async () => []),
		updateProfile: vi.fn()
	}
}));

vi.mock('$app/navigation', () => ({
	beforeNavigate: () => {},
	afterNavigate: () => {},
	goto: vi.fn(),
	snapshot: (options: Snapshot) => nav.snapshots.push(options)
}));
vi.mock('$app/state', () => ({ page }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/services/auth-api.ts', () => ({ authApi }));
vi.mock('#lib/services/api-client.ts', () => ({
	apiClient: { get: vi.fn() },
	getApiBaseUrl: () => 'https://api.example/api/v1',
	onSessionExpired: vi.fn(),
	setReadCacheOwner: vi.fn()
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showError: vi.fn(), showSuccess: vi.fn(), reset: vi.fn() }
}));

const { authStore } = await import('#lib/stores/auth.svelte.ts');
const AccountPage = (await import('../+page.svelte')).default;

const USER: User = {
	id: 'u1',
	email: 'ada@example.com',
	displayName: 'Ada Lovelace',
	createdAt: '2024-03-15T12:00:00.000Z',
	updatedAt: '2024-03-15T12:00:00.000Z'
};

function draftSnapshot(): Snapshot {
	const found = nav.snapshots.find(s => s.id === 'account-display-name');
	if (!found) throw new Error('no display-name snapshot');
	return found;
}

async function typeNewName(name: string) {
	await fireEvent.click(await screen.findByRole('button', { name: 'Edit display name' }));
	await fireEvent.input(screen.getByRole('textbox', { name: 'Display name' }), {
		target: { value: name }
	});
}

async function backToFreshPage(key: string | null) {
	cleanup();
	nav.snapshots = [];
	render(AccountPage);
	draftSnapshot().restore(key);
	return screen.findByRole('textbox', { name: 'Display name' }).catch(() => null);
}

beforeEach(() => {
	nav.snapshots = [];
	sessionStorage.clear();
	authStore.setUser({ ...USER });
});

afterEach(() => {
	cleanup();
	authStore.clearUser();
});

describe('Display name on Back', () => {
	test('a name being typed comes back in the open editor', async () => {
		render(AccountPage);
		await typeNewName('Ada King');
		const key = draftSnapshot().capture();
		const box = await backToFreshPage(key);
		expect(box).toHaveValue('Ada King');
	});

	test('nothing is kept when the editor is closed or unchanged', async () => {
		render(AccountPage);
		expect(draftSnapshot().capture()).toBeNull();
		await fireEvent.click(await screen.findByRole('button', { name: 'Edit display name' }));
		expect(draftSnapshot().capture()).toBeNull();
	});

	test('a draft is dropped when the saved name changed since it was typed', async () => {
		render(AccountPage);
		await typeNewName('Ada King');
		const key = draftSnapshot().capture();
		authStore.setUser({ ...USER, displayName: 'Countess Lovelace' });
		const box = await backToFreshPage(key);
		expect(box).toBeNull();
		expect(screen.getByRole('button', { name: 'Edit display name' })).toBeInTheDocument();
	});
});
