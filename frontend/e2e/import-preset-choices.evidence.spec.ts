import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type { DetectedImportFormat, ImportFormatList } from '#lib/types/import-mapping.ts';
import { VEHICLE_CAMRY, addSessionCookie, fulfillData, mockApi } from './support/mock-api';

const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

const FUELLY_CSV = [
	'Date,Odometer,Fill Amount,Price,Fuel Type',
	'25/03/2026,1000,10,40.00,Gas',
	'02/04/2026,1300,11,44.00,Gas'
].join('\n');

const DATE_ORDER_WARNING =
	'Rows imported from this file before may have been read with another date order, so they may be imported again.';

const CARD_COPY =
	"Columns are mapped automatically. Units come from the column headers and the date order from the dates. When your file's date order or units differ from what Fuelly uses, can't be told apart, or may have been read another way by an earlier import, they show Choose… below, and the preview waits until you pick them. This file has no vehicle column, so choose which vehicle these entries belong to.";

const PENDING_HINT =
	'Pick the date format, odometer unit, and volume unit your file uses to see the preview.';

const FORMATS: ImportFormatList = {
	formats: [
		{ id: 'fuelio', label: 'Fuelio' },
		{ id: 'fuelly', label: 'Fuelly' },
		{ id: 'drivvo', label: 'Drivvo' }
	],
	accept: ['.csv', 'text/csv']
};

const DETECTED: DetectedImportFormat = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: {
		dateFormat: 'dmy',
		distanceUnit: 'miles',
		volumeUnit: 'gallons_us',
		unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit']
	}
};

const PREVIEW: ExpenseImportResult = {
	dryRun: true,
	imported: 0,
	readyCount: 2,
	errorCount: 0,
	totalRows: 2,
	rows: [],
	reimportWarning: DATE_ORDER_WARNING
};

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function mockImportServer(page: Page) {
	const previews: Array<Record<string, unknown>> = [];
	await mockApi(page, { vehicles: [VEHICLE_CAMRY] });
	await page.route(
		url => url.pathname === '/api/v1/expenses/import/formats',
		route => fulfillData(route, FORMATS)
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses/import/detect',
		route => fulfillData(route, DETECTED)
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses/import',
		route => {
			previews.push((route.request().postDataJSON() ?? {}) as Record<string, unknown>);
			return fulfillData(route, PREVIEW);
		}
	);
	return { previews };
}

async function openImportDialog(page: Page, width: number) {
	if (width < 640) await page.getByRole('button', { name: 'Import and export' }).click();
	await page.getByRole('button', { name: 'Import CSV' }).click();
	return page.getByRole('dialog', { name: 'Import CSV' });
}

async function pick(page: Page, label: string, option: string) {
	await page.getByLabel(label).click();
	await page.getByRole('option', { name: option }).click();
}

test.describe('Choices a Fuelly or Drivvo file leaves open', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`the dialog waits for each pick, then previews with the date order warning at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await page.emulateMedia({ colorScheme: theme });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				const server = await mockImportServer(page);

				await page.setViewportSize({ width, height: 900 });
				await page.goto('/expenses');
				const root = page.locator('html');
				if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
				else await expect(root).not.toHaveClass(/\bdark\b/);

				const dialog = await openImportDialog(page, width);
				await dialog.locator('#import-csv-file').setInputFiles({
					name: 'fuelly.csv',
					mimeType: 'text/csv',
					buffer: Buffer.from(FUELLY_CSV)
				});

				await expect(dialog.getByTestId('preset-choices-needed')).toHaveText(PENDING_HINT);
				await expect(dialog.getByLabel('Date format')).toHaveText(/Choose…/);
				await expect(dialog.getByText(CARD_COPY)).toBeVisible();
				await expect(dialog.getByRole('button', { name: /^Import \d+ expenses?$/ })).toBeDisabled();
				await expect(dialog.getByText('Click outside the box to preview.')).toHaveCount(0);
				await capture(page, testInfo, `waiting-${width}-${theme}`);
				expect(server.previews).toHaveLength(0);

				await pick(page, 'Date format', 'EU (DD/MM/YYYY)');
				await pick(page, 'Odometer unit', 'Miles');
				await pick(page, 'Volume unit', 'Gallons (US)');

				await expect(dialog.getByTestId('import-reimport-warning')).toHaveText(DATE_ORDER_WARNING);
				await expect(dialog.getByTestId('import-notices')).toHaveCount(0);
				await expect(dialog.getByRole('button', { name: 'Import 2 expenses' })).toBeEnabled();
				await capture(page, testInfo, `warning-${width}-${theme}`);
				expect(server.previews.at(-1)).toMatchObject({
					dryRun: true,
					mapping: {
						source: 'fuelly',
						dateFormat: 'dmy',
						distanceUnit: 'miles',
						volumeUnit: 'gallons_us'
					}
				});
			});
		}
	}
});
