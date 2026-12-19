import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: () => Promise.resolve([{ id: 'p1' }]) }
}));
vi.mock('#lib/services/assistant-api.ts', () => ({
	assistantApi: {
		sendMessage: vi.fn(),
		serverAi: () => Promise.resolve({ llm: false, vision: false, monthlyCap: 200, used: 0 })
	}
}));

const Page = (await import('../+page.svelte')).default;

beforeEach(() => localStorage.removeItem('vroom.llm.assistant-disclosed'));
afterEach(cleanup);

describe('assistant disclosure', () => {
	test("says shared-car data goes to the asker's own provider, never the owner's", async () => {
		render(Page);
		const box = await screen.findByPlaceholderText('Ask about your vehicles and costs…');
		await fireEvent.input(box, { target: { value: 'How much did I spend?' } });
		await fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

		const dialog = await screen.findByRole('alertdialog');
		expect(dialog).toHaveTextContent(
			'Questions about a car shared with you are off until its owner allows them for you',
			{ normalizeWhitespace: true }
		);
		expect(dialog).toHaveTextContent("goes to your provider, never the owner's", {
			normalizeWhitespace: true
		});
	});
});
