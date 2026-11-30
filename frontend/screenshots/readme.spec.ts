import { expect, test, type Page } from '@playwright/test';

const OUT = process.env['SHOTS_OUT'] ?? '../docs/screenshots';
const API = process.env['SHOTS_API_URL'] ?? 'http://127.0.0.1:3001';
const HIDE_DEMO_BANNER = '[data-testid="demo-banner"]{display:none!important}';

const DESKTOP = { width: 1280, height: 900 };
const EXPLORE = { width: 1280, height: 1050 };
const PHONE = { width: 375, height: 812 };
const GIF = { width: 1280, height: 760 };

async function openDemoGarage(page: Page) {
	await page.addInitScript(() => {
		class OnScreen {
			constructor(
				private readonly callback: ConstructorParameters<typeof IntersectionObserver>[0]
			) {}
			observe(target: Element) {
				const entry = { isIntersecting: true, intersectionRatio: 1, target };
				queueMicrotask(() =>
					this.callback(
						[entry as IntersectionObserverEntry],
						this as unknown as IntersectionObserver
					)
				);
			}
			unobserve() {}
			disconnect() {}
			takeRecords() {
				return [];
			}
		}
		window.IntersectionObserver = OnScreen as unknown as typeof IntersectionObserver;
	});
	await page.goto('/');
	await page.getByRole('button', { name: 'See a demo garage' }).click();
	await page.waitForURL(url => url.pathname === '/dashboard', { timeout: 60_000 });
}

async function settled(page: Page) {
	await page.waitForLoadState('networkidle');
	await expect(page.locator('main [data-slot="skeleton"]').filter({ visible: true })).toHaveCount(
		0
	);
	await page.addStyleTag({ content: HIDE_DEMO_BANNER });
	await page.waitForTimeout(1500);
}

async function shoot(page: Page, name: string, scheme: string) {
	await settled(page);
	const suffix = scheme === 'dark' ? '-dark' : '';
	await page.screenshot({ path: `${OUT}/${name}${suffix}.png` });
}

async function loanCar(page: Page): Promise<string> {
	const res = await page.request.get(`${API}/api/v1/vehicles`);
	const { data } = (await res.json()) as { data: { id: string; nickname?: string }[] };
	const car = data.find(v => v.nickname === 'Daily Driver') ?? data[0];
	if (!car) throw new Error('The demo garage has no cars');
	return car.id;
}

for (const scheme of ['light', 'dark'] as const) {
	test.describe(`README screenshots, ${scheme}`, () => {
		test.use({ colorScheme: scheme });

		test('dashboard', async ({ page }) => {
			await page.setViewportSize(DESKTOP);
			await openDemoGarage(page);
			await shoot(page, 'dashboard', scheme);
		});

		test('dashboard on a phone', async ({ page }) => {
			await page.setViewportSize(PHONE);
			await openDemoGarage(page);
			await shoot(page, 'dashboard-mobile', scheme);
		});

		test('vehicle finance', async ({ page }) => {
			await page.setViewportSize(DESKTOP);
			await openDemoGarage(page);
			await page.goto(`/vehicles/${await loanCar(page)}`);
			await page.getByRole('tab', { name: /Finance/ }).click();
			await shoot(page, 'vehicle-finance', scheme);
		});

		test('analytics', async ({ page }) => {
			await page.setViewportSize(EXPLORE);
			await openDemoGarage(page);
			await page.goto('/analytics');
			await shoot(page, 'analytics', scheme);
		});

		test('add expense frames', async ({ page }) => {
			await page.setViewportSize(GIF);
			await openDemoGarage(page);
			await page.goto('/expenses/new');
			await settled(page);
			const frames = new Frames(page, `add-expense${scheme === 'dark' ? '-dark' : ''}`);
			await frames.take(2);
			const amount = page.getByRole('spinbutton', { name: /Amount/ });
			for (const part of ['8', '89', '89.5', '89.50']) {
				await amount.fill(part);
				await frames.take();
			}
			await page.getByRole('radio', { name: 'Maintenance' }).click();
			await frames.take(2);
			await page.getByRole('button', { name: /More details/ }).click();
			await frames.take();
			await page.getByRole('spinbutton', { name: /Odometer/ }).fill('41250');
			await frames.take();
			await page.getByRole('textbox', { name: /Description/ }).fill('Oil change and tire rotation');
			await frames.take(4);
		});
	});
}

const INSTALL_OUT = process.env['SHOTS_INSTALL_OUT'] ?? 'static/screenshots';

for (const [form, viewport, scale] of [
	['narrow', { width: 360, height: 640 }, 3],
	['wide', { width: 1280, height: 720 }, 1.5]
] as const) {
	test.describe(`install screenshot, ${form}`, () => {
		test.use({ colorScheme: 'light', viewport, deviceScaleFactor: scale });

		test('dashboard', async ({ page }) => {
			await openDemoGarage(page);
			await settled(page);
			await page.screenshot({ path: `${INSTALL_OUT}/dashboard-${form}.png` });
		});
	});
}

class Frames {
	private count = 0;
	constructor(
		private readonly page: Page,
		private readonly name: string
	) {}
	async take(hold = 1) {
		await this.page.waitForTimeout(250);
		for (let i = 0; i < hold; i++) {
			const n = String(++this.count).padStart(2, '0');
			await this.page.screenshot({ path: `${OUT}/frames/${this.name}-${n}.png` });
		}
	}
}
