import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { addSessionCookie, mockApi } from './support/mock-api';

const PREVIEW = process.env['E2E_TARGET'] === 'preview';
const DOCUMENT_PATH = '/api/v1/photos/insurance_policy/policy-demo/document-demo/thumbnail';
const STORED_DOCUMENT = 'Synthetic policy document for Sample Driver';
const WIDTHS = [375, 1280] as const;
const THEMES = ['light', 'dark'] as const;

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function waitForActivatedWorker(page: Page) {
	await page.evaluate(async () => {
		const registration = await navigator.serviceWorker.ready;
		const active = registration.active;
		if (!active || active.state === 'activated') return;
		await new Promise<void>(resolve =>
			active.addEventListener('statechange', () => {
				if (active.state === 'activated') resolve();
			})
		);
	});
}

function storeDocumentLikeAnOlderBuild(page: Page) {
	return page.evaluate(
		async ({ path, body }) => {
			const url = `${location.origin}${path}`;
			const cache = await caches.open('vroom-pages');
			await cache.put(url, new Response(body, { headers: { 'Content-Type': 'text/plain' } }));
			return !!(await caches.match(url));
		},
		{ path: DOCUMENT_PATH, body: STORED_DOCUMENT }
	);
}

test.describe('Opening the app offline: a private API document tab', () => {
	test.skip(!PREVIEW, 'needs the service worker; run with E2E_TARGET=preview');

	for (const width of WIDTHS) {
		for (const theme of THEMES) {
			test(`a stored document is not replayed offline at ${width}px in ${theme}`, async ({
				page,
				context
			}, testInfo) => {
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
				await mockApi(page);
				await page.emulateMedia({ colorScheme: theme });
				await page.setViewportSize({ width, height: 800 });

				await page.goto('/dashboard');
				await waitForActivatedWorker(page);
				await page.reload();
				expect(await storeDocumentLikeAnOlderBuild(page)).toBe(true);

				await context.route('**/api/v1/**', route => route.abort('internetdisconnected'));
				await context.setOffline(true);

				const documentTab = await context.newPage();
				await documentTab.emulateMedia({ colorScheme: theme });
				await documentTab.setViewportSize({ width, height: 800 });
				const response = await documentTab.goto(DOCUMENT_PATH);

				expect(response?.status()).toBe(503);
				await expect(documentTab.getByRole('heading', { name: "You're offline" })).toBeVisible();
				await expect(documentTab.getByText(STORED_DOCUMENT)).toHaveCount(0);
				await expect(documentTab.getByRole('button', { name: 'Try again' })).toBeVisible();
				await expect(documentTab.getByRole('link', { name: 'Go to Dashboard' })).toHaveAttribute(
					'href',
					'/dashboard'
				);
				await capture(documentTab, testInfo, `api-document-offline-${width}-${theme}`);
			});
		}
	}
});
