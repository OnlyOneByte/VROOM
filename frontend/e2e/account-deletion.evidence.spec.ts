import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
import type { AccountDeletionPreview, SharedVehicleToResolve } from '#lib/services/auth-api.ts';
import type { BackendExpenseResponse, GrantedShare, TransferOverview } from '#lib/types/index.ts';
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

const SHARED_CIVIC: SharedVehicleToResolve = {
	id: VEHICLE_CIVIC.id,
	name: '2019 Honda Civic',
	people: 1
};
const CIVIC_LABEL = `2019 Honda Civic (${VEHICLE_CIVIC.licensePlate})`;
const PURGED_AT = '2024-04-01T12:00:00.000Z';
const DUE_AT = Math.floor(Date.UTC(2026, 0, 8, 12) / 1000);

const SAM_SHARE: GrantedShare = {
	id: 'share-sam',
	vehicleId: VEHICLE_CIVIC.id,
	ownerId: E2E_USER.id,
	sharedWithId: 'u-sam',
	sharedWithEmail: 'sam@example.com',
	sharedWithName: 'Sam Rivera',
	level: 'editor',
	status: 'accepted',
	createdAt: '2024-02-01T12:00:00.000Z',
	updatedAt: '2024-02-01T12:00:00.000Z'
};

const NO_TRANSFERS: TransferOverview = {
	offers: [],
	photoCopies: [],
	rules: { photosNotCopied: 'delete', copiedOriginals: 'keep', pendingInvites: 'cancel' }
};

function preview(shared: SharedVehicleToResolve[]): AccountDeletionPreview {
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

interface Refusal {
	code: string;
	message: string;
}

async function mockDeletionServer(
	page: Page,
	{ shared = [SHARED_CIVIC] }: { shared?: SharedVehicleToResolve[] } = {}
) {
	let releasePreview: () => void = () => {};
	const server = {
		shared,
		previewDown: false,
		previewHeld: null as Promise<void> | null,
		failCarDelete: false,
		refusal: null as Refusal | null,
		scheduled: false,
		deletedCars: [] as string[],
		confirmations: [] as unknown[],
		holdPreview() {
			server.previewHeld = new Promise<void>(resolve => {
				releasePreview = resolve;
			});
		},
		releasePreview() {
			server.previewHeld = null;
			releasePreview();
		}
	};

	await page.route(
		url => url.pathname === '/api/v1/auth/deletion',
		async route => {
			if (route.request().method() === 'POST') {
				server.confirmations.push(route.request().postDataJSON());
				if (server.refusal) {
					return fulfillError(route, 409, server.refusal.code, server.refusal.message);
				}
				server.scheduled = true;
				return fulfillData(route, { requestedAt: DUE_AT - 7 * 86400, dueAt: DUE_AT });
			}
			if (server.previewDown) {
				return fulfillError(route, 500, BACKEND_ERROR_CODES.internal, 'Server error');
			}
			if (server.previewHeld) await server.previewHeld;
			return fulfillData(route, preview(server.shared));
		}
	);
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${SHARED_CIVIC.id}`,
		route => {
			if (route.request().method() !== 'DELETE') return route.fallback();
			if (server.failCarDelete) {
				return fulfillError(route, 500, BACKEND_ERROR_CODES.internal, 'Server error');
			}
			server.deletedCars.push(SHARED_CIVIC.id);
			server.shared = [];
			return fulfillData(route, null);
		}
	);
	await page.route(
		url => url.pathname === `/api/v1/shares/vehicle/${SHARED_CIVIC.id}`,
		route => fulfillData(route, server.shared.length > 0 ? [SAM_SHARE] : [])
	);
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${SHARED_CIVIC.id}/people`,
		route =>
			fulfillData(route, [
				{ displayName: 'Me', owner: true, you: true, roles: [] },
				{ displayName: 'Sam Rivera', owner: false, you: false, roles: [] }
			])
	);
	await page.route(
		url => url.pathname === '/api/v1/transfers',
		route => fulfillData(route, NO_TRANSFERS)
	);
	await page.route(
		url => url.pathname === '/api/v1/auth/me',
		route =>
			server.scheduled
				? fulfillError(route, 401, BACKEND_ERROR_CODES.noSession, 'No session found')
				: route.fallback()
	);
	return server;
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

const stepLabel = (page: Page, step: number) => page.getByText(`Step ${step} of 3`);

async function accountCardsLoaded(page: Page) {
	await expect(page.getByRole('list', { name: 'Sessions', exact: true })).toBeVisible();
	await expect(page.getByRole('list', { name: 'Recent activity', exact: true })).toBeVisible();
	await expect(page.getByText('Loading sign-in methods')).toHaveCount(0);
}

test.describe('Account deletion', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			const at = `${width}px in ${theme}`;
			const tag = `${width}-${theme}`;

			test(`Settings › Account opens the steps; counts load; a car is handed over through its People tab and back, at ${at}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page);
				const server = await mockDeletionServer(page);

				await openAt(page, width, theme, '/settings/account');
				await accountCardsLoaded(page);
				const entry = page.getByTestId('profile-delete-account-link');
				await entry.scrollIntoViewIfNeeded();
				await expect(entry).toBeInViewport();
				await expect(page.getByText('Coming soon')).toHaveCount(0);
				await capture(page, testInfo, `account-row-${tag}`);

				server.holdPreview();
				await entry.click();
				await expect(stepLabel(page, 1)).toBeVisible();
				await expect(page.getByTestId('delete-account-counts-loading')).toBeVisible();
				await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
				await capture(page, testInfo, `step-1-loading-${tag}`);

				server.releasePreview();
				const counts = page.getByTestId('delete-account-counts');
				await expect(counts).toContainText(/Vehicles\s*2/);
				await expect(counts).toContainText(/Expenses\s*148/);
				await expect(counts).toContainText(/Photos\s*12/);
				await expect(counts).toContainText(/Trips\s*9/);
				await expect(counts).toContainText(/Insurance policies\s*1/);
				await expect(
					page.getByTestId('delete-account-export').getByRole('link', { name: 'Export everything' })
				).toBeVisible();
				await capture(page, testInfo, `step-1-counts-${tag}`);

				await page.getByRole('button', { name: 'Continue' }).click();
				await expect(stepLabel(page, 2)).toBeVisible();
				await expect(page).toHaveURL(/\/settings\/account\/delete\?step=2$/);
				const row = page.getByTestId('delete-account-shared-car');
				await expect(row).toContainText(`${VEHICLE_CIVIC.licensePlate} · Shared with 1 person`);
				await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
				await capture(page, testInfo, `step-2-shared-cars-${tag}`);

				await row.getByRole('link', { name: `Hand over ${CIVIC_LABEL}` }).click();
				await expect(page).toHaveURL(new RegExp(`/vehicles/${SHARED_CIVIC.id}\\?tab=people`));
				await page.getByRole('button', { name: 'More for Sam Rivera' }).click();
				const menu = page.getByRole('dialog', { name: 'Actions for Sam Rivera' });
				await expect(menu.getByRole('button', { name: /^Make owner/ })).toBeVisible();
				await capture(page, testInfo, `people-tab-hand-over-${tag}`);
				await page.keyboard.press('Escape');

				await page.goBack();
				await expect(page).toHaveURL(/\/settings\/account\/delete\?step=2$/);
				await expect(stepLabel(page, 2)).toBeVisible();
				await expect(row).toContainText(SHARED_CIVIC.name);
				await capture(page, testInfo, `step-2-back-from-people-tab-${tag}`);
			});

			test(`a car delete that fails keeps its confirmation open, then deleting it settles step 2, at ${at}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page);
				const server = await mockDeletionServer(page);

				await openAt(page, width, theme, '/settings/account/delete?step=2');
				await expect(stepLabel(page, 2)).toBeVisible();
				await page.getByRole('button', { name: `Delete ${CIVIC_LABEL}` }).focus();
				await page.keyboard.press('Enter');
				const dialog = page.getByRole('alertdialog');
				await expect(dialog).toContainText(`Delete ${CIVIC_LABEL}?`);
				await expect(dialog).toContainText(
					`${CIVIC_LABEL} is deleted now, for you and everyone it's shared with or invited to: its expenses, photos, reminders, insurance terms, odometer and trip records. Cancelling account deletion won't restore it.`
				);
				await capture(page, testInfo, `step-2-delete-car-confirm-${tag}`);

				server.failCarDelete = true;
				await dialog.getByRole('button', { name: 'Delete car' }).click();
				await expect(page.getByText(`Couldn't delete ${CIVIC_LABEL}.`).first()).toBeVisible();
				await expect(dialog).toBeVisible();
				await capture(page, testInfo, `step-2-delete-car-failed-${tag}`);

				server.failCarDelete = false;
				await dialog.getByRole('button', { name: 'Delete car' }).focus();
				await page.keyboard.press('Enter');
				await expect(page.getByTestId('delete-account-no-shared')).toBeVisible();
				await expect(dialog).toHaveCount(0);
				await expect(page.getByRole('button', { name: 'Continue' })).toBeFocused();
				expect(server.deletedCars).toEqual([SHARED_CIVIC.id]);
				await capture(page, testInfo, `step-2-resolved-${tag}`);
			});

			test(`step 3: a refusal shows inline, a new share sends you back, then scheduling signs out to the deadline, at ${at}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page);
				const server = await mockDeletionServer(page, { shared: [] });

				await openAt(page, width, theme, '/settings/account/delete');
				await page.getByRole('button', { name: 'Continue' }).click();
				await expect(page.getByTestId('delete-account-no-shared')).toBeVisible();
				await page.getByRole('button', { name: 'Continue' }).click();
				await expect(stepLabel(page, 3)).toBeVisible();

				const submit = page.getByRole('button', { name: 'Delete my account' });
				await expect(submit).toBeDisabled();
				await page.getByLabel('Type DELETE to confirm').fill('DELETE');
				await expect(submit).toBeEnabled();
				await capture(page, testInfo, `step-3-typed-${tag}`);

				await submit.click();
				const dialog = page.getByRole('alertdialog');
				await expect(dialog).toContainText('Delete your account?');
				await capture(page, testInfo, `step-3-confirm-${tag}`);

				server.refusal = {
					code: 'LAST_ADMIN',
					message: 'Make someone else a full admin before this account is deleted'
				};
				await dialog.getByRole('button', { name: 'Delete account' }).click();
				await expect(dialog).toHaveCount(0);
				await expect(page.locator('#delete-account-error')).toContainText(
					'Make someone else a full admin'
				);
				await expect(page.getByLabel('Type DELETE to confirm')).toBeFocused();
				await capture(page, testInfo, `step-3-refused-${tag}`);

				server.refusal = { code: 'SHARED_VEHICLES', message: 'Hand each shared car over' };
				server.shared = [SHARED_CIVIC];
				await submit.click();
				await dialog.getByRole('button', { name: 'Delete account' }).click();
				await expect(stepLabel(page, 2)).toBeVisible();
				await expect(page.getByTestId('delete-account-still-shared')).toBeVisible();
				await expect(page.getByTestId('delete-account-shared-car')).toContainText(
					SHARED_CIVIC.name
				);
				await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
				await capture(page, testInfo, `step-2-still-shared-${tag}`);

				server.shared = [];
				server.refusal = null;
				await page.getByRole('button', { name: 'Check again' }).click();
				await expect(page.getByTestId('delete-account-no-shared')).toBeVisible();
				await expect(page.getByTestId('delete-account-still-shared')).toHaveCount(0);
				await page.getByRole('button', { name: 'Continue' }).click();
				await page.getByLabel('Type DELETE to confirm').fill('DELETE');
				await submit.click();
				await dialog.getByRole('button', { name: 'Delete account' }).click();

				await expect(page).toHaveURL(new RegExp(`/auth\\?deletion_due=${DUE_AT}$`));
				const notice = page.getByTestId('auth-deletion-scheduled');
				await expect(notice).toContainText('Your account is scheduled for deletion');
				await expect(notice).toContainText('2026');
				await expect(notice).toContainText('To cancel, sign in before then.');
				expect(server.confirmations).toHaveLength(3);
				await capture(page, testInfo, `signed-out-deadline-${tag}`);
			});

			test(`a failed load shows a retry in place of the counts, and Retry recovers, at ${at}`, async ({
				page,
				context
			}, testInfo) => {
				await prepare(page, context, theme);
				await mockApi(page);
				const server = await mockDeletionServer(page);
				server.previewDown = true;

				await openAt(page, width, theme, '/settings/account/delete');
				await expect(
					page.getByRole('alert').filter({ hasText: "Couldn't load what gets deleted" })
				).toBeVisible();
				await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
				await capture(page, testInfo, `step-1-load-error-${tag}`);

				server.previewDown = false;
				await page.getByRole('button', { name: 'Retry' }).click();
				await expect(page.getByTestId('delete-account-counts')).toBeVisible();
				await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled();
				await capture(page, testInfo, `step-1-load-recovered-${tag}`);
			});

			test(`the former member label marks only attributed entries at ${at}`, async ({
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
				await capture(page, testInfo, `former-member-label-${tag}`);
			});
		}
	}
});
