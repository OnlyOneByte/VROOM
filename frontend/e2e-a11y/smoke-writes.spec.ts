import type { Page, Route } from '@playwright/test';
import { SYNC_STATUS, createdVehicleReply, dataEnvelope } from '../e2e/support/mock-api';
import { CONTRACTS, missingKeys, shapeMismatches } from './contracts';
import { expect, test } from './writable-account';

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const expenseRow = (page: Page, description: string) =>
	page.getByTestId('expense-row').filter({ hasText: description });

const abortApi = (route: Route) => route.abort('internetdisconnected');

async function goOffline(page: Page) {
	await page.route('**/api/v1/**', abortApi);
	await page.evaluate(() => window.dispatchEvent(new Event('offline')));
}

async function goOnline(page: Page) {
	await page.unroute('**/api/v1/**', abortApi);
	await page.evaluate(() => window.dispatchEvent(new Event('online')));
}

async function showDescription(page: Page) {
	const description = page.getByLabel('Description (optional)');
	if (!(await description.isVisible())) {
		await page.getByRole('button', { name: /More details/ }).click();
	}
	return description;
}

async function pickDate(page: Page, label: string, typed: string) {
	await page.getByLabel(label).click();
	const popup = page.getByRole('dialog');
	await popup.getByLabel('Type a date').fill(typed);
	await popup.getByLabel('Type a date').press('Enter');
	await expect(popup).toBeHidden();
}

const asSent = (reply: object): Record<string, unknown> => JSON.parse(JSON.stringify(reply));

const fieldsTheMockLeavesOut = (mocked: object, real: object) => {
	const sent = asSent(mocked);
	return Object.keys(real).filter(key => !(key in sent));
};

test.describe("The mock's signed-in replies have the real backend's shape", () => {
	test("/sync/status carries every field the server always sends, and the mock's match", async ({
		account
	}) => {
		const status = await account.server.syncStatus();
		expect([
			...missingKeys("the backend's GET /sync/status", CONTRACTS.syncStatus, dataEnvelope(status)),
			...shapeMismatches('GET /sync/status', SYNC_STATUS, status)
		]).toEqual([]);
		expect(fieldsTheMockLeavesOut(SYNC_STATUS, status)).toEqual([]);
	});

	test("the mock's vehicle POST reply keeps every field the backend's reply carries", async ({
		account
	}) => {
		const nickname = `Smoke reply ${account.tag}`;
		const civic = { make: 'Honda', model: 'Civic EX', year: 2019, catalogModelId: 'honda-civic' };
		const created = await account.server.createVehicle(nickname, civic);
		const mocked = createdVehicleReply({ ...civic, nickname });
		expect(created.catalogModelId).toBe('honda-civic');
		expect(mocked.catalogModelId).toBe('honda-civic');
		expect(shapeMismatches('POST /vehicles', asSent(mocked), created)).toEqual([]);
		expect(fieldsTheMockLeavesOut(mocked, created)).toEqual([]);
	});
});

test.describe('Real-backend smoke: writes that must persist', () => {
	test.use({ serviceWorkers: 'block', locale: 'en-US' });

	test('an expense created in the form is saved, and an edit to it is saved too', async ({
		page,
		account
	}) => {
		const car = await account.server.createVehicle(`Smoke car ${account.tag}`);
		const created = `Smoke brake pads ${account.tag}`;
		const edited = `Smoke brake pads and rotors ${account.tag}`;

		await page.goto(`/expenses/new?vehicleId=${car.id}`);
		await expect(page.getByLabel('Vehicle *')).toContainText(car.nickname ?? '');
		await page.getByRole('radio', { name: 'Maintenance' }).click();
		await page.getByLabel('Amount *').fill('42.50');
		await (await showDescription(page)).fill(created);
		await page.getByRole('button', { name: 'Save expense' }).click();
		await expect(page).toHaveURL(url => url.pathname === '/expenses');

		await expect
			.poll(async () => (await account.server.expenses()).filter(e => e.description === created))
			.toHaveLength(1);
		const [saved] = (await account.server.expenses()).filter(e => e.description === created);
		if (!saved) throw new Error('The created expense is not on the server');
		expect(saved).toMatchObject({
			vehicleId: car.id,
			category: 'maintenance',
			expenseAmount: 42.5
		});

		await page.goto(`/expenses/${saved.id}/edit?returnTo=/expenses`);
		const amount = page.getByLabel('Amount *');
		await expect.poll(async () => Number(await amount.inputValue())).toBe(42.5);
		await amount.fill('57.25');
		await (await showDescription(page)).fill(edited);
		await page.getByRole('button', { name: 'Save changes' }).click();
		await expect(page).toHaveURL(url => url.pathname === '/expenses');

		await expect
			.poll(async () => {
				const { expenseAmount, description } = await account.server.expense(saved.id);
				return { expenseAmount, description };
			})
			.toEqual({ expenseAmount: 57.25, description: edited });

		await page.reload();
		await expect(expenseRow(page, edited).getByText('$57.25')).toBeVisible();
	});

	test('an edit made offline waits in the queue, then replays to the server once back online', async ({
		page,
		account
	}) => {
		const car = await account.server.createVehicle(`Smoke car ${account.tag}`);
		const description = `Smoke oil change ${account.tag}`;
		const expense = await account.server.createExpense(car.id, description, 30);

		await page.goto('/expenses');
		const row = expenseRow(page, description);
		await expect(row).toBeVisible();

		await goOffline(page);
		await row.getByRole('button', { name: new RegExp(escaped(description)) }).click();
		await row.getByRole('link', { name: 'Edit', exact: true }).click();
		await expect(page.getByRole('heading', { name: 'Edit expense', level: 1 })).toBeVisible();
		await expect.poll(async () => Number(await page.getByLabel('Amount *').inputValue())).toBe(30);
		await page.getByLabel('Amount *').fill('64.10');
		await page.getByRole('button', { name: 'Save changes' }).click();
		await expect(
			page.getByText("Changes saved offline. They'll sync when you're back online.")
		).toBeVisible();
		await expect(page).toHaveURL(url => url.pathname === '/expenses');
		await expect(row.getByText('Unsynced')).toBeVisible();

		const whileOffline = await account.server.expense(expense.id);
		expect(whileOffline.expenseAmount).toBe(30);
		expect(whileOffline.updatedAt).toBe(expense.updatedAt);

		await goOnline(page);
		await expect
			.poll(async () => (await account.server.expense(expense.id)).expenseAmount, {
				timeout: 30_000
			})
			.toBe(64.1);
		await expect(row.getByText('Unsynced')).toHaveCount(0);
		await expect(row.getByText('$64.10')).toBeVisible();
	});

	test('restoring a downloaded backup with Replace everything brings back exactly what it held', async ({
		page,
		account
	}) => {
		const car = await account.server.createVehicle(`Smoke car ${account.tag}`);
		const kept = `Smoke tyres in the backup ${account.tag}`;
		const later = `Smoke wash after the backup ${account.tag}`;
		const backedUp = await account.server.createExpense(car.id, kept, 410);
		const zip = await account.server.backupZip();

		await account.server.deleteExpense(backedUp.id);
		await account.server.createExpense(car.id, later, 15);
		expect((await account.server.expenses()).map(e => e.description)).toEqual([later]);

		await page.goto('/settings/storage');
		await page.getByRole('button', { name: 'Restore…' }).click();
		const dialog = page.getByRole('dialog');
		await dialog.getByLabel('Backup file').setInputFiles({
			name: 'vroom-backup.zip',
			mimeType: 'application/zip',
			buffer: zip
		});
		await expect(dialog.getByRole('heading', { name: 'Preview import' })).toBeVisible();
		await dialog.getByRole('radio', { name: /Replace everything/ }).click();
		await dialog.getByRole('button', { name: 'Replace everything', exact: true }).click();
		await expect(dialog).toBeHidden();

		const restored = await account.server.expenses();
		expect(
			restored.map(e => ({ description: e.description, expenseAmount: e.expenseAmount }))
		).toEqual([{ description: kept, expenseAmount: 410 }]);
		expect((await account.server.vehicles()).map(v => v.nickname)).toEqual([car.nickname]);
	});

	test('the insurance form creates a policy the server keeps, with its first term', async ({
		page,
		account
	}) => {
		const car = await account.server.createVehicle(`Smoke car ${account.tag}`);
		const company = `Smoke Mutual ${account.tag}`;
		const policyNumber = `SMK-${account.tag}`;

		await page.goto(`/insurance/new?vehicleId=${car.id}`);
		await page.getByLabel('Insurance company *').fill(company);
		await expect(page.getByRole('checkbox', { name: car.nickname ?? '' })).toBeChecked();
		await pickDate(page, 'Start date *', '3/15/2025');
		await pickDate(page, 'End date *', '3/14/2026');
		await page.getByLabel('Policy number (optional)').fill(policyNumber);
		await page.getByLabel(/^Total cost/).fill('600');
		await page.getByRole('button', { name: 'Create policy' }).click();
		await expect(page).toHaveURL(url => url.pathname === '/insurance');

		await expect
			.poll(async () => (await account.server.policies()).map(p => p.company))
			.toEqual([company]);
		const [policy] = await account.server.policies();
		expect(policy?.vehicleIds).toEqual([car.id]);
		expect(policy?.terms).toHaveLength(1);
		expect(policy?.terms[0]).toMatchObject({ policyNumber, totalCost: 600 });

		await page.reload();
		await expect(page.getByText(company).first()).toBeVisible();
	});
});
