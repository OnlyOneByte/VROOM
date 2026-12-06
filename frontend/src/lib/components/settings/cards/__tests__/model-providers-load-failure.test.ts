import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { describe, expect, test, vi } from 'vitest';
import { appStore } from '#lib/stores/app.svelte.ts';

vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: {
		getProviders: async () => [],
		getCatalog: async () =>
			(await import('#lib/stores/__tests__/provider-catalog-fixtures.ts')).PROVIDER_CATALOG
	}
}));

vi.mock('../ModelProviderDialog.svelte', () => {
	throw new Error('chunk failed to load');
});

const ModelProvidersCard = (await import('../ModelProvidersCard.svelte')).default;

describe('ModelProvidersCard provider form', () => {
	test('a form that fails to load says so instead of doing nothing', async () => {
		appStore.clearNotifications();
		render(ModelProvidersCard, { props: { domain: 'llm' } });

		await fireEvent.click(await screen.findByTestId('llm-add-provider'));

		await waitFor(() =>
			expect(appStore.notifications.map(n => n.message).join(' ')).toContain(
				"Couldn't open the provider form"
			)
		);
		expect(screen.queryByRole('dialog')).toBeNull();
	});
});
