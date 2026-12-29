import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { test, expect, type Locator, type Page, type TestInfo } from '@playwright/test';
import { scanA11y } from './support/axe';
import {
	addSessionCookie,
	E2E_USER,
	fulfillData,
	mockApi,
	mockServerAdmin
} from './support/mock-api';
import { THEME_REGISTRY, DEFAULT_THEME_ID } from '../src/lib/theme/theme-registry';

const PREVIEW = process.env['E2E_TARGET'] === 'preview';
const SERVED_SERVICE_WORKERS = [
	'.svelte-kit/output/client/service-worker.js',
	'build/client/service-worker.js'
];
const needsRealBundle = () =>
	test.skip(!PREVIEW, 'needs the production bundle; run with E2E_TARGET=preview');

test.describe('PWA surface', () => {
	test.beforeEach(async ({ page }) => {
		await mockApi(page, { authenticated: false });
	});

	test('serves a valid web app manifest', async ({ page }) => {
		needsRealBundle();
		await page.goto('/');

		const manifestLink = page.locator('link[rel="manifest"]');
		await expect(manifestLink).toHaveCount(1);

		const href = await manifestLink.getAttribute('href');
		expect(href).toBeTruthy();

		const response = await page.request.get(href!);
		expect(response.ok()).toBeTruthy();

		const manifest = await response.json();
		expect(manifest.name).toBe('VROOM Car Tracker');
		expect(manifest.short_name).toBe('VROOM');
		expect(manifest.start_url).toBeTruthy();
		expect(manifest.display).toBe('standalone');
		expect(manifest.icons.length).toBeGreaterThan(0);
	});

	test('the manifest offers narrow and wide install screenshots at their real sizes', async ({
		page
	}) => {
		needsRealBundle();
		await page.goto('/');
		const href = await page.locator('link[rel="manifest"]').getAttribute('href');
		const manifest = await (await page.request.get(href!)).json();
		const shots = manifest.screenshots as { src: string; sizes: string; form_factor: string }[];

		expect(shots.map(shot => shot.form_factor).sort()).toEqual(['narrow', 'wide']);
		for (const shot of shots) {
			const response = await page.request.get(shot.src);
			expect(response.ok()).toBeTruthy();
			const png = await response.body();
			const [width, height] = shot.sizes.split('x').map(Number);
			expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
			expect(shot.form_factor === 'wide' ? width! > height! : height! > width!).toBe(true);
		}
	});

	test('registers a service worker', async ({ page }) => {
		needsRealBundle();
		await page.goto('/');

		const registered = await page.evaluate(async () => {
			if (!('serviceWorker' in navigator)) return 'unsupported';
			const ready = navigator.serviceWorker.ready.then(r => (r ? 'ready' : 'no-registration'));
			const timeout = new Promise<string>(resolve => setTimeout(() => resolve('timeout'), 15000));
			return Promise.race([ready, timeout]);
		});

		expect(registered).toBe('ready');
	});

	test('the service worker precaches the static assets for offline use', async ({ page }) => {
		needsRealBundle();
		await page.goto('/');

		const cachedAssets = await page.evaluate(async () => {
			if (!('serviceWorker' in navigator) || !('caches' in window)) return null;
			await navigator.serviceWorker.ready;
			const names = await caches.keys();
			const urls: string[] = [];
			for (const name of names) {
				const keys = await (await caches.open(name)).keys();
				urls.push(...keys.map(request => new URL(request.url).pathname));
			}
			return urls;
		});

		expect(cachedAssets).not.toBeNull();
		expect(cachedAssets!.some(path => path.endsWith('.js'))).toBe(true);
		expect(cachedAssets!.filter(path => path.startsWith('/screenshots/'))).toEqual([]);
	});

	test('offers one reload, without reloading by itself, when a new version is deployed', async ({
		page
	}) => {
		needsRealBundle();
		await page.goto('/');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.evaluate(() => Object.assign(window, { e2eBeforeDeploy: true }));
		const deployed = (route: import('@playwright/test').Route) =>
			route.fulfill({ json: { version: 'next-deploy' } });
		await page.route('**/_app/version.json', deployed);

		await page.evaluate(() => window.dispatchEvent(new Event('focus')));
		const prompt = page.getByText('A new version of VROOM is ready.');
		await expect(prompt).toBeVisible();
		await page.evaluate(() => window.dispatchEvent(new Event('focus')));
		await expect(prompt).toHaveCount(1);
		expect(await page.evaluate(() => 'e2eBeforeDeploy' in window)).toBe(true);

		await page.unroute('**/_app/version.json', deployed);
		await page.getByRole('button', { name: 'Reload' }).click();
		await page.waitForFunction(() => !('e2eBeforeDeploy' in window));
		await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
		await expect(prompt).toBeHidden();
	});

	test('a new service worker taking over asks before reloading the tab', async ({ page }) => {
		needsRealBundle();
		test.skip(
			test.info().project.name !== 'chromium',
			'edits the served service worker, so only one project may run it at a time'
		);
		await page.goto('/');
		await page.evaluate(() => navigator.serviceWorker.ready);
		await page.evaluate(() => Object.assign(window, { e2eBeforeDeploy: true }));
		await page.route('**/_app/version.json', route =>
			route.fulfill({ json: { version: 'next-deploy' } })
		);
		const served = SERVED_SERVICE_WORKERS.filter(file => existsSync(file));
		const originals = served.map(file => readFileSync(file, 'utf8'));
		try {
			served.forEach((file, i) => writeFileSync(file, `${originals[i]}\nself.e2eNext = 1;`));
			const next = await page.request.get('/service-worker.js');
			expect(await next.text()).toContain('self.e2eNext = 1;');

			await page.evaluate(async () => {
				const registration = await navigator.serviceWorker.getRegistration();
				await registration?.update();
			});

			await expect(page.getByText('A new version of VROOM is ready.')).toBeVisible();
			expect(await page.evaluate(() => 'e2eBeforeDeploy' in window)).toBe(true);
		} finally {
			served.forEach((file, i) => writeFileSync(file, originals[i]!));
		}
	});

	test('declares the install meta tags exactly once', async ({ page }) => {
		await page.goto('/');

		await expect(page.locator('meta[name="theme-color"]')).toHaveCount(1);
		const viewport = page.locator('meta[name="viewport"]');
		await expect(viewport).toHaveCount(1);
		await expect(viewport).toHaveAttribute('content', /width=device-width/);
		await expect(viewport).toHaveAttribute('content', /viewport-fit=cover/);
		await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveCount(1);
	});

	test('shows the offline badge when the browser goes offline', async ({ page }) => {
		await page.goto('/');

		const offlineBadge = page.getByText('Offline', { exact: true });
		await expect(async () => {
			await page.evaluate(() => window.dispatchEvent(new Event('offline')));
			await expect(offlineBadge).toBeVisible({ timeout: 1000 });
		}).toPass({ timeout: 20_000 });

		await page.evaluate(() => window.dispatchEvent(new Event('online')));
		await expect(offlineBadge).toBeHidden();
	});
});

test.describe('Responsive layout', () => {
	test.beforeEach(async ({ page }) => {
		await mockApi(page, { authenticated: false });
	});

	for (const [name, viewport] of [
		['mobile', { width: 375, height: 667 }],
		['tablet', { width: 768, height: 1024 }]
	] as const) {
		test(`the landing page has no horizontal overflow on ${name}`, async ({ page }) => {
			await page.setViewportSize(viewport);
			await page.goto('/');
			await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();

			const overflow = await page.evaluate(
				() => document.documentElement.scrollWidth - window.innerWidth
			);
			expect(overflow).toBeLessThanOrEqual(1);
		});
	}

	test('the authenticated shell has a phone bottom bar, and More opens the rest', async ({
		page,
		context
	}) => {
		await addSessionCookie(context);
		await mockApi(page);
		await page.setViewportSize({ width: 375, height: 667 });

		await page.goto('/dashboard');

		const bar = page.getByRole('navigation', { name: 'Main' });
		await expect(bar.getByRole('link', { name: 'Log', exact: true })).toBeVisible();
		await expect(bar.getByRole('link', { name: 'Add expense' })).toBeInViewport();
		await bar.getByRole('button', { name: 'More' }).click();
		const more = page.getByRole('dialog', { name: 'More' });
		await expect(more.getByRole('link', { name: 'Insurance' })).toBeVisible();
		await page.keyboard.press('Escape');
		await expect(more).toBeHidden();
	});
});

test.describe('Choosing the assistant provider', () => {
	const assistant = (id: string, displayName: string, createdAt: string) => ({
		id,
		domain: 'llm',
		providerType: 'anthropic',
		displayName,
		status: 'active',
		config: { model: 'claude-3-5-sonnet-latest' },
		createdAt
	});

	const layouts = [
		{ name: 'phone', width: 375, height: 667, providers: 2 },
		{ name: 'phone landscape', width: 812, height: 375, providers: 2 },
		{ name: 'desktop', width: 1280, height: 560, providers: 2 },
		{ name: 'phone landscape, four providers', width: 812, height: 375, providers: 4 },
		{ name: 'desktop, six providers', width: 1280, height: 560, providers: 6 }
	];
	const providers = [
		assistant('llm-old', 'Work Claude', '2026-01-01T00:00:00.000Z'),
		assistant('llm-new', 'Home Claude', '2026-02-01T00:00:00.000Z'),
		assistant('llm-road', 'Road Claude', '2026-03-01T00:00:00.000Z'),
		assistant('llm-spare', 'Spare Claude', '2026-04-01T00:00:00.000Z'),
		assistant('llm-trip', 'Trip Claude', '2026-05-01T00:00:00.000Z'),
		assistant('llm-shop', 'Shop Claude', '2026-06-01T00:00:00.000Z')
	];
	for (const layout of layouts)
		for (const reducedMotion of ['no-preference', 'reduce'] as const) {
			test(`the confirmation toast leaves the provider it names in view (${layout.name}, motion: ${reducedMotion})`, async ({
				page,
				context
			}) => {
				await page.emulateMedia({ reducedMotion });
				await addSessionCookie(context);
				await mockApi(page);
				await page.route(
					url => url.pathname === '/api/v1/providers',
					route =>
						fulfillData(
							route,
							new URL(route.request().url()).searchParams.get('domain') === 'llm'
								? providers.slice(0, layout.providers)
								: []
						)
				);
				await page.route(
					url => url.pathname === '/api/v1/providers/catalog',
					route => fulfillData(route, [])
				);
				await page.setViewportSize({ width: layout.width, height: layout.height });
				await page.goto('/settings/ai');

				const row = page.getByTestId('llm-provider-row').filter({ hasText: 'Home Claude' });
				const start = await row.evaluate(el => {
					const bar = document.querySelector('nav[aria-label="Main"]')?.getBoundingClientRect();
					const bottom = bar && bar.top > window.innerHeight / 2 ? bar.top : window.innerHeight;
					window.scrollBy(0, el.getBoundingClientRect().bottom - bottom);
					const atBottom = Math.abs(bottom - el.getBoundingClientRect().bottom) < 2;
					const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
					return { atBottom, atMaxScroll: window.scrollY >= maxScroll - 1 };
				});
				if (layout.providers > 2) {
					expect(start.atBottom, 'the row starts at the bottom of the screen').toBe(true);
				} else {
					expect(
						start.atBottom || start.atMaxScroll,
						'the row starts as low on the screen as the page allows'
					).toBe(true);
				}
				await row.getByRole('button', { name: 'Use for the assistant' }).click();
				const toast = page.locator('[data-sonner-toast]').filter({
					hasText: 'The assistant now uses Home Claude.'
				});
				await expect(toast).toHaveAttribute('data-mounted', 'true');
				await expect(toast).toHaveCount(1);
				await toast.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
				await expect(row).toContainText('Used for the assistant');

				const overlap = () =>
					page.evaluate(() => {
						const shown = [...document.querySelectorAll('[data-sonner-toast]')].find(
							el =>
								el.textContent?.includes('The assistant now uses Home Claude.') &&
								el.getAttribute('data-removed') !== 'true'
						);
						if (!shown) return null;
						const toastBox = shown.getBoundingClientRect();
						const rowBox = [...document.querySelectorAll('[data-testid="llm-provider-row"]')]
							.find(el => el.textContent?.includes('Home Claude'))!
							.getBoundingClientRect();
						const width =
							Math.min(toastBox.right, rowBox.right) - Math.max(toastBox.left, rowBox.left);
						const height =
							Math.min(toastBox.bottom, rowBox.bottom) - Math.max(toastBox.top, rowBox.top);
						return Math.max(0, width) * Math.max(0, height);
					});
				if (reducedMotion === 'reduce') {
					expect(await overlap(), 'the row is moved clear at once, without a smooth scroll').toBe(
						0
					);
				}
				await expect
					.poll(overlap, { message: 'the toast covers part of the provider row it names' })
					.toBe(0);
				await expect(row).toBeInViewport();
			});
		}
});

interface A11yRoute {
	debt: string[];
	anonymous?: true;
	ready: (page: Page) => Locator;
	open?: (page: Page) => Promise<void>;
	mock?: (page: Page) => Promise<void>;
}

async function mockSetupPending(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/auth/me',
		route =>
			fulfillData(route, {
				user: E2E_USER,
				session: { expiresAt: '2099-01-01T00:00:00.000Z' },
				setupPending: true
			})
	);
}

async function mockDeletionPreview(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/auth/deletion',
		route =>
			fulfillData(route, {
				graceDays: 7,
				sharedVehicles: [],
				sharedVehicleCount: 0,
				dueAt: null,
				removes: { vehicles: 2, expenses: 148, photos: 12, trips: 9, insurancePolicies: 1 }
			})
	);
}

async function mockOneStorageProvider(page: Page) {
	await page.route(
		url => url.pathname === '/api/v1/providers/catalog',
		route =>
			fulfillData(route, [
				{
					id: 'google-drive',
					label: 'Google Drive',
					shortLabel: 'Google Drive',
					description: 'Google Drive',
					scope: 'user',
					connect: 'form',
					fields: [],
					secrets: [],
					capability: 'storage',
					features: { photoOnly: false, backupSheets: false }
				}
			])
	);
	await page.route(
		url => url.pathname === '/api/v1/providers',
		route =>
			fulfillData(
				route,
				[null, 'storage'].includes(new URL(route.request().url()).searchParams.get('domain'))
					? [
							{
								id: 'drive',
								domain: 'storage',
								providerType: 'google-drive',
								displayName: 'Family Drive',
								status: 'active',
								config: { accountEmail: 'kim@example.com' },
								createdAt: '2026-01-01T00:00:00.000Z'
							}
						]
					: []
			)
	);
	await page.route(
		url => url.pathname === '/api/v1/photos/orphans',
		route => fulfillData(route, { count: 0 })
	);
}

const signInControl = (page: Page) =>
	page.getByRole('button', { name: /Sign In|Continue with/i }).first();
const pageHeading = (name: string) => (page: Page) => page.getByRole('heading', { name }).first();
const expiredPolicy = (page: Page) => page.getByText(/#SF-1001/).first();

const A11Y_ROUTES: Record<string, A11yRoute> = {
	'/': { anonymous: true, debt: [], ready: pageHeading('What your car really costs.') },
	'/auth': { anonymous: true, debt: [], ready: signInControl },
	'/privacypolicy': { anonymous: true, debt: [], ready: pageHeading('Privacy Policy') },
	'/termsofservice': { anonymous: true, debt: [], ready: pageHeading('Terms of Service') },
	'/dashboard': { debt: [], ready: pageHeading('Dashboard') },
	'/expenses': {
		debt: [],
		ready: page => page.getByText('$45.50').filter({ visible: true }).first()
	},
	'/expenses/new': { debt: [], ready: pageHeading('New expense') },
	'/vehicles': { debt: [], ready: page => page.getByTestId('garage-row').first() },
	'/vehicles/new': { debt: [], ready: pageHeading('Add a vehicle') },
	'/vehicles/vehicle-camry': {
		debt: [],
		ready: page => page.getByRole('tab', { name: 'Insurance' }),
		open: async page => {
			await page.getByRole('tab', { name: 'Insurance' }).click();
			await expect(expiredPolicy(page)).toBeVisible();
		}
	},
	'/analytics': { debt: [], ready: pageHeading('Analytics') },
	'/insurance': { debt: [], ready: expiredPolicy },
	'/insurance/new': { debt: [], ready: page => page.getByLabel('Insurance company *') },
	'/reminders': { debt: [], ready: pageHeading('Reminders') },
	'/reminders/new': { debt: [], ready: pageHeading('New reminder') },
	'/trips': { debt: [], ready: pageHeading('Trips') },
	'/settings': {
		debt: [],
		mock: mockOneStorageProvider,
		ready: page => page.getByText('Family Drive').first()
	},
	'/admin/settings': {
		debt: [],
		mock: mockServerAdmin,
		ready: page => page.getByText('Encryption key for provider secrets')
	},
	'/admin/users': {
		debt: [],
		mock: mockServerAdmin,
		ready: page => page.getByText('morgan@example.com')
	},
	'/admin/roles': {
		debt: [],
		mock: mockServerAdmin,
		ready: page => page.getByRole('button', { name: /^Member/ })
	},
	'/admin/audit': {
		debt: [],
		mock: mockServerAdmin,
		ready: page => page.getByText('Morgan Lee turned off')
	},
	'/admin/health': {
		debt: [],
		mock: mockServerAdmin,
		ready: page => page.getByText('Photo sync')
	},
	'/settings/storage': {
		debt: [],
		mock: mockOneStorageProvider,
		ready: page => page.locator('[data-slot="provider-tile"]').filter({ hasText: 'Family Drive' })
	},
	'/settings/ai': { debt: [], ready: pageHeading('AI helpers') },
	'/setup': {
		debt: [],
		mock: mockSetupPending,
		ready: page => page.getByRole('radio', { name: /Invite only/ })
	},
	'/settings/providers/new': { debt: [], ready: pageHeading('Add storage') },
	'/settings/account': {
		debt: [],
		ready: page => page.getByRole('button', { name: /^More for / }).first()
	},
	'/settings/account/delete': {
		debt: [],
		mock: mockDeletionPreview,
		ready: page => page.getByTestId('delete-account-counts')
	},
	'/settings/display': { debt: [], ready: pageHeading('Look and units') },
	'/settings/data': { debt: [], ready: pageHeading('Your data') },
	'/settings/connections': { debt: [], ready: pageHeading('Connections') },
	'/settings/community': { debt: [], ready: pageHeading('Community comparisons') },
	'/settings/location': { debt: [], ready: pageHeading('Location') },
	'/settings?q=backup': {
		debt: [],
		ready: page => page.getByRole('option', { name: /Backups and storage/ })
	},
	'/no-such-page': { debt: [], ready: pageHeading('Wrong turn') }
};

const attachmentLabel = (route: string) => route.replace(/^\//, '').replace(/\//g, '-') || 'root';

async function expectNoNewViolations(
	page: Page,
	testInfo: TestInfo,
	label: string,
	debt: string[]
) {
	const { ids, violations } = await scanA11y(page, testInfo, label);
	const unexpected = ids.filter(id => !debt.includes(id));
	expect(
		unexpected,
		`new axe violations on ${label} (full detail attached): ${JSON.stringify(
			violations
				.filter(violation => unexpected.includes(violation.id))
				.map(violation => ({
					id: violation.id,
					impact: violation.impact,
					nodes: violation.nodes.map(node => node.target)
				}))
		)}`
	).toEqual([]);
}

test.describe('Accessibility (axe)', () => {
	for (const [route, { debt, anonymous, ready, open, mock }] of Object.entries(A11Y_ROUTES)) {
		test(`${route} has no axe violations beyond its recorded debt`, async ({
			page,
			context
		}, testInfo) => {
			if (!anonymous) await addSessionCookie(context);
			await mockApi(page, { authenticated: !anonymous });
			await mock?.(page);

			await page.goto(route);
			await expect(ready(page)).toBeVisible();
			await open?.(page);

			await expectNoNewViolations(page, testInfo, attachmentLabel(route), debt);

			await expect(page).toHaveURL(url => url.pathname === new URL(route, url).pathname);
		});
	}
});

const NON_DEFAULT_THEMES = Object.keys(THEME_REGISTRY).filter(id => id !== DEFAULT_THEME_ID);

test.describe('Accessibility (axe) — theme palettes', () => {
	test.skip(
		({ browserName }) => browserName !== 'chromium',
		'palette contrast is engine-independent'
	);

	for (const mode of ['dark', 'light'] as const) {
		for (const themeId of mode === 'dark'
			? [DEFAULT_THEME_ID, ...NON_DEFAULT_THEMES]
			: NON_DEFAULT_THEMES) {
			test(`the ${themeId} theme in ${mode} mode has no axe violations`, async ({
				page,
				context
			}, testInfo) => {
				await addSessionCookie(context);
				await page.addInitScript(
					({ modeKey, idKey, id, preference }) => {
						localStorage.setItem(modeKey, preference);
						localStorage.setItem(idKey, id);
					},
					{
						modeKey: 'vroom-theme-preference',
						idKey: 'vroom-theme-id',
						id: themeId,
						preference: mode
					}
				);
				await mockApi(page);

				await page.goto('/dashboard');
				await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
				if (themeId === DEFAULT_THEME_ID) {
					await expect(page.locator('html')).not.toHaveAttribute('data-theme');
				} else {
					await expect(page.locator('html')).toHaveAttribute('data-theme', themeId);
				}
				if (mode === 'dark') {
					await expect(page.locator('html')).toHaveClass(/dark/);
				} else {
					await expect(page.locator('html')).not.toHaveClass(/dark/);
				}

				await expectNoNewViolations(page, testInfo, `dashboard-${mode}-${themeId}`, []);
			});
		}
	}
});

const REDESIGNED_ROUTES = [
	'/',
	'/auth',
	'/privacypolicy',
	'/termsofservice',
	'/no-such-page',
	'/insurance',
	'/insurance/new',
	'/trips',
	'/reminders',
	'/reminders/new',
	'/settings',
	'/settings/display',
	'/settings/data',
	'/settings/connections',
	'/settings/storage',
	'/settings/ai',
	'/settings/providers/new',
	'/settings/account'
];

const PALETTES = (['light', 'dark'] as const).flatMap(mode =>
	Object.keys(THEME_REGISTRY)
		.filter(themeId => mode === 'dark' || themeId !== DEFAULT_THEME_ID)
		.map(themeId => ({ mode, themeId }))
);

test.describe('Accessibility (axe) — redesigned screens in every accent and mode', () => {
	test.skip(
		({ browserName }) => browserName !== 'chromium',
		'palette contrast is engine-independent'
	);

	for (const route of REDESIGNED_ROUTES) {
		test(`${route} has no axe violations beyond its recorded debt in any accent or mode`, async ({
			page,
			context
		}, testInfo) => {
			test.setTimeout(180_000);
			const { debt, anonymous, ready, open, mock } = A11Y_ROUTES[route]!;
			if (!anonymous) await addSessionCookie(context);
			await mockApi(page, { authenticated: !anonymous });
			await mock?.(page);

			for (const { mode, themeId } of PALETTES) {
				await page.addInitScript(
					({ id, preference }) => {
						localStorage.setItem('vroom-theme-preference', preference);
						localStorage.setItem('vroom-theme-id', id);
					},
					{ id: themeId, preference: mode }
				);
				await page.goto(route);
				await expect(ready(page)).toBeVisible();
				await open?.(page);
				const html = page.locator('html');
				if (themeId === DEFAULT_THEME_ID) await expect(html).not.toHaveAttribute('data-theme');
				else await expect(html).toHaveAttribute('data-theme', themeId);
				if (mode === 'dark') await expect(html).toHaveClass(/dark/);
				else await expect(html).not.toHaveClass(/dark/);

				const label = `${attachmentLabel(route)}-${mode}-${themeId}`;
				await expectNoNewViolations(page, testInfo, label, debt);
				await expect(page).toHaveURL(route);
			}
		});
	}
});
