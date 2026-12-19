import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ServerAiSettings } from '#lib/services/admin-api.ts';

const changeServerAi = vi.hoisted(() => vi.fn());
const getProviders = vi.hoisted(() => vi.fn<(domain?: string) => Promise<unknown[]>>());
vi.mock('#lib/services/admin-api.ts', () => ({ adminApi: { changeServerAi } }));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: (domain?: string) => getProviders(domain) }
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
const showSuccess = vi.fn();
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { showSuccess, showError: vi.fn(), addNotification: vi.fn() }
}));

const ServerAiCard = (await import('#lib/components/admin/ServerAiCard.svelte')).default;

const AI: ServerAiSettings = {
	allowed: true,
	llmProviderId: 'p-llm',
	visionProviderId: null,
	monthlyCap: 200,
	defaultMonthlyCap: 200
};
const OWN_LLM = { id: 'p-llm', displayName: 'My assistant', domain: 'llm', status: 'active' };

beforeEach(() => {
	vi.clearAllMocks();
	getProviders.mockImplementation(async domain => (domain === 'llm' ? [OWN_LLM] : []));
});
afterEach(cleanup);

describe('Server AI provider card', () => {
	test('saving a new cap sends only the cap and reports back', async () => {
		const onChange = vi.fn();
		changeServerAi.mockResolvedValue({ ai: { ...AI, monthlyCap: 50 } });
		render(ServerAiCard, { ai: AI, canChange: true, onChange });
		expect(await screen.findByText('My assistant')).toBeInTheDocument();
		const save = screen.getByRole('button', { name: 'Save' });
		expect(save).toBeDisabled();
		await fireEvent.input(screen.getByLabelText('Requests per account each month'), {
			target: { value: '50' }
		});
		await fireEvent.click(save);
		await waitFor(() => expect(changeServerAi).toHaveBeenCalledWith({ monthlyCap: 50 }));
		expect(onChange).toHaveBeenCalledWith({ ...AI, monthlyCap: 50 });
		expect(showSuccess).toHaveBeenCalledWith('Server AI provider saved');
	});

	test('a cap out of range says what fits and blocks saving', async () => {
		render(ServerAiCard, { ai: AI, canChange: true, onChange: vi.fn() });
		await fireEvent.input(screen.getByLabelText('Requests per account each month'), {
			target: { value: '0' }
		});
		expect(screen.getByText('Enter a whole number from 1 to 100,000.')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
	});

	test('an admin with no providers is pointed at adding one', async () => {
		getProviders.mockResolvedValue([]);
		render(ServerAiCard, {
			ai: { ...AI, llmProviderId: null },
			canChange: true,
			onChange: vi.fn()
		});
		expect(await screen.findByTestId('server-ai-none')).toHaveTextContent(
			"You haven't added an AI provider yet."
		);
		expect(screen.getByRole('link', { name: 'Add one' })).toBeInTheDocument();
	});

	test('a provider owned by someone else is named generically', async () => {
		getProviders.mockResolvedValue([]);
		render(ServerAiCard, { ai: AI, canChange: true, onChange: vi.fn() });
		expect(await screen.findByText("Another admin's provider")).toBeInTheDocument();
	});

	test('the environment lock hides the controls', () => {
		render(ServerAiCard, { ai: { ...AI, allowed: false }, canChange: true, onChange: vi.fn() });
		expect(screen.getByText('Turned off by SERVER_AI on the server.')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
		expect(getProviders).not.toHaveBeenCalled();
	});

	test('a role that can only read sees a summary', () => {
		render(ServerAiCard, { ai: AI, canChange: false, onChange: vi.fn() });
		expect(screen.getByText('200 requests per account')).toBeInTheDocument();
		expect(
			screen.getByText('Your role can see this setting but not change it.')
		).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
		expect(getProviders).not.toHaveBeenCalled();
	});
});
