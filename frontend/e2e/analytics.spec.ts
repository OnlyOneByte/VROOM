import { readFile } from 'node:fs/promises';
import { type Page, expect, test } from '@playwright/test';
import {
	ANALYTICS_SUMMARY,
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillVehicles,
	mockApi
} from './support/mock-api';
import { AUGUST, MOCK_YEAR, mockAnalytics } from './support/mock-analytics';
import { scanA11y } from './support/axe';

async function openGroup(page: Page, title: string) {
	const summary = page
		.locator('summary')
		.filter({ has: page.getByRole('heading', { name: title, exact: true }) });
	if (!(await summary.locator('..').evaluate(el => (el as HTMLDetailsElement).open))) {
		await summary.click();
	}
}

async function openFuelTab(page: Page) {
	await page.getByRole('tab', { name: 'Fuel & charging', exact: true }).click();
	await openGroup(page, 'More detail');
	await expect(page.getByText('Fuel spend per month')).toBeVisible();
}

async function openFillupDetails(page: Page) {
	await openFuelTab(page);
	await openGroup(page, 'Fill-up details');
}

test.describe('Analytics', () => {
	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	test('loads the quick stats and the tab bar', async ({ page }) => {
		await mockAnalytics(page);

		await page.goto('/analytics');

		await expect(page).toHaveTitle(/Analytics/);
		await expect(page.getByRole('heading', { level: 1, name: 'Analytics' })).toBeVisible();
		await expect(page.getByText('Total Vehicles')).toHaveCount(0);

		for (const tab of [
			'Explore',
			'Fuel & charging',
			'Cross-vehicle',
			'Per-vehicle',
			'Year in review'
		]) {
			await expect(page.getByRole('tab', { name: tab, exact: true })).toBeVisible();
			await expect(page.getByRole('tab', { name: tab, exact: true })).toBeInViewport({ ratio: 1 });
		}
	});

	test('a short landscape window opens at the top of the page', async ({ page }) => {
		await page.setViewportSize({ width: 740, height: 360 });
		await mockAnalytics(page);

		await page.goto('/analytics');
		await expect(page.getByRole('tab', { name: 'Year in review', exact: true })).toBeAttached();
		await expect(
			page.getByRole('heading', { name: 'Running cost per month by category' })
		).toBeAttached();

		expect(await page.evaluate(() => window.scrollY)).toBe(0);
	});

	test('on a phone, the Year in review controls are one row of equal heights', async ({ page }) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await mockAnalytics(page);
		await page.goto('/analytics');
		await page.getByRole('tab', { name: 'Year in review', exact: true }).click();

		const controls = [
			page.getByRole('button', { name: /^Cars/ }),
			page.getByRole('button', { name: 'Share year' }),
			page.getByRole('combobox', { name: /report year/ })
		];
		const boxes = [];
		for (const control of controls) boxes.push(await control.boundingBox());
		const heights = boxes.map(box => Math.round(box?.height ?? 0));
		expect(new Set(heights)).toEqual(new Set([40]));
		const bottoms = boxes.map(box => Math.round((box?.y ?? 0) + (box?.height ?? 0)));
		expect(new Set(bottoms).size).toBe(1);
	});

	test('on a phone, Explore keeps its chart options to one row above the chart', async ({
		page
	}) => {
		await page.setViewportSize({ width: 375, height: 812 });
		await mockAnalytics(page);
		await page.goto('/analytics');
		const chart = page.getByRole('heading', { name: 'Running cost per month by category' });
		await expect(chart).toBeVisible();

		const options = await page.getByRole('group', { name: 'Chart options' }).boundingBox();
		expect(options?.height ?? 0).toBeLessThanOrEqual(48);
		expect((await chart.boundingBox())?.y ?? 812).toBeLessThan(700);
		await expect(page.getByRole('button', { name: 'Copy link' })).toBeVisible();

		const snapOf = (locator: ReturnType<typeof page.locator>) =>
			locator.evaluateAll(nodes => nodes.map(node => getComputedStyle(node).scrollSnapAlign));
		const pills = page.getByRole('group', { name: 'Chart options' }).getByRole('button', {
			name: /^(Metric|By|Split by|Compare|Range|Cars)|Copy link/
		});
		expect(new Set(await snapOf(pills))).toEqual(new Set(['start']));

		await page.getByRole('button', { name: /^Compare/ }).click();
		expect(new Set(await snapOf(page.locator('#explore-menu-compare button')))).toEqual(
			new Set(['none'])
		);
		const menu = await page.locator('#explore-menu-compare').boundingBox();
		expect(menu?.x ?? 0).toBeGreaterThanOrEqual(16);
		expect((menu?.x ?? 0) + (menu?.width ?? 0)).toBeLessThanOrEqual(359);
		await page.getByRole('button', { name: 'The period before' }).click();
		await expect(page).toHaveURL(/compare=prevPeriod/);
	});

	test('in forced colors, the Where it went bars keep their track and length', async ({ page }) => {
		await page.emulateMedia({ forcedColors: 'active' });
		await mockAnalytics(page);
		await page.goto('/analytics');
		await page.getByRole('tab', { name: 'Year in review', exact: true }).click();

		const bars = page.getByRole('list', { name: /Where it went/ });
		const track = bars.locator('[data-slot="bar-track"]').first();
		const fill = bars.locator('[data-slot="bar-fill"]').first();
		const css = (el: typeof track, prop: string) =>
			el.evaluate((node, p) => getComputedStyle(node).getPropertyValue(p), prop);
		const canvasText = await page.evaluate(() => {
			const probe = document.createElement('div');
			probe.style.cssText = 'forced-color-adjust:none;background-color:CanvasText';
			document.body.append(probe);
			const value = getComputedStyle(probe).backgroundColor;
			probe.remove();
			return value;
		});
		expect(await css(track, 'border-top-width')).toBe('1px');
		expect(await css(fill, 'background-color')).toBe(canvasText);
		expect((await fill.boundingBox())?.width ?? 0).toBeGreaterThan(0);
	});

	for (const [screen, viewport] of [
		['200% zoom', { width: 640, height: 400 }],
		['a landscape phone', { width: 844, height: 390 }]
	] as const) {
		test(`Share year keeps Close and Download on screen at ${screen}`, async ({ page }) => {
			await page.setViewportSize(viewport);
			await mockAnalytics(page);

			await page.goto('/analytics');
			await page.getByRole('tab', { name: 'Year in review', exact: true }).click();
			await page.getByRole('button', { name: 'Share year' }).click();

			const dialog = page.getByRole('dialog');
			await expect(dialog.getByTestId('share-card-preview')).toBeVisible();
			await expect(dialog.getByRole('button', { name: 'Close' })).toBeInViewport({ ratio: 1 });
			await expect(dialog.getByRole('link', { name: 'Download' })).toBeInViewport({ ratio: 1 });
		});
	}

	test('the fuel tab renders the figures from the summary payload', async ({ page }) => {
		await mockAnalytics(page);

		await page.goto('/analytics');

		await openFillupDetails(page);
		const table = page.getByRole('table', { name: 'Compared with the period before' });
		const fillups = ANALYTICS_SUMMARY.fuelStats.fillups.currentYear;
		await expect(table.getByRole('row', { name: /^Fill-ups/ })).toContainText(String(fillups));
		await expect(page.getByRole('heading', { name: 'Averages and ranges' })).toBeVisible();
	});

	test('switching tabs moves the selection off the fuel tab', async ({ page }) => {
		await mockAnalytics(page);

		await page.goto('/analytics');
		await openFillupDetails(page);
		await expect(page.getByRole('rowheader', { name: 'Fill-ups', exact: true })).toBeVisible();

		await page.getByRole('tab', { name: 'Cross-vehicle', exact: true }).click();

		await expect(page.getByRole('tab', { name: 'Cross-vehicle', exact: true })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(page.getByRole('rowheader', { name: 'Fill-ups', exact: true })).toBeHidden();
	});

	test('a fleet with no vehicles shows the Add vehicle empty state, not zeroed stats', async ({
		page
	}) => {
		await mockApi(page, { vehicles: [], expenses: [] });
		await page.route(
			url => url.pathname === '/api/v1/analytics/summary',
			route =>
				route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({
						success: true,
						data: {
							...ANALYTICS_SUMMARY,
							quickStats: {
								...ANALYTICS_SUMMARY.quickStats,
								vehicleCount: 0,
								ytdSpending: 0,
								avgEfficiency: null,
								costPerDistance: null,
								fleetHealthScore: 0
							},
							fuelStats: {
								...ANALYTICS_SUMMARY.fuelStats,
								fillups: { currentYear: 0, previousYear: 0, currentMonth: 0, previousMonth: 0 },
								distance: { totalDistance: 0, avgPerDay: null, avgPerMonth: null }
							}
						}
					})
				})
		);

		await page.goto('/analytics');

		await expect(page.getByRole('heading', { name: 'Add a vehicle first' })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Add vehicle' })).toHaveAttribute(
			'href',
			'/vehicles/new'
		);
		await expect(page.getByText('$0.00')).toBeHidden();
		await expect(page.getByRole('tablist')).toBeHidden();
		await expect(page.getByRole('rowheader', { name: 'Fill-ups', exact: true })).toBeHidden();
	});

	test('own cars with nothing logged get a first-expense prompt instead of empty measures', async ({
		page
	}) => {
		await mockAnalytics(page);
		await page.route(
			url => url.pathname === '/api/v1/expenses/count',
			route =>
				route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: JSON.stringify({ success: true, data: { expenseCount: 0 } })
				})
		);

		await page.goto('/analytics');

		await expect(page.getByRole('heading', { name: 'Nothing to explore yet' })).toBeVisible();
		await expect(page.getByRole('link', { name: 'Add first expense' })).toHaveAttribute(
			'href',
			'/expenses/new'
		);
		await expect(page.getByRole('heading', { level: 1, name: 'Analytics' })).toBeVisible();

		await page.getByRole('tab', { name: 'Cross-vehicle' }).click();
		await expect(page.getByRole('tab', { name: 'Cross-vehicle' })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(page.getByRole('heading', { name: 'Nothing to explore yet' })).toBeHidden();
	});

	test('a failed load shows an error with a retry that re-requests', async ({ page }) => {
		await mockAnalytics(page);
		let attempts = 0;
		await page.route(
			url => url.pathname === '/api/v1/analytics/summary',
			route => {
				attempts += 1;
				return route.fulfill({
					status: 500,
					contentType: 'application/json',
					body: JSON.stringify({ success: false, error: { message: 'Server error' } })
				});
			}
		);

		await page.goto('/analytics');

		await expect(page.getByText("Couldn't load analytics")).toBeVisible();
		const retry = page.getByRole('button', { name: 'Retry' });
		await expect(retry).toBeVisible();
		await page.mouse.move(640, 600);

		await retry.click();
		await expect.poll(() => attempts).toBeGreaterThan(1);
	});

	test('Explore builds a query, keeps it in the URL and survives a reload', async ({
		page
	}, testInfo) => {
		const requests: URLSearchParams[] = [];
		await mockAnalytics(page, requests);

		await page.goto('/analytics');

		await expect(page.getByRole('tab', { name: 'Explore', exact: true })).toHaveAttribute(
			'aria-selected',
			'true'
		);
		await expect(
			page.getByRole('heading', { name: 'Running cost per month by category' })
		).toBeVisible();
		await expect.poll(() => requests.at(-1)?.get('groupBy')).toBe('category');
		expect(requests.at(-1)?.get('include')).toBe('running');

		const { ids } = await scanA11y(page, testInfo, 'explore');
		expect(ids).toEqual([]);

		await page.getByRole('button', { name: 'Metric Running cost' }).click();
		await page.getByRole('button', { name: 'Cost per mile' }).click();
		await expect(page).toHaveURL(/metric=costPerDistance/);
		await page.getByRole('button', { name: /^Split by/ }).click();
		await page.getByRole('button', { name: 'Car', exact: true }).click();
		await expect(page).toHaveURL(/split=vehicle/);
		await expect(
			page.getByRole('heading', { name: 'Cost per mile per month by car' })
		).toBeVisible();
		await expect.poll(() => requests.at(-1)?.get('metric')).toBe('costPerDistance');

		await page.getByRole('button', { name: 'By Month' }).click();
		await page.getByRole('button', { name: 'Quarter', exact: true }).click();
		await expect(page).toHaveURL(/per=quarter/);
		await expect.poll(() => requests.at(-1)?.get('interval')).toBe('quarter');

		await page.getByRole('button', { name: /12 months/ }).click();
		await page.getByRole('radio', { name: 'Year to date' }).click();
		await expect(page).toHaveURL(/range=ytd/);
		const yearStart = await page.evaluate(() =>
			String(Math.floor(new Date(new Date().getFullYear(), 0, 1).getTime() / 1000))
		);
		await expect.poll(() => requests.at(-1)?.get('start')).toBe(yearStart);

		await page.getByRole('button', { name: /2020 Toyota Camry/ }).click();
		await expect(page).toHaveURL(/hide=vehicle-camry/);
		await expect(page.getByRole('button', { name: /2020 Toyota Camry/ })).toHaveAttribute(
			'aria-pressed',
			'false'
		);

		await page.reload();
		await expect(
			page.getByRole('heading', { name: 'Cost per mile per quarter by car' })
		).toBeVisible();
		await expect(page.getByRole('button', { name: /2020 Toyota Camry/ })).toHaveAttribute(
			'aria-pressed',
			'false'
		);
		await expect(page.getByRole('button', { name: /Year to date/ })).toBeVisible();

		await page.goBack();
		await expect(page).not.toHaveURL(/\/analytics/);
	});

	test('The numbers lists each month and downloads as CSV', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics');
		const numbers = page.getByRole('region', { name: 'The numbers', exact: true });
		await numbers.scrollIntoViewIfNeeded();
		await expect(numbers.getByRole('columnheader', { name: 'Month' })).toBeVisible();
		await expect(numbers.getByRole('columnheader', { name: 'Total' })).toBeVisible();
		const download = page.waitForEvent('download');
		await numbers.getByRole('button', { name: 'Download CSV' }).click();
		const file = await download;
		expect(file.suggestedFilename()).toMatch(
			/^vroom-running-cost-by-month-\d{4}-\d{2}-to-\d{4}-\d{2}\.csv$/
		);
		const csv = await readFile((await file.path()) as string, 'utf8');
		expect(csv.startsWith('\uFEFFMonth,')).toBe(true);
		expect(csv).toContain(',Total\r\n');
		expect(csv).toMatch(/\r\n\d{4}-\d{2},/);
	});

	test('on a small phone, a faded wide table still shows its focus ring when tabbed to', async ({
		page
	}) => {
		await page.setViewportSize({ width: 320, height: 700 });
		await mockAnalytics(page);
		await page.goto('/analytics');
		const numbers = page.getByRole('region', { name: 'The numbers', exact: true });
		await numbers.scrollIntoViewIfNeeded();
		await numbers.getByRole('button', { name: 'Download CSV' }).focus();
		await page.keyboard.press('Tab');
		const scroller = page.getByRole('region', { name: 'The numbers table', exact: true });
		await expect(scroller).toBeFocused();
		const style = () =>
			scroller.evaluate(node => ({
				mask: getComputedStyle(node).maskImage,
				outline: getComputedStyle(node).outlineStyle,
				ring: getComputedStyle(node.parentElement as HTMLElement).boxShadow
			}));
		const normal = await style();
		expect(normal.mask).toContain('linear-gradient');
		expect(normal.ring).toContain('0px 0px 0px 3px');

		await page.emulateMedia({ forcedColors: 'active' });
		const forced = await style();
		expect(forced.mask).toBe('none');
		expect(forced.outline).not.toBe('none');
	});

	test('under a Cars filter, the panel drill offers all selected cars', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics?split=vehicle&cars=vehicle-camry,vehicle-civic');
		await page.mouse.move(640, 600);
		const panels = page.getByRole('region', { name: 'Running cost per month by car' });
		await panels
			.getByRole('heading', { level: 3 })
			.first()
			.evaluate(e => e.scrollIntoView({ block: 'start' }));
		const first = panels
			.getByRole('img', { name: /^2020 Toyota Camry:/ })
			.and(page.locator('[tabindex="0"]'));
		await first.focus();
		await page.keyboard.press('ArrowRight');
		await page.keyboard.press('Enter');
		await expect(
			page.getByRole('dialog').getByRole('button', { name: /^All selected cars in / })
		).toBeVisible();
	});

	test('Include archived cars lists a sold car and asks for its figures', async ({ page }) => {
		await mockAnalytics(page);
		const archived = {
			...VEHICLE_CIVIC,
			archivedAt: '2026-10-01T12:00:00.000Z',
			soldAt: '2026-10-01T12:00:00.000Z'
		};
		await page.route(
			url => url.pathname === '/api/v1/vehicles',
			route => fulfillVehicles(route, [VEHICLE_CAMRY, archived])
		);
		const asked: Array<string | null> = [];
		await page.route(
			url => url.pathname === '/api/v1/analytics/summary',
			route => {
				asked.push(new URL(route.request().url()).searchParams.get('vehicleIds'));
				return route.fallback();
			}
		);

		await page.goto('/analytics');
		await page.getByRole('button', { name: /^Cars/ }).click();
		const sheet = page.getByRole('dialog');
		await expect(sheet.getByLabel(/Toyota Camry|Daily Driver/)).toBeVisible();
		await expect(sheet.getByText('Honda Civic')).toHaveCount(0);

		const include = sheet.getByRole('switch', { name: 'Include archived cars (1)' });
		await include.click();
		await expect(page).toHaveURL(/[?&]archived=1/);
		await expect(include).toHaveAttribute('aria-checked', 'true');
		await expect(sheet.getByText('Honda Civic')).toBeVisible();
		await expect.poll(() => asked.at(-1)).toBe('vehicle-camry,vehicle-civic');
		await page.keyboard.press('Escape');
		await expect(page.getByRole('button', { name: /^Cars/ })).toContainText('All, with archived');

		await page.getByRole('button', { name: /^Cars/ }).click();
		await sheet.getByRole('switch', { name: 'Include archived cars (1)' }).click();
		await expect(page).not.toHaveURL(/archived=1/);
		await expect.poll(() => asked.at(-1)).toBeNull();
	});

	test('a comparison lists each bucket’s change in Table view', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics?split=none&compare=prevPeriod');
		await page.mouse.move(640, 600);
		const heading = page
			.getByRole('heading', { name: 'Running cost per month, against the period before', level: 2 })
			.last();
		await heading.scrollIntoViewIfNeeded();
		await page.getByRole('button', { name: 'Table', exact: true }).first().click();
		const table = page.getByRole('region', { name: /against the period before table/ });
		await expect(table.getByRole('row')).toHaveCount(5);
		await expect(table.getByRole('cell', { name: '$100.00 (= 0%)' })).toBeVisible();
	});

	test('the hero and chips follow the view in the URL', async ({ page }) => {
		await mockAnalytics(page);
		const views: Array<[string, string, string, RegExp]> = [
			['', 'Running cost per month by category', 'Metric Running cost', /^in running costs over/],
			[
				'?split=fuelType&inc=all',
				'Total cost per month by fuel type',
				'Metric Total cost',
				/^in all costs over/
			],
			[
				'?split=none&compare=prevYear',
				'Running cost per month, against the year before',
				'Compare The year before',
				/^in running costs over/
			],
			[
				'?metric=mpg&per=quarter&split=vehicle',
				'Fuel efficiency per quarter by car',
				'By Quarter',
				/^on average over the last 12 months for your two cars\.$/
			]
		];
		for (const [search, heading, chip, sentence] of views) {
			await page.goto(`/analytics${search}`);
			await expect(page.getByRole('heading', { name: heading })).toBeVisible();
			await expect(page.getByRole('button', { name: chip })).toBeVisible();
			await expect(page.getByText(sentence)).toBeVisible();
		}
	});

	test('drill down from a month to its expenses', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics');
		await page.mouse.move(640, 600);

		await page
			.getByRole('heading', { name: 'Running cost per month by category' })
			.scrollIntoViewIfNeeded();
		const chart = page
			.getByRole('img', { name: /Running cost per month by category/ })
			.and(page.locator('[tabindex="0"]'));
		await chart.focus();
		await page.keyboard.press('ArrowRight');
		await page.keyboard.press('Enter');

		const panel = page.getByRole('dialog');
		await expect(panel.getByRole('heading', { name: AUGUST })).toBeVisible();
		await expect(page).toHaveURL(new RegExp(`sel=${MOCK_YEAR}-08`));
		const largest = panel.getByRole('list', { name: 'Largest expenses' });
		await expect(largest.getByText('Brake pads')).toBeVisible();
		await expect(largest.getByText('Fuel & charging')).toBeVisible();
		await expect(panel.getByRole('list', { name: 'Split of this period' })).toBeVisible();
		await expect(panel.getByRole('link', { name: /Open in Expenses/ })).toHaveAttribute(
			'href',
			new RegExp(
				`category=fuel%2Cmaintenance%2Cregulatory%2Cenhancement%2Cmisc&startDate=${MOCK_YEAR}-08-01&endDate=${MOCK_YEAR}-08-31`
			)
		);
		await expect(page.getByRole('navigation', { name: 'Drill path' })).toContainText(AUGUST);

		await page.keyboard.press('Escape');
		await expect(panel).toBeHidden();
		await expect(page).not.toHaveURL(/sel=/);
		await expect(chart).toBeFocused();
	});

	test('split by car draws a bar panel per car, and a bar drills into that car', async ({
		page
	}) => {
		await mockAnalytics(page);
		await page.goto('/analytics?split=vehicle');
		await page.mouse.move(640, 600);
		const panels = page.getByRole('region', { name: 'Running cost per month by car' });
		await expect(panels.getByRole('heading', { level: 3 })).toHaveCount(2);
		await expect(panels).toContainText(/One \$0 – \$[\d,]+ scale for every car/);

		await panels
			.getByRole('heading', { level: 3 })
			.first()
			.evaluate(e => e.scrollIntoView({ block: 'start' }));
		const first = panels
			.getByRole('img', { name: /^2020 Toyota Camry:/ })
			.and(page.locator('[tabindex="0"]'));
		await first.focus();
		await page.keyboard.press('ArrowRight');
		await page.keyboard.press('Enter');
		await expect(page).toHaveURL(/seg=vehicle-camry/);
		await expect(page.getByRole('dialog').getByRole('heading').first()).toContainText(
			'2020 Toyota Camry'
		);

		await page
			.getByRole('dialog')
			.getByRole('button', { name: /^All cars in / })
			.click();
		await expect(page).not.toHaveURL(/seg=/);
		await expect(page).toHaveURL(/sel=/);
		const showOnly = page.getByRole('dialog').getByRole('button', { name: 'Show only' }).first();
		await expect(showOnly).toBeFocused();
		await showOnly.click();
		await expect(page).toHaveURL(/cars=vehicle-/);
		await expect(page).not.toHaveURL(/sel=/);
	});

	test('a tag bar takes its value from the expenses, counted once', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto(`/analytics?split=tag&sel=${MOCK_YEAR}-08`);
		const panel = page.getByRole('dialog');
		await expect(panel.getByRole('heading', { name: AUGUST })).toBeVisible();
		await expect(panel.getByText('$230.00', { exact: true })).toBeVisible();
		await expect(panel.getByText(/below your average|above your average/)).toHaveCount(0);
	});

	test('a selection that no longer matches a bar opens nothing', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics?split=vehicle&sel=1999-01&seg=gone');
		const path = page.getByRole('navigation', { name: 'Drill path' });
		await expect(path).toContainText('Select a bar or point to see its expenses');
		await expect(path.getByRole('button', { name: 'Last 12 months' })).toHaveCount(0);
		await expect(page.getByRole('dialog')).toHaveCount(0);
	});

	test('an insight card loads the chart that proves it', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics');
		await page.mouse.move(640, 600);
		const insights = page.getByRole('region', { name: 'Things we noticed' });
		await insights.scrollIntoViewIfNeeded();
		await expect(insights.getByText('150 days')).toBeVisible();
		await insights.getByRole('button', { name: 'Show in chart: Repair-free streak' }).click();
		await expect(page).toHaveURL(/range=all/);
		await expect(page).toHaveURL(/cars=vehicle-civic/);
		await expect(
			page.getByRole('heading', { name: 'Running cost per month by category' })
		).toBeVisible();
	});

	test('the record month card opens that month in the drill-down panel', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics');
		await page.mouse.move(640, 600);
		const insights = page.getByRole('region', { name: 'Things we noticed' });
		await insights.scrollIntoViewIfNeeded();
		await insights.getByRole('button', { name: 'Show in chart: Record month' }).click();
		await expect(page).toHaveURL(new RegExp(`sel=${MOCK_YEAR}-08`));
		await expect(page.getByRole('dialog').getByRole('heading', { name: AUGUST })).toBeVisible();
	});

	test('each car on its own draws one panel per car on a shared scale', async ({ page }) => {
		await mockAnalytics(page);
		await page.goto('/analytics?metric=costPerDistance&compare=cars');
		await page.mouse.move(640, 600);
		const panels = page.getByRole('region', { name: /each car on its own/ });
		await expect(panels).toBeVisible();
		await expect(panels.getByRole('heading', { level: 3 })).toHaveCount(2);
		await expect(panels).toContainText('The dashed line is the fleet average');
		await expect(page).toHaveURL(/compare=cars/);

		await panels
			.getByRole('heading', { level: 3 })
			.first()
			.evaluate(e => e.scrollIntoView({ block: 'start' }));
		const first = panels
			.getByRole('img', { name: /^2020 Toyota Camry:/ })
			.and(page.locator('[tabindex="0"]'));
		await first.focus();
		await expect(first).toBeFocused();
		await page.keyboard.press('ArrowRight');
		await page.keyboard.press('Enter');
		await expect(page).toHaveURL(/seg=vehicle-camry/);
		await expect(page.getByRole('dialog').getByRole('heading').first()).toContainText(
			'2020 Toyota Camry'
		);
	});

	test('a failed per-car average shows an error with Retry, not an empty range', async ({
		page
	}) => {
		await mockAnalytics(page);
		let failing = true;
		let release = () => {};
		let held = Promise.resolve();
		await page.route(
			url =>
				url.pathname === '/api/v1/analytics/query' && url.searchParams.get('interval') === 'none',
			async route => {
				await held;
				return failing
					? route.fulfill({
							status: 500,
							contentType: 'application/json',
							body: JSON.stringify({ success: false, error: { message: 'Server error' } })
						})
					: route.fallback();
			}
		);
		await page.goto('/analytics?metric=costPerDistance&compare=cars');
		await page.mouse.move(640, 600);
		const panels = page.getByRole('region', { name: /each car on its own/ });
		const failure = panels.getByText("Couldn't work out each car's average");
		await expect(failure).toBeVisible();
		await expect(panels.getByText('No data in this range')).toHaveCount(0);
		await expect(panels.getByText('Average not available')).toHaveCount(2);

		held = new Promise(resolve => (release = resolve));
		await panels.getByRole('button', { name: 'Retry' }).click();
		await expect(panels.getByRole('button', { name: 'Retrying…' })).toBeVisible();
		release();
		await expect(panels.getByRole('button', { name: 'Retry' })).toBeFocused();
		await expect(failure).toBeVisible();

		failing = false;
		await panels.getByRole('button', { name: 'Retry' }).click();
		await expect(failure).toHaveCount(0);
		await expect(panels.getByText(/^Average /)).toHaveCount(2);
		await expect(panels.getByText('Average not available')).toHaveCount(0);
		await expect(panels.getByRole('heading', { level: 2 })).toBeFocused();
	});

	test('services sit in a lane above the chart, reachable by keyboard and listed in Table view', async ({
		page
	}, testInfo) => {
		const requests: URLSearchParams[] = [];
		await mockAnalytics(page, requests);
		await page.goto('/analytics');
		await page.mouse.move(640, 600);
		await expect.poll(() => requests.at(-1)?.get('annotations')).toBe('services,trips');
		await page
			.getByRole('heading', { name: 'Running cost per month by category', level: 2 })
			.last()
			.scrollIntoViewIfNeeded();
		const lane = page.getByRole('group', { name: /Services and trips: 1 marker/ });
		await lane.focus();
		await expect(lane).toBeFocused();
		await page.keyboard.press('ArrowRight');
		await expect(
			page.getByText(/: Brake pads\. 2020 Toyota Camry, \$300\.00 1 of 1\./)
		).toBeAttached();
		const laneScan = await scanA11y(page, testInfo, 'annotation-lane');
		expect(laneScan.ids).toEqual([]);
		await page.getByRole('button', { name: 'Table', exact: true }).first().click();
		const events = page.getByRole('region', { name: /Services and trips/ });
		await expect(events).toContainText('Brake pads: 2020 Toyota Camry, $300.00');
		await expect(events).toContainText('2 trips, 42 mi');
		const tableScan = await scanA11y(page, testInfo, 'annotation-events');
		expect(tableScan.ids).toEqual([]);
	});
});
