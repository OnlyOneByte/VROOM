import { type Page, expect, test } from '@playwright/test';
import { VEHICLE_CAMRY, addSessionCookie } from './support/mock-api';
import { mockAnalytics } from './support/mock-analytics';
import { mockChartData, mockFinancedVehicle } from './support/chart-fixtures';

interface Result {
	view: string;
	chart: string;
	textAlternative: boolean;
	keyboard: boolean | null;
	table: boolean | null;
}

const KNOWN_GAPS = new Set<string>();

const MUST_DRAW: Record<string, string[]> = { 'Vehicle: Overview': ['dial 1'] };

const RANGE = /\d[^;,]*?\b(?:to|of)\b[^;,]*?\d|\d\s*[–-]\s*\d/i;

const done = (r: Result) => r.textAlternative && r.keyboard !== false && r.table !== false;

async function openGroups(page: Page) {
	const closed = page.locator('details:not([open]) > summary:visible');
	while ((await closed.count()) > 0) await closed.first().click();
}

async function inventory(page: Page, view: string): Promise<Result[]> {
	await openGroups(page);
	const results: Result[] = [];
	const cards = page.locator('[data-chart-card]:visible');
	const count = await cards.count();
	for (let i = 0; i < count; i++) {
		const card = cards.nth(i);
		const chart = (await card.getAttribute('data-chart-card')) ?? '';
		await card.scrollIntoViewIfNeeded();
		await card.focus().catch(() => undefined);
		await card.dispatchEvent('focusin');
		const plot = card.locator('[role="img"][tabindex="0"]').first();
		const hasPlot = await plot.isVisible().catch(() => false);
		const label = hasPlot ? ((await plot.getAttribute('aria-label')) ?? '') : '';
		let keyboard = false;
		if (hasPlot) {
			await plot.focus();
			await page.keyboard.press('ArrowRight');
			const live = plot.locator('xpath=following-sibling::*[@aria-live][1]');
			keyboard = ((await live.textContent().catch(() => '')) ?? '').trim().length > 0;
			await page.keyboard.press('Escape');
		}
		let table = false;
		const toggle = card.getByRole('group', { name: /^Show .* as$/ });
		if (await toggle.isVisible().catch(() => false)) {
			await toggle.getByRole('button', { name: 'Table' }).click();
			table = (await card.locator('table tbody tr').count()) > 0;
			await toggle.getByRole('button', { name: 'Chart' }).click();
		}
		results.push({ view, chart, textAlternative: label.trim().length > 0, keyboard, table });
	}
	const dials = page.locator('[data-slot="dial"]:visible');
	for (let i = 0; i < (await dials.count()); i++) {
		const label = (await dials.nth(i).getAttribute('aria-label')) ?? '';
		const valueAndRange = /\d/.test(label) && RANGE.test(label);
		results.push({
			view,
			chart: `dial ${i + 1}`,
			textAlternative: valueAndRange,
			keyboard: null,
			table: null
		});
	}
	return results;
}

const EXPLORE_VARIANTS: Array<[string, string]> = [
	['bars', 'split=none'],
	['grouped', 'split=tag'],
	['line', 'metric=mpg'],
	['compare', 'compare=prevPeriod'],
	['ranking', 'per=none'],
	['car panels', 'split=vehicle'],
	['car line panels', 'metric=mpg&compare=cars']
];

const VIEWS: Array<{ view: string; open: (page: Page) => Promise<void> }> = [
	{ view: 'Dashboard', open: page => page.goto('/dashboard').then(() => undefined) },
	...['Explore', 'Fuel & charging', 'Cross-vehicle', 'Per-vehicle', 'Year in review'].map(tab => ({
		view: `Analytics: ${tab}`,
		open: async (page: Page) => {
			await page.goto('/analytics');
			await page.getByRole('tab', { name: tab, exact: true }).click();
		}
	})),
	...EXPLORE_VARIANTS.map(([name, query]) => ({
		view: `Analytics: Explore ${name}`,
		open: (page: Page) => page.goto(`/analytics?${query}`).then(() => undefined)
	})),
	...['Overview', 'Expenses', 'Odometer', 'Finance'].map(tab => ({
		view: `Vehicle: ${tab}`,
		open: async (page: Page) => {
			if (tab === 'Finance') await mockFinancedVehicle(page);
			await page.goto(`/vehicles/${VEHICLE_CAMRY.id}`);
			await page.getByRole('tab', { name: tab, exact: true }).click();
		}
	}))
];

test.describe('Chart accessibility inventory', () => {
	test.beforeEach(async ({ context }) => {
		await addSessionCookie(context);
	});

	for (const { view, open } of VIEWS) {
		test(`${view}: every chart has a text alternative, arrow-key points and a table`, async ({
			page
		}, testInfo) => {
			await mockAnalytics(page);
			await mockChartData(page);
			await open(page);
			await page.waitForLoadState('networkidle');
			const results = await inventory(page, view);
			await testInfo.attach('chart-a11y.json', {
				body: JSON.stringify(results, null, 2),
				contentType: 'application/json'
			});
			console.log(`[chart-a11y] ${JSON.stringify(results)}`);
			expect(results.length).toBeGreaterThan(0);
			const names = results.map(r => r.chart);
			expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
			for (const name of MUST_DRAW[view] ?? []) expect(names).toContain(name);
			const known = (r: Result) => KNOWN_GAPS.has(`${r.view} › ${r.chart}`);
			expect(results.filter(r => !done(r) && !known(r))).toEqual([]);
			expect(results.filter(r => done(r) && known(r))).toEqual([]);
		});
	}
});
