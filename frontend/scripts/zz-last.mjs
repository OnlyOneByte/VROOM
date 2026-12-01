import { chromium } from '@playwright/test';

const baseUrl = process.env.VITALS_BASE_URL;
const route = process.env.PROFILE_ROUTE ?? `/vehicles/${process.env.VITALS_VEHICLE_ID}`;
const runs = Number(process.env.PROBE_RUNS ?? 3);

function observe() {
	window.__log = [];
	const describe = el => {
		const parts = [];
		for (let cur = el; cur && parts.length < 4; cur = cur.parentElement) {
			const id = cur.getAttribute('data-testid') || cur.getAttribute('data-slot') || cur.tagName.toLowerCase();
			parts.push(id);
		}
		const b = el.getBoundingClientRect();
		return `${parts.join('<')}@${Math.round(b.top)}`;
	};
	const onScreen = () =>
		[...document.querySelectorAll('[data-slot="skeleton"]')].filter(el => {
			const b = el.getBoundingClientRect();
			return b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < innerHeight;
		});
	new MutationObserver(() => {
		const list = onScreen().map(describe);
		const last = window.__log.at(-1);
		const key = list.join(' ');
		if (!last || last[1] !== key) window.__log.push([Math.round(performance.now()), key]);
	}).observe(document, { childList: true, subtree: true, attributes: true });
}

const browser = await chromium.launch();
for (let i = 0; i < runs; i++) {
	const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true });
	await context.addCookies([{ name: 'auth_session', value: process.env.VITALS_SESSION, domain: '127.0.0.1', path: '/' }]);
	await context.addInitScript(observe);
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
	const reqs = [];
	const t0 = Date.now();
	page.on('requestfinished', r => reqs.push(`${Date.now() - t0} ${r.url().replace(baseUrl, '').replace(/\?.*/, '').slice(0, 70)}`));
	await page.goto(baseUrl + route, { waitUntil: 'networkidle' });
	await page.waitForTimeout(500);
	const log = await page.evaluate(() => window.__log);
	if (!process.env.QUIET) {
		console.log(`run ${i + 1}`);
		for (const [t, k] of log) console.log(`  ${t}\t${k.slice(0, 3000)}`);
	}
	if (process.env.REQS) for (const r of reqs) console.log('    req ' + r);
	await context.close();
}
await browser.close();
