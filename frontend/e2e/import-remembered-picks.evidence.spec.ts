import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type { DetectedImportFormat, ImportFormatList } from '#lib/types/import-mapping.ts';
import {
	E2E_USER,
	VEHICLE_CAMRY,
	addSessionCookie,
	fulfillData,
	mockApi
} from './support/mock-api';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const FUELLY = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: { dateFormat: 'mdy', distanceUnit: 'miles', volumeUnit: 'gallons_us' }
} satisfies DetectedImportFormat;

const AMBIGUOUS_LOG = 'Date,Odometer,Fill Amount,Price\n04/03/2026,1000,40,60.00\n';
const MONTH_FIRST_LOG = 'Date,Odometer,Fill Amount,Price\n03/25/2026,1400,38,57.00\n';
const PICKS_KEY = `vroom.import.picks:${E2E_USER.id}`;

interface ImportBody {
	dryRun: boolean;
	mapping?: { dateFormat?: string; distanceUnit?: string; volumeUnit?: string };
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function mockImportServer(page: Page) {
	const sent: ImportBody[] = [];
	await page.route(
		url => url.pathname === '/api/v1/expenses/import/formats',
		route =>
			fulfillData(route, {
				formats: [{ id: 'fuelly', label: 'Fuelly' }],
				accept: ['.csv', 'text/csv']
			} satisfies ImportFormatList)
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses/import/detect',
		route => fulfillData(route, FUELLY)
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses/import',
		route => {
			const body = route.request().postDataJSON() as ImportBody;
			sent.push(body);
			return fulfillData(route, {
				dryRun: body.dryRun,
				imported: body.dryRun ? 0 : 1,
				readyCount: 1,
				errorCount: 0,
				totalRows: 1,
				rows: []
			} satisfies ExpenseImportResult);
		}
	);
	return { sent, lastPreview: () => sent.filter(body => body.dryRun).at(-1)?.mapping };
}

async function openImport(page: Page, width: number) {
	if (width < 640) await page.getByRole('button', { name: 'Import and export' }).click();
	await page.getByRole('button', { name: 'Import CSV' }).click();
	const dialog = page.getByRole('dialog', { name: 'Import CSV' });
	await expect(dialog).toBeVisible();
	return dialog;
}

async function chooseFile(page: Page, text: string) {
	await page.locator('#import-csv-file').setInputFiles({
		name: 'fuelly.csv',
		mimeType: 'text/csv',
		buffer: Buffer.from(text)
	});
	await expect(page.getByTestId('preset-format-choices')).toBeVisible();
}

async function pick(page: Page, testId: string, option: string) {
	await page.getByTestId(testId).click();
	await page.getByRole('option', { name: option }).click();
	await expect(page.getByTestId(testId)).toHaveText(option);
}

test.describe('Fuelly imports remember the last date order and units', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the next import starts from the last picks at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page, { vehicles: [VEHICLE_CAMRY] });
				const server = await mockImportServer(page);

				await page.setViewportSize({ width, height: 900 });
				await page.goto('/expenses');
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const dialog = await openImport(page, width);
				await chooseFile(page, AMBIGUOUS_LOG);
				await expect(page.getByTestId('preset-date-format')).toHaveText('US (MM/DD/YYYY)');
				await expect(page.getByTestId('preset-distance-unit')).toHaveText('Miles');
				await capture(page, testInfo, `before-first-import-${width}-${theme}`);

				await pick(page, 'preset-date-format', 'EU (DD/MM/YYYY)');
				await pick(page, 'preset-distance-unit', 'Kilometers');
				await pick(page, 'preset-volume-unit', 'Liters');
				await expect
					.poll(server.lastPreview)
					.toMatchObject({ dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' });
				await dialog.getByRole('button', { name: 'Import 1 expense' }).click();
				await expect(dialog).toBeHidden();
				await expect
					.poll(() => page.evaluate(key => localStorage.getItem(key), PICKS_KEY))
					.not.toBeNull();

				await openImport(page, width);
				await chooseFile(page, AMBIGUOUS_LOG);
				await expect(page.getByTestId('preset-date-format')).toHaveText('EU (DD/MM/YYYY)');
				await expect(page.getByTestId('preset-distance-unit')).toHaveText('Kilometers');
				await expect(page.getByTestId('preset-volume-unit')).toHaveText('Liters');
				await expect
					.poll(server.lastPreview)
					.toMatchObject({ dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' });
				await capture(page, testInfo, `after-remembered-picks-${width}-${theme}`);

				await chooseFile(page, MONTH_FIRST_LOG);
				await expect(page.getByTestId('preset-date-format')).toHaveText('US (MM/DD/YYYY)');
				await expect(page.getByTestId('preset-distance-unit')).toHaveText('Kilometers');
				await expect(page.getByTestId('preset-volume-unit')).toHaveText('Liters');
				await capture(page, testInfo, `after-file-settles-date-order-${width}-${theme}`);
			});
		}
	}
});
