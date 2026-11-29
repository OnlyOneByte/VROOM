import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];
const BLOCKING = new Set(['serious', 'critical']);
const API = process.env['A11Y_API_URL'] ?? 'http://127.0.0.1:3001';
const FREEZE_MOTION = '*,*::before,*::after{transition:none!important;animation:none!important}';

const LAYOUTS = [
	{ label: 'phone', width: 375, height: 812 },
	{ label: 'desktop', width: 1280, height: 900 }
] as const;

interface Garage {
	vehicleId: string;
	expenseId: string;
	fillUpId: string;
}

type Target = { name: string; path: (g: Garage) => string; tabs?: boolean };

const CORE_PAGES: Target[] = [
	{ name: 'dashboard', path: () => '/dashboard' },
	{ name: 'garage', path: () => '/vehicles' },
	{ name: 'vehicle', path: g => `/vehicles/${g.vehicleId}`, tabs: true },
	{ name: 'add expense', path: () => '/expenses/new' },
	{ name: 'add fill-up', path: () => '/expenses/new?category=fuel' },
	{ name: 'edit expense', path: g => `/expenses/${g.expenseId}/edit` },
	{ name: 'edit fill-up', path: g => `/expenses/${g.fillUpId}/edit` },
	{ name: 'reminders', path: () => '/reminders' },
	{ name: 'analytics', path: () => '/analytics', tabs: true },
	{ name: 'insurance', path: () => '/insurance' },
	{ name: 'settings', path: () => '/settings' }
];

async function drawChartsOnLoad(page: Page) {
	await page.addInitScript(() => {
		class OnScreen {
			constructor(
				private readonly callback: ConstructorParameters<typeof IntersectionObserver>[0]
			) {}
			observe(target: Element) {
				const entry = {
					isIntersecting: true,
					intersectionRatio: 1,
					target
				} as IntersectionObserverEntry;
				queueMicrotask(() => this.callback([entry], this as unknown as IntersectionObserver));
			}
			unobserve() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		}
		window.IntersectionObserver = OnScreen as unknown as typeof IntersectionObserver;
	});
}

async function openDemoGarage(page: Page): Promise<Garage> {
	await drawChartsOnLoad(page);
	await page.goto('/');
	await page.getByRole('button', { name: 'See a demo garage' }).click();
	await page.waitForURL(url => url.pathname === '/dashboard', { timeout: 60_000 });
	const vehicles = (await (await page.request.get(`${API}/api/v1/vehicles`)).json()) as {
		data: { id: string }[];
	};
	const expenses = (await (await page.request.get(`${API}/api/v1/expenses?limit=50`)).json()) as {
		data: { id: string; category: string }[];
	};
	const fillUp = expenses.data.find(e => e.category === 'fuel');
	const other = expenses.data.find(e => e.category !== 'fuel');
	const vehicleId = vehicles.data[0]?.id;
	if (!vehicleId || !fillUp || !other) throw new Error('The demo garage has no car or expenses');
	return { vehicleId, expenseId: other.id, fillUpId: fillUp.id };
}

const UNDRAWN_CHART = 'main [data-slot="skeleton"]';

async function drawEveryChart(page: Page) {
	await page.evaluate(() => {
		for (const details of document.querySelectorAll<HTMLDetailsElement>('main details'))
			details.open = true;
	});
	const undrawn = page.locator(UNDRAWN_CHART).filter({ visible: true });
	for (let pass = 0; pass < 30 && (await undrawn.count()) > 0; pass++) {
		await undrawn
			.first()
			.focus()
			.catch(() => undefined);
		await page.waitForTimeout(100);
	}
	await expect(undrawn, 'every chart is drawn before the scan').toHaveCount(0);
	await page.waitForLoadState('networkidle');
}

async function settled(page: Page) {
	const panel = page.locator('main [role="tabpanel"][data-state="active"]');
	if ((await panel.count()) > 0) await expect(panel).not.toBeEmpty();
	await page.waitForLoadState('networkidle');
	await expect(
		page.locator('main [data-slot="skeleton"]:not([role])').filter({ visible: true }),
		'the page has finished loading'
	).toHaveCount(0);
}

async function blockingViolations(page: Page, testInfo: TestInfo, label: string) {
	await settled(page);
	await expect
		.poll(
			() =>
				page
					.locator('main')
					.getByText(/Couldn.t load/)
					.evaluateAll(els =>
						els.map(el => el.parentElement?.parentElement?.textContent?.replace(/\s+/g, ' ').trim())
					),
			{ message: `${label} shows its data, not a load error` }
		)
		.toEqual([]);
	await drawEveryChart(page);
	await page.addStyleTag({ content: FREEZE_MOTION });
	const { violations } = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
	await testInfo.attach(`axe-${label}.json`, {
		body: JSON.stringify(violations, null, 2),
		contentType: 'application/json'
	});
	return violations
		.filter(v => BLOCKING.has(v.impact ?? ''))
		.map(v => `${label}: ${v.id} (${v.impact}, ${v.nodes.length}) ${v.nodes[0]?.target.join(' ')}`);
}

for (const layout of LAYOUTS) {
	for (const scheme of ['light', 'dark'] as const) {
		test.describe(`core pages, ${layout.label} ${scheme}`, () => {
			test.use({ viewport: { width: layout.width, height: layout.height }, colorScheme: scheme });

			for (const target of CORE_PAGES) {
				test(`${target.name} has no serious or critical axe violations`, async ({
					page
				}, testInfo) => {
					const garage = await openDemoGarage(page);
					await page.goto(target.path(garage));
					await expect(page.locator('main')).toBeVisible();
					if (!target.tabs) {
						expect(await blockingViolations(page, testInfo, target.name)).toEqual([]);
						return;
					}
					const tabs = page.locator('main [role="tab"]');
					await expect(tabs.first()).toBeVisible();
					const found: string[] = [];
					for (let i = 0; i < (await tabs.count()); i++) {
						const tab = (await tabs.nth(i).textContent())?.trim() ?? String(i);
						await tabs.nth(i).click();
						await expect(tabs.nth(i)).toHaveAttribute('aria-selected', 'true');
						found.push(...(await blockingViolations(page, testInfo, `${target.name} [${tab}]`)));
					}
					expect(found).toEqual([]);
				});
			}
		});
	}
}
