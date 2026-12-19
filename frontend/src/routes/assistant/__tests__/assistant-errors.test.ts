import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import {
	ApiError,
	SERVER_FAILURE_MESSAGE,
	UNEXPECTED_FAILURE_MESSAGE
} from '#lib/utils/error-handling.ts';

vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const NOTHING_OFFERED = { llm: false, vision: false, monthlyCap: 200, used: 0 };
const { getProviders, sendMessage, serverAi } = vi.hoisted(() => ({
	getProviders: vi.fn<(domain?: string) => Promise<unknown[]>>(),
	sendMessage: vi.fn<(text: string, history: unknown[]) => Promise<unknown>>(),
	serverAi: vi.fn<() => Promise<unknown>>()
}));
vi.mock('#lib/services/provider-api.ts', () => ({
	providerApi: { getProviders: (domain?: string) => getProviders(domain) }
}));
vi.mock('#lib/services/assistant-api.ts', () => ({
	assistantApi: {
		sendMessage: (text: string, history: unknown[]) => sendMessage(text, history),
		serverAi: () => serverAi()
	}
}));

const Page = (await import('../+page.svelte')).default;

async function ask(text: string) {
	render(Page);
	const box = await screen.findByPlaceholderText('Ask about your vehicles and costs…');
	await fireEvent.input(box, { target: { value: text } });
	await fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
}

beforeEach(() => {
	getProviders.mockReset().mockResolvedValue([{ id: 'p1' }]);
	sendMessage.mockReset();
	serverAi.mockReset().mockResolvedValue(NOTHING_OFFERED);
	localStorage.setItem('vroom.llm.assistant-disclosed', '1');
});

afterEach(() => {
	cleanup();
	document.body.replaceChildren();
	localStorage.clear();
});

describe('assistant page errors', () => {
	test('a server failure while checking providers is a plain sentence, not the raw text', async () => {
		getProviders.mockRejectedValue(new ApiError('SQLITE_BUSY: database is locked', 500));
		render(Page);

		expect(await screen.findByText("Couldn't load the assistant")).toBeInTheDocument();
		expect(screen.getByText(SERVER_FAILURE_MESSAGE)).toBeInTheDocument();
		expect(screen.queryByText(/SQLITE_BUSY/)).toBeNull();
	});

	test('announces the assistant while it loads', async () => {
		getProviders.mockReturnValue(new Promise(() => {}));
		render(Page);

		expect(screen.getByRole('status')).toHaveTextContent('Loading the assistant');
	});

	test('Retry after a failed load opens the chat and puts focus in the question box', async () => {
		getProviders
			.mockRejectedValueOnce(new ApiError('Network error', 0))
			.mockResolvedValueOnce([{ id: 'p1' }]);
		render(Page);

		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

		const box = await screen.findByRole('textbox', { name: 'Your question' });
		await waitFor(() => expect(box).toHaveFocus());
	});

	test('a Retry that fails again keeps focus on the new Retry', async () => {
		getProviders.mockRejectedValue(new ApiError('Network error', 0));
		render(Page);

		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

		await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
	});

	test('a Retry that finds no provider moves focus to the page title', async () => {
		getProviders.mockRejectedValueOnce(new ApiError('Network error', 0)).mockResolvedValueOnce([]);
		render(Page, { target: document.body.appendChild(document.createElement('main')) });

		await fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

		expect(await screen.findByText('No assistant provider connected')).toBeInTheDocument();
		await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
	});

	test('a failed send is announced, and Retry sends the same question again', async () => {
		sendMessage
			.mockRejectedValueOnce(
				new ApiError(
					'The assistant provider could not be reached. Try again.',
					502,
					undefined,
					'AppError'
				)
			)
			.mockResolvedValueOnce({ reply: 'You spent $120.', toolsUsed: [] });
		await ask('How much did I spend?');

		expect(await screen.findByRole('alert')).toHaveTextContent(
			'The assistant provider could not be reached.'
		);
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		expect(await screen.findByText('You spent $120.')).toBeInTheDocument();
		expect(screen.queryByRole('alert')).toBeNull();
		expect(sendMessage).toHaveBeenLastCalledWith('How much did I spend?', []);
	});

	test.each([
		[502, "The AI provider didn't accept its key. Check it in Settings, then try again."],
		[503, 'The AI provider is limiting requests right now. Try again in a few minutes.']
	])('a provider failure (%i) shows what the server says went wrong', async (status, message) => {
		sendMessage.mockRejectedValue(new ApiError(message, status, undefined, 'AppError'));
		await ask('How much did I spend?');

		expect(await screen.findByText(message)).toBeInTheDocument();
	});

	test.each([
		[
			502,
			"The AI provider couldn't be reached. Check the key and model in Settings, then try again."
		],
		[503, SERVER_FAILURE_MESSAGE]
	])(
		'a proxy error page (%i) shows a readable sentence, not the status',
		async (status, message) => {
			sendMessage.mockRejectedValue(new ApiError(`Request failed with status ${status}`, status));
			await ask('How much did I spend?');

			expect(await screen.findByText(message)).toBeInTheDocument();
			expect(screen.queryByText(/Request failed with status/)).toBeNull();
		}
	);

	test("a missing provider shows the server's reason", async () => {
		sendMessage.mockRejectedValue(
			new ApiError(
				'No assistant (LLM) provider is configured. Add one in Settings to use the assistant.',
				400
			)
		);
		await ask('How much did I spend?');

		expect(
			await screen.findByText(
				'No assistant (LLM) provider is configured. Add one in Settings to use the assistant.'
			)
		).toBeInTheDocument();
	});

	test('a NO_PROVIDER answer switches the page to the connect-a-provider prompt', async () => {
		sendMessage.mockRejectedValue(
			new ApiError(
				'No assistant (LLM) provider is configured.',
				400,
				{ capability: 'ai.llm' },
				'NO_PROVIDER'
			)
		);
		await ask('How much did I spend?');

		expect(await screen.findByText('No assistant provider connected')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'Set up the assistant' })).toHaveAttribute(
			'href',
			'/settings/ai#assistant-providers'
		);
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('a message the server rejects as too long is not reported as a missing provider', async () => {
		sendMessage.mockRejectedValue(
			new ApiError('Invalid request data', 400, {
				issues: [
					{ path: ['message'], message: 'Too big: expected string to have <=2000 characters' }
				]
			})
		);
		await ask('How much did I spend?');

		expect(await screen.findByText('Check the message, then try again.')).toBeInTheDocument();
		expect(screen.queryByText(/provider/)).toBeNull();
	});

	test.each([
		[new ApiError('TypeError: cannot read properties of undefined', 500), SERVER_FAILURE_MESSAGE],
		['boom', UNEXPECTED_FAILURE_MESSAGE]
	])('any other send failure falls back to the shared sentence (%s)', async (error, message) => {
		sendMessage.mockRejectedValue(error);
		await ask('How much did I spend?');

		expect(await screen.findByText(message)).toBeInTheDocument();
		expect(screen.queryByText(/TypeError/)).toBeNull();
	});
});

describe("assistant page on the server's provider", () => {
	const OFFERED = { llm: true, vision: false, monthlyCap: 200, used: 198 };

	test('an account without a provider uses the server one and sees what is left', async () => {
		getProviders.mockResolvedValue([]);
		serverAi.mockResolvedValue(OFFERED);
		sendMessage.mockResolvedValue({ reply: 'You spent $120.', toolsUsed: [] });
		await ask('How much did I spend?');

		expect(await screen.findByText('You spent $120.')).toBeInTheDocument();
		expect(screen.getByTestId('assistant-provider')).toHaveTextContent(
			'1 of 200 requests left this month'
		);
		expect(screen.getByRole('link', { name: 'Add your own' })).toBeInTheDocument();
	});

	test('reaching the cap explains it, offers adding a key, and stops sending', async () => {
		getProviders.mockResolvedValue([]);
		serverAi.mockResolvedValue(OFFERED);
		sendMessage.mockRejectedValue(
			new ApiError('Cap reached', 429, { capability: 'ai.llm' }, 'SERVER_AI_LIMIT')
		);
		await ask('How much did I spend?');

		expect(await screen.findByTestId('assistant-limit')).toHaveTextContent(
			"You've used this month's 200 requests on this server's AI provider."
		);
		expect(screen.getByRole('link', { name: 'Add your own provider' })).toBeInTheDocument();
		expect(screen.getByRole('textbox', { name: 'Your question' })).toBeDisabled();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('an account already at the cap sees the message on load', async () => {
		getProviders.mockResolvedValue([]);
		serverAi.mockResolvedValue({ ...OFFERED, used: 200 });
		render(Page);

		expect(await screen.findByTestId('assistant-limit')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
	});

	test("an account's own provider hides the server line", async () => {
		serverAi.mockResolvedValue(OFFERED);
		render(Page);

		await screen.findByPlaceholderText('Ask about your vehicles and costs…');
		expect(screen.queryByTestId('assistant-provider')).toBeNull();
	});
});
