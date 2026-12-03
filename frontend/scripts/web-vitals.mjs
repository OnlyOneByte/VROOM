import { spawnSync } from 'node:child_process';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const root = fileURLToPath(new URL('..', import.meta.url));
const baseUrl = process.env.VITALS_BASE_URL ?? 'http://127.0.0.1:4173';
const session = process.env.VITALS_SESSION;
const vehicleId = process.env.VITALS_VEHICLE_ID;
const runs = Number(process.env.VITALS_RUNS ?? 7);
const cpuRate = 4;
const metrics = ['lcp', 'tbt', 'cls'];
const bundleJson = join(root, 'test-results/bundle-budget.json');

if (!session || !vehicleId) {
	console.error(
		'web-vitals: set VITALS_SESSION and VITALS_VEHICLE_ID (printed by scripts/web-vitals-seed.mjs).'
	);
	process.exit(1);
}

const budgets = JSON.parse(readFileSync(join(root, 'web-vitals-budgets.json'), 'utf8'));
const routes = [
	['Dashboard', '/dashboard', '/dashboard'],
	['Vehicle page', `/vehicles/${vehicleId}`, '/vehicles/[id]'],
	['Analytics', '/analytics', '/analytics'],
	['All Expenses', '/expenses', '/expenses'],
	['Add Expense', '/expenses/new', '/expenses/new'],
	['Add Odometer Reading', `/vehicles/${vehicleId}/odometer/new`, '/vehicles/[id]/odometer/new']
];

rmSync(bundleJson, { force: true });
const sizes = spawnSync(process.execPath, [join(root, 'scripts/bundle-budget.mjs')], {
	encoding: 'utf8'
});
if (!existsSync(bundleJson)) {
	console.error(`web-vitals: bundle-budget wrote no sizes.\n${sizes.stderr}`);
	process.exit(1);
}
const bundle = JSON.parse(readFileSync(bundleJson, 'utf8'));
const jsKb = routeId => bundle.find(row => row.route === routeId)?.size;

function observe() {
	window.__vitals = {
		lcp: 0,
		lcpElement: '(none)',
		skeletonsGone: 0,
		sawPlaceholder: false,
		cls: 0,
		longTasks: []
	};
	const describe = el => {
		const slot = el.closest('[data-slot]')?.getAttribute('data-slot');
		const text = (el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 24);
		return `${el.tagName.toLowerCase()}${slot ? `[data-slot=${slot}]` : ''}${text ? ` "${text}"` : ''}`;
	};
	new PerformanceObserver(list => {
		for (const entry of list.getEntries()) {
			window.__vitals.lcp = entry.startTime;
			if (entry.element) window.__vitals.lcpElement = describe(entry.element);
		}
	}).observe({ type: 'largest-contentful-paint', buffered: true });
	const SKELETON = '[data-slot="skeleton"]';
	const skeletonsIn = node =>
		node.nodeType === 1
			? [...(node.matches(SKELETON) ? [node] : []), ...node.querySelectorAll(SKELETON)]
			: [];
	const onScreen = new Set();
	const unreported = new Set();
	const leftAt = at => {
		window.__vitals.skeletonsGone = Math.max(window.__vitals.skeletonsGone, at);
	};
	const seen = new IntersectionObserver(entries => {
		let scrolledOff = 0;
		for (const entry of entries) {
			unreported.delete(entry.target);
			const box = entry.intersectionRect;
			if (entry.isIntersecting && box.width > 0 && box.height > 0) {
				onScreen.add(entry.target);
				window.__vitals.sawPlaceholder = true;
			} else if (onScreen.delete(entry.target)) scrolledOff = Math.max(scrolledOff, entry.time);
		}
		if (scrolledOff && onScreen.size === 0) leftAt(scrolledOff);
	});
	new MutationObserver(records => {
		let removedFromScreen = false;
		for (const record of records) {
			for (const node of record.addedNodes)
				for (const el of skeletonsIn(node)) {
					unreported.add(el);
					seen.observe(el);
				}
			for (const node of record.removedNodes)
				for (const el of skeletonsIn(node)) {
					if (onScreen.delete(el) || unreported.delete(el)) removedFromScreen = true;
					seen.unobserve(el);
				}
		}
		if (removedFromScreen && onScreen.size === 0) {
			window.__vitals.sawPlaceholder = true;
			leftAt(performance.now());
		}
	}).observe(document, { childList: true, subtree: true });
	window.__skeletonsOnScreen = () =>
		[...document.querySelectorAll(SKELETON)].filter(el => {
			const box = el.getBoundingClientRect();
			return box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight;
		}).length;
	new PerformanceObserver(list => {
		for (const entry of list.getEntries())
			if (!entry.hadRecentInput) window.__vitals.cls += entry.value;
	}).observe({ type: 'layout-shift', buffered: true });
	new PerformanceObserver(list => {
		for (const entry of list.getEntries())
			window.__vitals.longTasks.push([entry.startTime, entry.duration]);
	}).observe({ type: 'longtask', buffered: true });
}

function readVitals() {
	const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0;
	const tbt = window.__vitals.longTasks.reduce(
		(sum, [start, duration]) => sum + Math.max(0, start + duration - Math.max(start + 50, fcp)),
		0
	);
	const { lcp, lcpElement, cls, sawPlaceholder } = window.__vitals;
	const loading = window.__skeletonsOnScreen() > 0;
	const ready = loading ? performance.now() : Math.max(lcp, window.__vitals.skeletonsGone);
	return { lcp, lcpElement, ready, loading, sawPlaceholder, cls, tbt, path: location.pathname };
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const host = new URL(baseUrl).hostname;

const browser = await chromium.launch({ executablePath: process.env.VITALS_CHROMIUM || undefined });
const results = [];
for (const [name, path, routeId] of routes) {
	const samples = [];
	for (let i = 0; i < runs; i++) {
		const context = await browser.newContext({
			viewport: { width: 375, height: 812 },
			deviceScaleFactor: 2,
			isMobile: true
		});
		await context.addCookies([{ name: 'auth_session', value: session, domain: host, path: '/' }]);
		await context.addInitScript(observe);
		const page = await context.newPage();
		const cdp = await context.newCDPSession(page);
		await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
		const failedRequests = [];
		page.on('response', response => {
			if (response.url().includes('/api/') && response.status() >= 400) {
				failedRequests.push(`${response.status()} ${response.url()}`);
			}
		});
		page.on('requestfailed', request => {
			if (request.url().includes('/api/')) {
				failedRequests.push(`${request.failure()?.errorText ?? 'failed'} ${request.url()}`);
			}
		});
		await page.goto(baseUrl + path, { waitUntil: 'networkidle', timeout: 120000 });
		await page.waitForTimeout(1500);
		samples.push({ ...(await page.evaluate(readVitals)), failedRequests });
		await context.close();
	}
	const landed = samples.find(sample => sample.path !== path);
	const failed = samples.flatMap(sample => sample.failedRequests);
	if (landed || failed.length > 0) {
		await browser.close();
		console.error(
			landed
				? `web-vitals: ${path} ended on ${landed.path}. Is the session valid?`
				: `web-vitals: ${path} loaded with failed API requests, so its numbers would not be real:\n${[...new Set(failed)].join('\n')}`
		);
		process.exit(1);
	}
	const budget = budgets.routes[name];
	const byLcp = samples.toSorted((a, b) => a.lcp - b.lcp);
	const row = {
		name,
		lcp: Math.round(median(samples.map(sample => sample.lcp))),
		lcpElement: byLcp[Math.floor(byLcp.length / 2)].lcpElement,
		ready: Math.round(median(samples.map(sample => sample.ready))),
		stillLoading: samples.filter(sample => sample.loading).length,
		noPlaceholder: samples.filter(sample => !sample.sawPlaceholder && !sample.loading).length,
		tbt: Math.round(median(samples.map(sample => sample.tbt))),
		cls: Number(median(samples.map(sample => sample.cls)).toFixed(3)),
		js: jsKb(routeId),
		budget
	};
	row.over = metrics.filter(metric => row[metric] > budget[metric]);
	if (row.ready > budget.lcp) row.over.push('skeletons');
	results.push(row);
	console.log(
		`${name}: LCP ${row.lcp} ms on ${row.lcpElement}, skeletons gone ${row.ready} ms (still loading in ${row.stillLoading} of ${runs}, no on-screen placeholder so LCP in ${row.noPlaceholder} of ${runs}), TBT ${row.tbt} ms, CLS ${row.cls}, JS ${row.js?.toFixed(1)} KB`
	);
}
await browser.close();

const over = results.filter(row => row.over.length > 0);
const lines = [
	`Web vitals at 375×812, ${cpuRate}× CPU, median of ${runs} cold loads: ${results.length - over.length} of ${results.length} routes within budget.`,
	'',
	'| Route | LCP (ms) | LCP element | Skeletons gone (ms) | TBT (ms) | CLS | JS (KB gzip) | Budget (LCP / TBT / CLS) | Status |',
	'|---|---|---|---|---|---|---|---|---|',
	...results.map(
		row =>
			`| ${row.name} | ${row.lcp} | \`${row.lcpElement}\` | ${row.ready} | ${row.tbt} | ${row.cls} | ${row.js?.toFixed(1) ?? 'n/a'} | ${row.budget.lcp} / ${row.budget.tbt} / ${row.budget.cls} | ${row.over.length ? `**OVER** ${row.over.join(', ').toUpperCase()}` : 'ok'} |`
	)
];
const table = lines.join('\n');
console.log(`\n${table}`);
const reportDir = join(root, 'test-results/web-vitals');
mkdirSync(reportDir, { recursive: true });
writeFileSync(join(reportDir, 'web-vitals.md'), `${table}\n`);
writeFileSync(join(reportDir, 'web-vitals.json'), `${JSON.stringify(results, null, '\t')}\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`);

if (over.length > 0) {
	console.error(
		`\nweb-vitals: ${over.length} route(s) over budget. Fix the regression, or raise the budget in web-vitals-budgets.json and say why in the PR. SKELETONS means the last loading placeholder in the first screen left later than the LCP budget, so real content arrived too late even if LCP looked fast.`
	);
	process.exit(1);
}
