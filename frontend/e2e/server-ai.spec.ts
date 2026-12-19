import { expect, test, type Page } from '@playwright/test';
import { addSessionCookie, fulfillData, mockApi, mockServerAdmin } from './support/mock-api';

const OWN_ASSISTANT = {
	id: 'provider-llm',
	domain: 'llm',
	providerType: 'openai',
	displayName: 'Team assistant',
	status: 'active',
	config: {},
	createdAt: '2024-01-10T12:00:00.000Z',
	updatedAt: '2024-01-10T12:00:00.000Z'
};

async function mockServerAi(page: Page) {
	let ai = {
		allowed: true,
		llmProviderId: OWN_ASSISTANT.id as string | null,
		visionProviderId: null as string | null,
		monthlyCap: 200,
		defaultMonthlyCap: 200
	};
	const changes: unknown[] = [];
	const view = () => ({
		environment: [{ name: 'SERVER_AI', state: 'on' }],
		features: {
			communityStats: { mode: 'local', locked: true },
			communityCollector: { enabled: false, url: null },
			demoGarage: { enabled: false, locked: false }
		},
		privateNetwork: { locked: false, narrowed: false },
		ai
	});
	await page.route('**/api/v1/admin/server-settings', route => fulfillData(route, view()));
	await page.route('**/api/v1/admin/server-settings/ai', route => {
		const change = route.request().postDataJSON() as Partial<typeof ai>;
		changes.push(change);
		ai = { ...ai, ...change };
		return fulfillData(route, view());
	});
	await page.route('**/api/v1/providers?domain=*', route => {
		const domain = new URL(route.request().url()).searchParams.get('domain');
		return fulfillData(route, domain === 'llm' ? [OWN_ASSISTANT] : []);
	});
	return changes;
}

async function mockAccountWithoutProvider(page: Page, used: number) {
	await page.route('**/api/v1/providers*', route => fulfillData(route, []));
	await page.route('**/api/v1/assistant/server-ai', route =>
		fulfillData(route, { llm: true, vision: false, monthlyCap: 200, used })
	);
	await page.route('**/api/v1/assistant/chat', route =>
		route.fulfill({
			status: 429,
			contentType: 'application/json',
			body: JSON.stringify({
				success: false,
				error: {
					code: 'SERVER_AI_LIMIT',
					message: 'Monthly requests used',
					details: { capability: 'ai.llm', monthlyCap: 200 }
				}
			})
		})
	);
	await page.addInitScript(() => localStorage.setItem('vroom.llm.assistant-disclosed', '1'));
}

test('an admin offers their provider to other accounts and sets the monthly cap', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockServerAdmin(page);
	const changes = await mockServerAi(page);

	await page.goto('/admin/settings');
	const card = page.getByTestId('server-ai');
	await expect(card.getByRole('combobox', { name: 'Assistant' })).toHaveText('Team assistant');
	await card.getByLabel('Requests per account each month').fill('150');
	await card.getByRole('button', { name: 'Save' }).click();

	await expect.poll(() => changes).toEqual([{ monthlyCap: 150 }]);
	await expect(card.getByRole('button', { name: 'Save' })).toBeDisabled();
});

test('an account at the cap is told why and pointed at adding its own provider', async ({
	page,
	context
}) => {
	await addSessionCookie(context);
	await mockApi(page);
	await mockAccountWithoutProvider(page, 199);

	await page.goto('/assistant');
	await expect(page.getByTestId('assistant-provider')).toContainText(
		'1 of 200 requests left this month'
	);
	await page.getByRole('textbox', { name: 'Your question' }).fill('How much did I spend?');
	await page.getByRole('button', { name: 'Send message' }).click();

	const limit = page.getByTestId('assistant-limit');
	await expect(limit).toContainText("You've used this month's 200 requests");
	await expect(limit.getByRole('link', { name: 'Add your own provider' })).toHaveAttribute(
		'href',
		'/settings/ai#assistant-providers'
	);
	await expect(page.getByRole('textbox', { name: 'Your question' })).toBeDisabled();
});
