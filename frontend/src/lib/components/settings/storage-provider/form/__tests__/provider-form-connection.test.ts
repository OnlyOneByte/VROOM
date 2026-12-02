import { beforeEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/svelte';
import type { UserProviderInfo } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';

vi.mock('$app/navigation', () => ({ goto: vi.fn(() => Promise.resolve()) }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/env', () => ({ browser: true }));
vi.mock('$app/state', () => ({
	page: { url: new URL('http://localhost/settings/providers/new') }
}));

const oauth = vi.hoisted(() => ({ pendingEmail: '', oauthNonce: '' }));
vi.mock('../../use-google-oauth.svelte', () => ({
	useGoogleOAuth: () => ({
		get pendingEmail() {
			return oauth.pendingEmail;
		},
		get oauthNonce() {
			return oauth.oauthNonce;
		},
		startGoogleOAuth: vi.fn(),
		forget: () => {
			oauth.pendingEmail = '';
			oauth.oauthNonce = '';
		},
		handleOAuthReturn: () => Promise.resolve({}),
		restoreFormState: () => null
	})
}));

interface ProviderPayload {
	providerType?: string;
	displayName?: string;
	config?: Record<string, unknown>;
	credentials?: Record<string, unknown>;
	nonce?: string;
}

const createProvider = vi.fn((data: ProviderPayload) =>
	Promise.resolve({ id: 'new-1', ...data } as unknown as UserProviderInfo)
);
const updateProvider = vi.fn((_id: string, _data: ProviderPayload) =>
	Promise.resolve({} as UserProviderInfo)
);
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: {
		getCatalog: async () =>
			(await import('#lib/stores/__tests__/provider-catalog-fixtures.ts')).PROVIDER_CATALOG,
		createProvider: (data: ProviderPayload) => createProvider(data),
		updateProvider: (id: string, data: ProviderPayload) => updateProvider(id, data),
		deleteProvider: vi.fn()
	}
}));
vi.mock('#lib/services/settings-api.ts', () => ({
	settingsApi: {
		getSettings: () => Promise.resolve({ backupConfig: { providers: {} } }),
		updateSettings: () => Promise.resolve({})
	}
}));

const { settingsStore } = await import('#lib/stores/settings.svelte.ts');
const ProviderForm = (await import('../ProviderForm.svelte')).default;

const saveButton = () =>
	screen.getByRole('button', { name: /^(save storage|save changes)$/i }) as HTMLButtonElement;
const type = (label: string, value: string) =>
	fireEvent.input(screen.getByLabelText(label), { target: { value } });

async function startCreate(typeName: RegExp) {
	render(ProviderForm, { props: {} });
	await fireEvent.click(screen.getByRole('button', { name: typeName }));
	await type('Name', 'My Provider');
}

beforeAll(async () => {
	const { providerCatalog } = await import('#lib/stores/provider-catalog.svelte.ts');
	await providerCatalog.ensureLoaded();
});

beforeEach(() => {
	vi.clearAllMocks();
	settingsStore.reset();
	oauth.pendingEmail = '';
	oauth.oauthNonce = '';
});

describe('ProviderForm connection contract', () => {
	test('S3 can be saved only with both keys, and sends them with its endpoint, bucket and region', async () => {
		await startCreate(/S3 \/ B2 \/ R2/);
		await type('Endpoint', 'https://s3.example.com');
		await type('Bucket', 'vroom');
		await type('Region', 'us-east-1');
		await type('Access Key ID', 'AKIA');
		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');

		await type('Secret Access Key', 'secret');
		expect(saveButton()).not.toHaveAttribute('aria-disabled');
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(createProvider).toHaveBeenCalled());

		const sent = createProvider.mock.calls[0]?.[0];
		expect(sent?.credentials).toEqual({ accessKeyId: 'AKIA', secretAccessKey: 'secret' });
		expect(sent?.config).toMatchObject({
			endpoint: 'https://s3.example.com',
			bucket: 'vroom',
			region: 'us-east-1'
		});
		expect(sent?.nonce).toBeUndefined();
	});

	test('a refused S3 field gets its message and the focus after a failed save', async () => {
		createProvider.mockRejectedValueOnce(
			new ApiError('S3 endpoint must use https', 400, {
				issues: [{ path: ['endpoint'], message: 'S3 endpoint must use https' }]
			})
		);
		await startCreate(/S3 \/ B2 \/ R2/);
		await type('Endpoint', 'http://s3.example.com');
		await type('Bucket', 'vroom');
		await type('Region', 'us-east-1');
		await type('Access Key ID', 'AKIA');
		await type('Secret Access Key', 'secret');
		await fireEvent.click(saveButton());
		const endpoint = screen.getByLabelText('Endpoint');
		await vi.waitFor(() => expect(document.activeElement).toBe(endpoint));
		expect(endpoint).toHaveAttribute('aria-invalid', 'true');
		expect(screen.getByText('S3 endpoint must use https')).toBeInTheDocument();
	});

	test('S3 cannot be saved without a region, which the backend requires', async () => {
		await startCreate(/S3 \/ B2 \/ R2/);
		await type('Endpoint', 'https://s3.example.com');
		await type('Bucket', 'vroom');
		await type('Access Key ID', 'AKIA');
		await type('Secret Access Key', 'secret');
		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');

		await type('Region', 'us-east-1');
		expect(saveButton()).not.toHaveAttribute('aria-disabled');
	});

	test('switching from a filled-in S3 form to Drive leaves Save off until Google is connected', async () => {
		await startCreate(/S3 \/ B2 \/ R2/);
		await type('Endpoint', 'https://s3.example.com');
		await type('Bucket', 'vroom');
		await type('Region', 'us-east-1');
		await type('Access Key ID', 'AKIA');
		await type('Secret Access Key', 'secret');
		expect(saveButton()).not.toHaveAttribute('aria-disabled');

		await fireEvent.click(screen.getByRole('button', { name: /Google Drive/ }));
		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
	});

	test('switching between Google types after connecting asks to connect again for the new one', async () => {
		oauth.pendingEmail = 'me@example.com';
		oauth.oauthNonce = '0f8fad5b-d9cb-469f-a165-70867728950e';
		await startCreate(/Google Drive/);
		expect(saveButton()).not.toHaveAttribute('aria-disabled');

		await fireEvent.click(screen.getByRole('button', { name: /Google Photos/ }));
		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
	});

	test('the Google prompt names backups for Drive only, since Google Photos holds photos alone', async () => {
		await startCreate(/Google Drive/);
		expect(
			screen.getByText('Connect your Google account to use Google Drive for photos and backups')
		).toBeInTheDocument();

		await fireEvent.click(screen.getByRole('button', { name: /Google Photos/ }));

		expect(
			screen.getByText('Connect your Google account to use Google Photos for photo storage')
		).toBeInTheDocument();
		expect(screen.queryByText(/for photos and backups/)).toBeNull();
	});

	test('a connected Drive account is saved with the OAuth nonce and no S3 data', async () => {
		oauth.pendingEmail = 'me@example.com';
		oauth.oauthNonce = '0f8fad5b-d9cb-469f-a165-70867728950e';
		await startCreate(/S3 \/ B2 \/ R2/);
		await type('Endpoint', 'https://s3.example.com');
		await fireEvent.click(screen.getByRole('button', { name: /Google Drive/ }));

		expect(saveButton()).not.toHaveAttribute('aria-disabled');
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(createProvider).toHaveBeenCalled());

		const sent = createProvider.mock.calls[0]?.[0];
		expect(sent?.providerType).toBe('google-drive');
		expect(sent?.nonce).toBe(oauth.oauthNonce);
		expect(sent?.credentials).toEqual({});
		expect(sent?.config).not.toHaveProperty('endpoint');
	});

	test('editing S3 with the key fields left blank keeps the stored keys', async () => {
		render(ProviderForm, {
			props: {
				providerId: 's3-1',
				existingProvider: {
					id: 's3-1',
					domain: 'storage',
					providerType: 's3',
					displayName: 'Bucket',
					status: 'active',
					config: { endpoint: 'https://s3.example.com', bucket: 'vroom', region: 'eu-1' },
					createdAt: '2026-01-01T00:00:00.000Z'
				}
			}
		});
		await vi.waitFor(() =>
			expect((screen.getByLabelText('Endpoint') as HTMLInputElement).value).toBe(
				'https://s3.example.com'
			)
		);
		expect(saveButton()).not.toHaveAttribute('aria-disabled');

		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateProvider).toHaveBeenCalled());

		const sent = updateProvider.mock.calls[0]?.[1];
		expect(sent).not.toHaveProperty('credentials');
		expect(sent?.config).toMatchObject({ endpoint: 'https://s3.example.com', region: 'eu-1' });
	});
});

describe('ProviderForm save explains what is missing', () => {
	test('Save storage stays focusable, says what is missing, and saves nothing until the form is complete', async () => {
		render(ProviderForm, { props: {} });
		await fireEvent.click(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/ }));

		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
		expect(saveButton()).toHaveAccessibleDescription('Finish the connection details to save.');
		await fireEvent.click(saveButton());
		expect(createProvider).not.toHaveBeenCalled();

		await type('Endpoint', 'https://s3.example.com');
		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
		expect(saveButton()).toHaveAccessibleDescription('Finish the connection details to save.');
		await fireEvent.click(saveButton());
		await fireEvent.keyDown(saveButton(), { key: 'Enter' });
		expect(createProvider).not.toHaveBeenCalled();
	});
});

describe('ProviderForm name', () => {
	test('a name left empty saves as the name the field suggests', async () => {
		render(ProviderForm, { props: {} });
		await fireEvent.click(screen.getByRole('button', { name: /S3 \/ B2 \/ R2/ }));
		const suggested = (screen.getByLabelText('Name') as HTMLInputElement).placeholder;
		await type('Endpoint', 'https://s3.example.com');
		await type('Bucket', 'vroom');
		await type('Region', 'us-east-1');
		await type('Access Key ID', 'AKIA');
		await type('Secret Access Key', 'secret');

		expect(saveButton()).not.toHaveAttribute('aria-disabled');
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(createProvider).toHaveBeenCalled());
		expect(suggested).toMatch(/^My /);
		expect(createProvider.mock.calls[0]?.[0]?.displayName).toBe(suggested);
	});

	test('clearing the name of a saved storage keeps its stored name', async () => {
		render(ProviderForm, {
			props: {
				providerId: 's3-1',
				existingProvider: {
					id: 's3-1',
					domain: 'storage',
					providerType: 's3',
					displayName: 'Bucket',
					status: 'active',
					config: { endpoint: 'https://s3.example.com', bucket: 'vroom', region: 'eu-1' },
					createdAt: '2026-01-01T00:00:00.000Z'
				}
			}
		});
		await vi.waitFor(() =>
			expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Bucket')
		);
		await type('Name', '   ');
		await fireEvent.click(saveButton());
		await vi.waitFor(() => expect(updateProvider).toHaveBeenCalled());
		expect(updateProvider.mock.calls[0]?.[1]?.displayName).toBe('Bucket');
	});
});

describe('ProviderForm save reason for Google storage', () => {
	test('a named Google Drive storage asks for the Google account, not connection details', async () => {
		await startCreate(/Google Drive/);
		expect(saveButton()).toHaveAttribute('aria-disabled', 'true');
		expect(saveButton()).toHaveAccessibleDescription('Connect your Google account to save.');
	});
});
