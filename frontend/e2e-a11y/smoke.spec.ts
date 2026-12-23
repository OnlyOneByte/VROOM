import { expect, test, type Page } from '@playwright/test';
import type { BackendExpenseResponse, Vehicle } from '#lib/types/index.ts';
import {
	AUTH_ME,
	BACKEND_EXPENSES,
	POLICY_EXPIRED,
	SETTINGS,
	VEHICLE_CAMRY,
	dataEnvelope,
	errorEnvelope,
	pageEnvelope
} from '../e2e/support/mock-api';
import { API, apiData, enterDemoGarage } from './demo-garage';

const kindOf = (value: unknown) =>
	value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

function shapeMismatches(path: string, mocked: unknown, real: unknown): string[] {
	if (mocked === null || mocked === undefined || real === null) return [];
	if (kindOf(mocked) !== kindOf(real)) {
		return [`${path}: the mock sends ${kindOf(mocked)}, the backend ${kindOf(real)}`];
	}
	if (Array.isArray(mocked) && Array.isArray(real)) {
		if (mocked.length === 0) return [];
		if (real.length === 0) return [`${path}: the backend sent an empty list to compare with`];
		return shapeMismatches(`${path}[0]`, mocked[0], real[0]);
	}
	if (kindOf(mocked) !== 'object') return [];
	const sent = real as Record<string, unknown>;
	return Object.entries(mocked as Record<string, unknown>).flatMap(([key, value]) =>
		key in sent
			? shapeMismatches(`${path}.${key}`, value, sent[key])
			: [`${path}.${key}: the backend never sends it`]
	);
}

async function rawJson(page: Page, path: string): Promise<unknown> {
	return (await page.request.get(`${API}/api/v1${path}`)).json();
}

const displayName = (vehicle: Vehicle) =>
	vehicle.nickname || `${vehicle.year} ${vehicle.make} ${vehicle.model}`;

const editableExpense = (expenses: BackendExpenseResponse[]) =>
	expenses.find(e => e.category !== 'fuel' && e.description && !e.groupId && !e.sourceType);

test.describe('Real-backend smoke', () => {
	test('signed out, a protected page sends you to sign-in', async ({ page }) => {
		await page.goto('/dashboard');
		await page.waitForURL(url => url.pathname === '/auth');
	});

	test('the demo garage opens on the dashboard, marked as the demo', async ({ page }) => {
		await enterDemoGarage(page);
		await expect(page.getByTestId('demo-banner')).toBeVisible();
		await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
	});

	test('the garage lists every car the API returns, and picking one opens it', async ({ page }) => {
		await enterDemoGarage(page);
		const vehicles = (await apiData<Vehicle[]>(page, '/vehicles')).filter(v => !v.archivedAt);
		expect(vehicles.length, 'the demo garage has cars').toBeGreaterThan(0);

		await page.goto('/vehicles');
		const main = page.getByRole('main');
		await expect(main.getByTestId('garage-row')).toHaveCount(vehicles.length);
		for (const vehicle of vehicles) {
			await expect(
				main.getByRole('link', { name: displayName(vehicle), exact: true })
			).toHaveAttribute('href', `/vehicles/${vehicle.id}`);
		}

		const [picked] = vehicles;
		if (!picked) throw new Error('The demo garage has no car');
		await main.getByRole('link', { name: displayName(picked), exact: true }).click();
		await expect(page).toHaveURL(new RegExp(`/vehicles/${picked.id}$`));
		await expect(page.getByRole('heading', { level: 1 })).toContainText(displayName(picked));
	});

	test("an expense from the API is on the list, and its edit form shows the backend's amount", async ({
		page
	}) => {
		await enterDemoGarage(page);
		const expense = editableExpense(
			await apiData<BackendExpenseResponse[]>(page, '/expenses?limit=50')
		);
		if (!expense?.description) throw new Error('The demo garage has no plain expense to open');

		await page.goto('/expenses');
		await page.getByRole('textbox', { name: /^Search expenses/i }).fill(expense.description);
		await expect(
			page.getByTestId('expense-row').filter({ hasText: expense.description }).first()
		).toBeVisible();

		await page.goto(`/expenses/${expense.id}/edit`);
		const amount = page.getByLabel('Amount *');
		await expect.poll(async () => Number(await amount.inputValue())).toBe(expense.expenseAmount);
		await expect(page.getByText('Saving is off in the demo garage.').first()).toBeVisible();
	});

	test("the E2E mock's fixtures and envelopes have the real backend's shape", async ({ page }) => {
		await enterDemoGarage(page);
		const [expense] = await apiData<BackendExpenseResponse[]>(page, '/expenses?limit=50');
		if (!expense) throw new Error('The demo garage has no expenses');

		const refused = await page.request.put(`${API}/api/v1/expenses/${expense.id}`, {
			data: { description: 'Smoke test edit' }
		});
		expect(refused.status(), 'the demo garage refuses a write').toBe(403);
		const refusal = (await refused.json()) as { error?: { code?: string } };
		expect(refusal.error?.code).toBe('DEMO_READ_ONLY');

		const mismatches = [
			...shapeMismatches('/auth/me', dataEnvelope(AUTH_ME), await rawJson(page, '/auth/me')),
			...shapeMismatches(
				'/vehicles',
				dataEnvelope([VEHICLE_CAMRY]),
				await rawJson(page, '/vehicles')
			),
			...shapeMismatches(
				'/expenses',
				pageEnvelope([BACKEND_EXPENSES[0]]),
				await rawJson(page, '/expenses?limit=50')
			),
			...shapeMismatches('/settings', dataEnvelope(SETTINGS), await rawJson(page, '/settings')),
			...shapeMismatches(
				'/insurance',
				dataEnvelope([POLICY_EXPIRED]),
				await rawJson(page, '/insurance')
			),
			...shapeMismatches(`PUT /expenses/:id`, errorEnvelope('refused'), refusal)
		];
		expect(mismatches).toEqual([]);

		const reread = await apiData<BackendExpenseResponse>(page, `/expenses/${expense.id}`);
		expect(reread.description ?? null).toBe(expense.description ?? null);
		expect(reread.updatedAt).toBe(expense.updatedAt);
	});

	test('leaving the demo signs out', async ({ page }) => {
		await enterDemoGarage(page);
		await page.getByTestId('demo-banner').getByRole('button', { name: 'Leave the demo' }).click();
		await page.waitForURL(url => url.pathname === '/');
		await expect(page.getByRole('button', { name: 'See a demo garage' })).toBeVisible();

		await page.goto('/dashboard');
		await page.waitForURL(url => url.pathname === '/auth');
	});
});
