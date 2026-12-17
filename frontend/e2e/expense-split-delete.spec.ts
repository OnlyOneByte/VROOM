import { test, expect, type Page } from '@playwright/test';
import {
	BACKEND_EXPENSES,
	E2E_USER,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';

const GROUP_ID = 'group-detailing';

const share = (id: string, vehicleId: string, expenseAmount: number) => ({
	id,
	vehicleId,
	userId: E2E_USER.id,
	category: 'maintenance',
	expenseAmount,
	date: '2024-03-12T12:00:00.000Z',
	description: 'Shared detailing',
	tags: [],
	groupId: GROUP_ID,
	groupTotal: 250,
	splitMethod: 'absolute',
	canEdit: true,
	canDelete: true,
	createdAt: '2024-03-12T12:00:00.000Z',
	updatedAt: '2024-03-12T12:00:00.000Z'
});

const SPLIT_GROUP = [
	share('expense-split-camry', VEHICLE_CAMRY.id, 150),
	share('expense-split-civic', VEHICLE_CIVIC.id, 100)
];

type Row = { id: string; date: string; expenseAmount: number; groupId?: string };

async function mockServer(page: Page) {
	let rows: Row[] = [...BACKEND_EXPENSES, ...SPLIT_GROUP].map(row => ({
		canEdit: true,
		canDelete: true,
		...row
	}));
	const deletes: string[] = [];
	const listedAfterDelete: number[] = [];
	const isApi = (url: URL, path: string) => url.pathname === `/api/v1${path}`;
	const total = () => Math.round(rows.reduce((sum, row) => sum + row.expenseAmount, 0) * 100) / 100;

	await mockApi(page);
	await page.route(
		url => isApi(url, '/expenses'),
		route => {
			if (route.request().method() !== 'GET') return route.fallback();
			if (deletes.length > 0) listedAfterDelete.push(rows.length);
			return fulfillPage(route, rows);
		}
	);
	await page.route(
		url => isApi(url, '/expenses/monthly-totals'),
		route => fulfillData(route, [{ month: '2024-03', amount: total(), count: rows.length }])
	);
	await page.route(
		url => isApi(url, '/expenses/count'),
		route => fulfillData(route, { expenseCount: rows.length })
	);
	await page.route(
		url => isApi(url, `/expenses/split/${GROUP_ID}`),
		route => {
			if (route.request().method() === 'DELETE') {
				deletes.push(route.request().url());
				rows = rows.filter(row => row.groupId !== GROUP_ID);
				return fulfillData(route, { success: true });
			}
			return fulfillData(route, {
				groupId: GROUP_ID,
				groupTotal: 250,
				splitMethod: 'absolute',
				siblings: SPLIT_GROUP
			});
		}
	);
	await page.route(
		url => /^\/api\/v1\/expenses\/[^/]+$/.test(url.pathname),
		route => {
			if (route.request().method() === 'DELETE') deletes.push(route.request().url());
			return route.fallback();
		}
	);
	return { deletes, listedAfterDelete };
}

test.describe('Deleting a split expense', () => {
	test.use({ viewport: { width: 1280, height: 900 } });

	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('removes every share in one DELETE and the month total drops by the whole split', async ({
		page
	}) => {
		const { deletes, listedAfterDelete } = await mockServer(page);
		await page.goto('/expenses');

		const march = page.getByRole('heading', { name: /March 2024/ });
		await expect(march).toContainText('$385.49');
		const splitRow = page.getByTestId('expense-row').filter({ hasText: 'Shared detailing' });
		await expect(splitRow).toHaveCount(1);

		await splitRow.getByRole('button', { name: /Shared detailing/ }).click();
		await expect(page.getByText('$150.00').filter({ visible: true })).toBeVisible();
		await expect(page.getByText('$100.00').filter({ visible: true })).toBeVisible();
		await page.getByRole('button', { name: 'Delete', exact: true }).click();

		const dialog = page.getByRole('alertdialog', { name: 'Delete expense?' });
		await expect(dialog).toContainText('$250.00');
		await expect(dialog).toContainText("every vehicle's share is deleted");
		await dialog.getByRole('button', { name: 'Delete', exact: true }).click();

		await expect(splitRow).toHaveCount(0);
		expect(deletes).toEqual([]);
		await expect(page.getByText('Shared detailing')).toHaveCount(0);
		await expect(march).toContainText('$135.49');

		await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
		await expect
			.poll(() => deletes)
			.toEqual([expect.stringMatching(new RegExp(`/api/v1/expenses/split/${GROUP_ID}$`))]);
		await expect.poll(() => listedAfterDelete).toContain(2);
		await expect(splitRow).toHaveCount(0);
		await expect(march).toContainText('$135.49');
		await expect(page.getByTestId('expense-row')).toHaveCount(2);
		expect(deletes).toHaveLength(1);
	});

	test('Undo brings back the split row and the month total, and no DELETE is ever sent', async ({
		page
	}) => {
		const { deletes } = await mockServer(page);
		await page.goto('/expenses');

		const march = page.getByRole('heading', { name: /March 2024/ });
		await expect(march).toContainText('$385.49');
		const splitRow = page.getByTestId('expense-row').filter({ hasText: 'Shared detailing' });
		await splitRow.getByRole('button', { name: /Shared detailing/ }).click();
		await page.getByRole('button', { name: 'Delete', exact: true }).click();
		await page
			.getByRole('alertdialog', { name: 'Delete expense?' })
			.getByRole('button', { name: 'Delete', exact: true })
			.click();

		await expect(splitRow).toHaveCount(0);
		await expect(march).toContainText('$135.49');
		await page.getByRole('button', { name: 'Undo' }).click();

		await expect(splitRow).toHaveCount(1);
		await expect(march).toContainText('$385.49');

		await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
		await page.evaluate(() => fetch('/api/v1/sync/status'));
		await expect(splitRow).toHaveCount(1);
		await expect(march).toContainText('$385.49');
		expect(deletes).toEqual([]);
	});
});
