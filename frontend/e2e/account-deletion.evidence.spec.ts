import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import type { AccountDeletionPreview } from '#lib/services/auth-api.ts';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import {
	BACKEND_ERROR_CODES,
	E2E_USER,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	fulfillError,
	mockApi
} from './support/mock-api';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const SHARED_CIVIC = { id: VEHICLE_CIVIC.id, name: '2019 Honda Civic', people: 2 };
const PURGED_AT = '2024-04-01T12:00:00.000Z';
const DUE_AT = Math.floor(Date.UTC(2026, 0, 8, 12) / 1000);

function preview(shared: (typeof SHARED_CIVIC)[]): AccountDeletionPreview {
	return {
		graceDays: 7,
		sharedVehicles: shared,
		sharedVehicleCount: shared.length,
		dueAt: null,
		removes: { vehicles: 2, expenses: 148, photos: 12, trips: 9, insurancePolicies: 1 }
	};
}

function expense(
	id: string,
	description: string,
	extra: Partial<BackendExpenseResponse> = {}
): BackendExpenseResponse {
	return {
		id,
		vehicleId: VEHICLE_CAMRY.id,
		userId: E2E_USER.id,
		category: 'maintenance',
		expenseAmount: 40,
		date: '2024-03-12T12:00:00.000Z',
		description,
		tags: [],
		createdAt: '2024-03-12T12:00:00.000Z',
		updatedAt: '2024-03-12T12:00:00.000Z',
		...extra
	};
}

const ATTRIBUTED_EXPENSES = [
	expense('marked', 'Brake pads', { createdByDeletedAt: PURGED_AT }),
	expense('normal', 'Wiper blades'),
	expense('split-a', 'Shared tyres', {
		groupId: 'g-marked',
		groupTotal: 80,
		splitMethod: 'even',
		createdByDeletedAt: PURGED_AT
	}),
	expense('split-b', 'Shared tyres', {
		vehicleId: VEHICLE_CIVIC.id,
		groupId: 'g-marked',
		groupTotal: 80,
		splitMethod: 'even',
		createdByDeletedAt: PURGED_AT
	})
];

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function mockDeletionServer(page: Page, { failFirstLoad = false } = {}) {
	let shared = [SHARED_CIVIC];
	let scheduled = false;
	let loads = 0;
	const deletedCars: string[] = [];
	const confirmations: unknown[] = [];

	await page.route(
		url => url.pathname === '/api/v1/auth/deletion',
		route => {
			if (route.request().method() === 'POST') {
				confirmations.push(route.request().postDataJSON());
				scheduled = true;
				return fulfillData(route, { requestedAt: DUE_AT - 7 * 86400, dueAt: DUE_AT });
			}
			loads++;
			if (failFirstLoad && loads === 1) return route.abort();
			return fulfillData(route, preview(shared));
		}
	);
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${SHARED_CIVIC.id}`,
		route => {
			if (route.request().method() !== 'DELETE') return route.fallback();
			deletedCars.push(SHARED_CIVIC.id);
			shared = [];
			return fulfillData(route, null);
		}
	);
	await page.route(
		url => url.pathname === '/api/v1/auth/me',
		route =>
			scheduled
				? fulfillError(route, 401, BACKEND_ERROR_CODES.noSession, 'No session found')
				: route.fallback()
	);
	return { deletedCars, confirmations };
}

async function prepare(page: Page, context: BrowserContext, theme: (typeof THEMES)[number]) {
	await page.emulateMedia({ colorScheme: theme });
	await context.addInitScript(mode => localStorage.setItem('vroom-theme-preference', mode), theme);
	await addSessionCookie(context);
}

async function openAt(page: Page, width: number, theme: string, path: string) {
	await page.setViewportSize({ width, height: 900 });
	await page.goto(path);
	const root = page.locator('html');
	if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
	else await expect(root).not.toHaveClass(/\bdark\b/);
}

test.describe('Account deletion', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the three steps, from Settings › Account to signed out, at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page);
				const server = await mockDeletionServer(page);

				await openAt(page, width, theme, '/settings/account');
				const entry = page.getByTestId('profile-delete-account-link');
				await expect(entry).toBeVisible();
				await expect(page.getByText('Coming soon')).toHaveCount(0);
				await capture(page, testInfo, `account-row-${width}-${theme}`);

				await entry.click();
				await expect(page.getByText('Step 1 of 3')).toBeVisible();
				const exportCard = page.getByTestId('delete-account-export');
				await expect(exportCard.getByRole('link', { name: 'Export everything' })).toBeVisible();
				const counts = page.getByTestId('delete-account-counts');
				await expect(counts).toContainText(/Vehicles\s*2/);
				await expect(counts).toContainText(/Expenses\s*148/);
				await expect(counts).toContainText(/Photos\s*12/);
				await expect(counts).toContainText(/Trips\s*9/);
				await expect(counts).toContainText(/Insurance policies\s*1/);
				await capture(page, testInfo, `step-1-counts-${width}-${theme}`);

				await page.getByRole('button', { name: 'Continue' }).click();
				await expect(page.getByText('Step 2 of 3')).toBeVisible();
				await expect(
					page.getByRole('link', { name: `Hand over ${SHARED_CIVIC.name}` })
				).toHaveAttribute('href', `/vehicles/${SHARED_CIVIC.id}?tab=people`);
				await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
				await capture(page, testInfo, `step-2-shared-cars-${width}-${theme}`);

				await page.getByRole('button', { name: `Delete ${SHARED_CIVIC.name}` }).click();
				const dialog = page.getByRole('alertdialog');
				await expect(dialog).toContainText("Cancelling your account deletion won't restore it.");
				await expect(dialog).toContainText('are deleted now');
				await capture(page, testInfo, `step-2-delete-car-confirm-${width}-${theme}`);

				await dialog.getByRole('button', { name: 'Delete car' }).click();
				await expect(page.getByTestId('delete-account-no-shared')).toBeVisible();
				expect(server.deletedCars).toEqual([SHARED_CIVIC.id]);
				await capture(page, testInfo, `step-2-resolved-${width}-${theme}`);

				await page.getByRole('button', { name: 'Continue' }).click();
				await expect(page.getByText('Step 3 of 3')).toBeVisible();
				const submit = page.getByRole('button', { name: 'Delete my account' });
				await expect(submit).toBeDisabled();
				await page.getByLabel('Type DELETE to confirm').fill('DELETE');
				await expect(submit).toBeEnabled();
				await capture(page, testInfo, `step-3-typed-${width}-${theme}`);

				await submit.click();
				await expect(page).toHaveURL(/\/auth/);
				expect(server.confirmations).toEqual([{ confirm: 'DELETE' }]);
				await capture(page, testInfo, `signed-out-${width}-${theme}`);
			});

			test(`a failed load shows a retry in place of the counts at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page);
				await mockDeletionServer(page, { failFirstLoad: true });

				await openAt(page, width, theme, '/settings/account/delete');
				await expect(
					page.getByRole('alert').filter({ hasText: "Couldn't load what gets deleted" })
				).toBeVisible();
				await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
				await capture(page, testInfo, `step-1-load-error-${width}-${theme}`);
			});

			test(`the former member label marks only attributed entries at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page, { expenses: ATTRIBUTED_EXPENSES });

				await openAt(page, width, theme, '/expenses');
				const row = (title: string) => page.getByTestId('expense-row').filter({ hasText: title });
				await expect(row('Brake pads').getByText('Former member')).toBeVisible();
				await expect(row('Shared tyres').getByText('Former member')).toBeVisible();
				await expect(row('Wiper blades')).toBeVisible();
				await expect(row('Wiper blades').getByText('Former member')).toHaveCount(0);
				await capture(page, testInfo, `former-member-label-${width}-${theme}`);
			});
		}
	}
});
