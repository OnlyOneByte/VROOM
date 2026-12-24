import { expect, test, type BrowserContext, type Page, type TestInfo } from '@playwright/test';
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
const ACCENTS = ['default', 'vermilion', 'electric'] as const;
const PALETTES = ACCENTS.flatMap(accent => THEMES.map(theme => ({ accent, theme })));

const PENDING_HINT =
	'Pick the date format, odometer unit, and volume unit your file uses to see the preview.';
const REMEMBERED_ALL =
	'The date format, odometer unit, and volume unit start from your last Fuelly import, so change them below if this file differs.';
const REMEMBERED_UNITS =
	'The odometer unit and volume unit start from your last Fuelly import, so change them below if this file differs.';
const DATE_ORDER_AND_UNITS_NOTICE =
	'Rows imported from this file before may have been read with the other date order and in other units, so they may be imported again.';
const DEVICE_DATA_DISCLOSURE =
	"the choices it remembers for you here, like your last import's units and date order";

const FUELLY_CHOICES = {
	dateFormat: 'mdy',
	distanceUnit: 'miles',
	volumeUnit: 'gallons_us'
} as const;
const FUELLY_OPEN = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: { ...FUELLY_CHOICES, unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit'] }
} satisfies DetectedImportFormat;
const FUELLY_DATES_SETTLED = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: { ...FUELLY_CHOICES, unresolved: ['distanceUnit', 'volumeUnit'] }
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
	const detection: { current: DetectedImportFormat } = { current: FUELLY_OPEN };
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
		route => fulfillData(route, detection.current)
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
				rows: [],
				notices: [DATE_ORDER_AND_UNITS_NOTICE]
			} satisfies ExpenseImportResult);
		}
	);
	return {
		detection,
		sent,
		lastPreview: () => sent.filter(body => body.dryRun).at(-1)?.mapping
	};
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

async function usePalette(
	page: Page,
	context: BrowserContext,
	{ accent, theme }: (typeof PALETTES)[number]
) {
	await page.emulateMedia({ colorScheme: theme });
	await context.addInitScript(
		({ id, mode }) => {
			localStorage.setItem('vroom-theme-preference', mode);
			localStorage.setItem('vroom-theme-id', id);
		},
		{ id: accent, mode: theme }
	);
}

async function expectPalette(page: Page, { accent, theme }: (typeof PALETTES)[number]) {
	const root = page.locator('html');
	if (theme === 'dark') await expect(root).toHaveClass(/\bdark\b/);
	else await expect(root).not.toHaveClass(/\bdark\b/);
	if (accent === 'default') await expect(root).not.toHaveAttribute('data-theme');
	else await expect(root).toHaveAttribute('data-theme', accent);
}

async function pick(page: Page, testId: string, option: string) {
	await page.getByTestId(testId).click();
	await page.getByRole('option', { name: option }).click();
	await expect(page.getByTestId(testId)).toHaveText(option);
}

test.describe('Fuelly imports remember the last date order and units', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const palette of PALETTES) {
			const look = `${width}-${palette.theme}-${palette.accent}`;
			test(`the next import starts from the last picks at ${width}px in ${palette.theme}, ${palette.accent} accent`, async ({
				page,
				context
			}, testInfo) => {
				await usePalette(page, context, palette);
				await addSessionCookie(context);
				await mockApi(page, { vehicles: [VEHICLE_CAMRY] });
				const server = await mockImportServer(page);

				await page.setViewportSize({ width, height: 900 });
				await page.goto('/expenses');
				await expectPalette(page, palette);

				const dialog = await openImport(page, width);
				await chooseFile(page, AMBIGUOUS_LOG);
				await expect(page.getByTestId('preset-date-format')).toHaveText(/Choose…/);
				await expect(page.getByTestId('preset-distance-unit')).toHaveText(/Choose…/);
				await expect(page.getByTestId('preset-volume-unit')).toHaveText(/Choose…/);
				await expect(dialog.getByTestId('preset-choices-needed')).toHaveText(PENDING_HINT);
				await expect(dialog.getByTestId('preset-remembered-choices')).toHaveCount(0);
				await capture(page, testInfo, `before-first-import-${look}`);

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
					.toContain('"dateFormat":"dmy"');

				const again = await openImport(page, width);
				await chooseFile(page, AMBIGUOUS_LOG);
				await expect(page.getByTestId('preset-date-format')).toHaveText('EU (DD/MM/YYYY)');
				await expect(page.getByTestId('preset-distance-unit')).toHaveText('Kilometers');
				await expect(page.getByTestId('preset-volume-unit')).toHaveText('Liters');
				await expect(again.getByTestId('preset-remembered-choices')).toHaveText(REMEMBERED_ALL);
				await expect(again.getByTestId('preset-choices-needed')).toHaveCount(0);
				await expect
					.poll(server.lastPreview)
					.toMatchObject({ dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' });
				await expect(again.getByTestId('import-notices')).toContainText(
					DATE_ORDER_AND_UNITS_NOTICE
				);
				await expect(again.getByRole('button', { name: 'Import 1 expense' })).toBeEnabled();
				await capture(page, testInfo, `after-remembered-picks-${look}`);

				server.detection.current = FUELLY_DATES_SETTLED;
				await chooseFile(page, MONTH_FIRST_LOG);
				await expect(page.getByTestId('preset-date-format')).toHaveText('US (MM/DD/YYYY)');
				await expect(page.getByTestId('preset-distance-unit')).toHaveText('Kilometers');
				await expect(page.getByTestId('preset-volume-unit')).toHaveText('Liters');
				await expect(again.getByTestId('preset-remembered-choices')).toHaveText(REMEMBERED_UNITS);
				await expect
					.poll(server.lastPreview)
					.toMatchObject({ dateFormat: 'mdy', distanceUnit: 'kilometers', volumeUnit: 'liters' });
				await capture(page, testInfo, `after-file-settles-date-order-${look}`);
			});
		}
	}
});

test.describe('Removing device data says it forgets remembered import choices', () => {
	test.use({ serviceWorkers: 'block' });

	for (const width of WIDTHS) {
		for (const palette of PALETTES) {
			const look = `${width}-${palette.theme}-${palette.accent}`;
			test(`the confirmation discloses it at ${width}px in ${palette.theme}, ${palette.accent} accent`, async ({
				page,
				context
			}, testInfo) => {
				await usePalette(page, context, palette);
				await context.addInitScript(
					key => localStorage.setItem(key, '{"fuelly":{"distanceUnit":"kilometers"}}'),
					PICKS_KEY
				);
				await addSessionCookie(context);
				await mockApi(page, { vehicles: [VEHICLE_CAMRY] });

				await page.setViewportSize({ width, height: 900 });
				await page.goto('/settings/connections');
				await expectPalette(page, palette);
				await page.getByTestId('remove-device-data').click();
				const confirm = page.getByRole('alertdialog');
				await expect(confirm).toContainText(DEVICE_DATA_DISCLOSURE);
				await capture(page, testInfo, `device-data-confirm-${look}`);

				await confirm.getByRole('button', { name: 'Remove' }).click();
				await expect(page.getByText("Removed this device's data.")).toBeVisible();
				expect(await page.evaluate(key => localStorage.getItem(key), PICKS_KEY)).toBeNull();
			});
		}
	}
});
