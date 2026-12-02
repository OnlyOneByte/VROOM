import { chromium } from '@playwright/test';
import { writeFileSync } from 'node:fs';

const base = process.env.VITALS_BASE_URL;
const session = process.env.VITALS_SESSION;
const runs = Number(process.env.RUNS ?? 5);
const out = process.env.OUT ?? '.';
const profile = process.env.PROFILE === '1';
const path = process.env.ROUTE ?? '/analytics';

function observe() {
	window.__lt = [];
	new PerformanceObserver(list => {
		for (const e of list.getEntries()) window.__lt.push([e.startTime, e.duration]);
	}).observe({ type: 'longtask', buffered: true });
}

const browser = await chromium.launch({ executablePath: process.env.VITALS_CHROMIUM });
const tbts = [];
for (let i = 0; i < runs; i++) {
	const context = await browser.newContext({
		viewport: { width: 375, height: 812 },
		deviceScaleFactor: 2,
		isMobile: true
	});
	await context.addCookies([
		{ name: 'auth_session', value: session, domain: '127.0.0.1', path: '/' }
	]);
	await context.addInitScript(observe);
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
	if (profile && i === 0) {
		await cdp.send('Profiler.enable');
		await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
		await cdp.send('Profiler.start');
	}
	await page.goto(base + path, { waitUntil: 'networkidle', timeout: 120000 });
	await page.waitForTimeout(1500);
	const r = await page.evaluate(() => {
		const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0;
		const tbt = window.__lt.reduce(
			(s, [st, d]) => s + Math.max(0, st + d - Math.max(st + 50, fcp)),
			0
		);
		return { fcp: Math.round(fcp), tbt: Math.round(tbt), lt: window.__lt.map(x => x.map(Math.round)) };
	});
	tbts.push(r.tbt);
	if (process.env.SHOT && i === 0) { await page.screenshot({ path: `${out}/explore-375.png` }); await page.waitForTimeout(2500); await page.locator('section, [data-slot=card]').filter({ hasText: 'Running cost per month by category' }).first().screenshot({ path: `${out}/chart-375.png` }); }
	console.log(`run ${i}: TBT ${r.tbt} fcp ${r.fcp} tasks ${JSON.stringify(r.lt)}`);
	if (profile && i === 0) {
		const { profile: p } = await cdp.send('Profiler.stop');
		writeFileSync(`${out}/analytics.cpuprofile`, JSON.stringify(p));
	}
	await context.close();
}
await browser.close();
tbts.sort((a, b) => a - b);
console.log(`median TBT ${tbts[Math.floor(tbts.length / 2)]} all ${tbts.join(',')}`);
