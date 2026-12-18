import { test, expect, type Page } from '@playwright/test';
import {
	E2E_USER,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';
import { FINANCED_CAMRY, mockChartData, mockFinancedVehicle } from './support/chart-fixtures';

const FINANCING_ID = FINANCED_CAMRY.financing.id;

const PAID = Array.from({ length: 8 }, (_, i) => ({
	id: `loan-payment-${i + 1}`,
	vehicleId: VEHICLE_CAMRY.id,
	userId: E2E_USER.id,
	category: 'financial',
	expenseAmount: 745.5,
	date: new Date(Date.UTC(2023, i, 15, 12)).toISOString(),
	description: 'Loan payment',
	tags: ['financing'],
	createdAt: '2023-01-01T12:00:00.000Z',
	updatedAt: '2023-01-01T12:00:00.000Z'
}));

async function mockFinanceTab(page: Page) {
	await mockApi(page);
	await mockChartData(page);
	await mockFinancedVehicle(page);
	await page.route(
		url => url.pathname === '/api/v1/expenses' && url.searchParams.get('category') === 'financial',
		route => fulfillPage(route, PAID)
	);
	await page.route(
		url => url.pathname === `/api/v1/financing/${FINANCING_ID}/payments`,
		route =>
			fulfillData(
				route,
				PAID.map((expense, i) => ({
					paymentNumber: i + 1,
					expenseId: expense.id,
					principalAmount: 600,
					interestAmount: 145.5,
					remainingBalance: FINANCED_CAMRY.financing.computedBalance + 600 * (PAID.length - i - 1)
				}))
			)
	);
	const patched: unknown[] = [];
	await page.route(
		url => url.pathname === `/api/v1/financing/${FINANCING_ID}/payment-amount`,
		route => {
			const body = route.request().postDataJSON() as { paymentAmount: number };
			patched.push(body);
			return fulfillData(route, { ...FINANCED_CAMRY.financing, ...body });
		}
	);
	return patched;
}

test.describe('Vehicle Finance tab', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('opens from the tab bar and shows the loan figures and payment history', async ({
		page
	}) => {
		await mockFinanceTab(page);

		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
		await page.getByRole('tab', { name: 'Finance' }).click();
		await expect(page).toHaveURL(/[?&]tab=loan\b/);

		const hero = page.getByRole('region', { name: 'Loan left to pay' });
		await expect(hero.getByText('Loan left to pay · Example Credit Union')).toBeVisible();
		await expect(hero.getByRole('paragraph').filter({ hasText: /^\$18,200$/ })).toBeVisible();
		await expect(hero.getByTestId('loan-sentence')).toContainText('8 of 60 payments made.');
		const split = hero.getByRole('listitem');
		await expect(split.filter({ hasText: 'Principal paid' })).toContainText('$4,800');
		await expect(split.filter({ hasText: 'Interest paid' })).toContainText('$1,164');
		await expect(split.filter({ hasText: 'Left to pay' })).toContainText('$18,200');

		const next = page.getByRole('region', { name: 'Next payment' });
		await expect(next.getByTestId('payment-amount')).toHaveText('$745.50');
		await expect(next.getByText('4.5% APR · 60 months')).toBeVisible();

		const history = page.getByRole('region', { name: 'Payment history' });
		await expect(history.getByText('8 payments recorded')).toBeVisible();
		await expect(history.getByRole('listitem')).toHaveCount(6);
		const latest = history.getByRole('listitem').first();
		await expect(latest.getByTestId('payment-number')).toHaveText('#8');
		await expect(latest).toContainText('$18,200.00 left');
		await expect(history.getByRole('listitem').nth(1)).toContainText('$18,800.00 left');
	});

	test('Show all lists every payment and Show fewer folds them back', async ({ page }) => {
		await mockFinanceTab(page);
		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);

		const history = page.getByRole('region', { name: 'Payment history' });
		const rows = history.getByRole('listitem');
		await expect(rows).toHaveCount(6);

		const toggle = history.getByRole('button', { name: 'Show all 8' });
		await expect(toggle).toHaveAttribute('aria-expanded', 'false');
		await toggle.click();
		await expect(rows).toHaveCount(8);
		await expect(rows.last().getByTestId('payment-number')).toHaveText('#1');

		await history.getByRole('button', { name: 'Show fewer' }).click();
		await expect(rows).toHaveCount(6);
	});

	test('the payment planner saves a new payment amount and the card shows it', async ({ page }) => {
		const patched = await mockFinanceTab(page);
		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);

		const next = page.getByRole('region', { name: 'Next payment' });
		await expect(next.getByTestId('payment-amount')).toHaveText('$745.50');
		await next.getByRole('button', { name: 'Payment planner' }).click();

		const dialog = page.getByRole('dialog', { name: 'Payment planner' });
		const amount = dialog.getByLabel(/^Monthly payment/);
		await expect(amount).toHaveValue('745.50');
		const save = dialog.getByRole('button', { name: 'Save' });
		await expect(save).toBeDisabled();

		await amount.fill('900');
		await expect(dialog.getByText('Time saved')).toBeVisible();
		await expect(save).toBeEnabled();
		await save.click();

		await expect(dialog).toBeHidden();
		expect(patched).toEqual([{ paymentAmount: 900 }]);
		await expect(next.getByTestId('payment-amount')).toHaveText('$900.00');
	});

	test('Record payment opens a new expense filled in for this loan', async ({ page }) => {
		await mockFinanceTab(page);
		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);

		await page
			.getByRole('region', { name: 'Next payment' })
			.getByRole('link', { name: 'Record payment' })
			.click();

		await expect(page).toHaveURL(/\/expenses\/new\?/);
		const params = new URL(page.url()).searchParams;
		expect(params.get('vehicleId')).toBe(VEHICLE_CAMRY.id);
		expect(params.get('category')).toBe('financial');
		expect(params.get('financingId')).toBe(FINANCING_ID);
		expect(params.get('amount')).toBe('745.5');
		await expect(page.getByLabel('Amount *')).toHaveValue('745.5');
	});

	test('saving the recorded payment POSTs an expense linked to this loan', async ({ page }) => {
		await mockFinanceTab(page);
		await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);

		await page
			.getByRole('region', { name: 'Next payment' })
			.getByRole('link', { name: 'Record payment' })
			.click();
		await expect(page.getByLabel('Amount *')).toHaveValue('745.5');
		await expect(page.getByText('Financing payment')).toBeVisible();

		const postRequest = page.waitForRequest(
			request =>
				new URL(request.url()).pathname === '/api/v1/expenses' && request.method() === 'POST'
		);
		await page.getByRole('button', { name: 'Save expense' }).click();

		expect((await postRequest).postDataJSON()).toMatchObject({
			vehicleId: VEHICLE_CAMRY.id,
			category: 'financial',
			expenseAmount: 745.5,
			sourceType: 'financing',
			sourceId: FINANCING_ID
		});
		await expect(page.getByText(/^Saved \$745\.50 for /)).toBeVisible();
	});
});
