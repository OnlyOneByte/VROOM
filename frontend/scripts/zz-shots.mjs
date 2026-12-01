import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const out = process.env.SHOTS_DIR;
const session = process.env.VITALS_SESSION;
const vehicle = process.env.VITALS_VEHICLE_ID;
const builds = [
	['before', 'http://127.0.0.1:4872'],
	['after', 'http://127.0.0.1:4871']
];
const sizes = [
	['375', { width: 375, height: 812 }],
	['1280', { width: 1280, height: 900 }]
];
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
for (const [label, base] of builds) {
	for (const [sizeName, viewport] of sizes) {
		for (const theme of ['light', 'dark']) {
			const context = await browser.newContext({ viewport, colorScheme: theme });
			await context.addCookies([{ name: 'auth_session', value: session, domain: '127.0.0.1', path: '/' }]);
			await context.addInitScript(t => localStorage.setItem('vroom-theme-preference', t), theme);
			const page = await context.newPage();
			await page.goto(`${base}/vehicles/${vehicle}`, { waitUntil: 'networkidle' });
			await page.mouse.move(viewport.width - 5, viewport.height - 5);
			await page.waitForTimeout(800);
			const tabs = page.getByRole('tablist');
			await tabs.screenshot({ path: `${out}/vehicle-tabs-${sizeName}-${theme}-${label}.png` });
			await page.getByRole('tab', { name: 'Overview' }).focus();
			await page.keyboard.press('ArrowRight');
			await page.waitForTimeout(300);
			await page.screenshot({ path: `${out}/vehicle-expenses-tab-${sizeName}-${theme}-${label}.png` });
			await page.goto(`${base}/analytics`, { waitUntil: 'networkidle' });
			await page.mouse.move(viewport.width - 5, viewport.height - 5);
			await page.waitForTimeout(800);
			await page.getByRole('tablist').screenshot({ path: `${out}/analytics-tabs-${sizeName}-${theme}-${label}.png` });
			await context.close();
		}
	}
}
await browser.close();
