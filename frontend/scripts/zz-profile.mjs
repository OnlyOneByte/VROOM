import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { SourceMapConsumer } from 'source-map-js';

const baseUrl = process.env.VITALS_BASE_URL;
const session = process.env.VITALS_SESSION;
const vehicleId = process.env.VITALS_VEHICLE_ID;
const route = process.env.PROFILE_ROUTE ?? `/vehicles/${vehicleId}`;
const runs = Number(process.env.PROBE_RUNS ?? 3);
const clientDir = join(process.cwd(), 'build/client');

function observe() {
	window.__zero = 0;
	window.__long = [];
	const onScreen = () =>
		[...document.querySelectorAll('[data-slot="skeleton"]')].filter(el => {
			const b = el.getBoundingClientRect();
			return b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < innerHeight;
		}).length;
	new MutationObserver(records => {
		const removed = records.some(r =>
			[...r.removedNodes].some(
				n =>
					n.nodeType === 1 &&
					(n.matches('[data-slot="skeleton"]') || n.querySelector('[data-slot="skeleton"]'))
			)
		);
		if (removed && onScreen() === 0) window.__zero = performance.now();
	}).observe(document, { childList: true, subtree: true });
	new PerformanceObserver(list => {
		for (const e of list.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]);
	}).observe({ type: 'longtask', buffered: true });
}

const consumers = new Map();
function consumer(url) {
	if (consumers.has(url)) return consumers.get(url);
	let c = null;
	const path = new URL(url).pathname;
	const file = join(clientDir, path);
	if (existsSync(file + '.map')) c = new SourceMapConsumer(JSON.parse(readFileSync(file + '.map', 'utf8')));
	consumers.set(url, c);
	return c;
}

function resolve(frame) {
	if (!frame.url || !frame.url.includes('/_app/')) return { file: frame.url ? '(other)' : '(native)', fn: frame.functionName || '(anon)' };
	const c = consumer(frame.url);
	if (!c) return { file: new URL(frame.url).pathname, fn: frame.functionName || '(anon)' };
	const pos = c.originalPositionFor({ line: frame.lineNumber + 1, column: frame.columnNumber });
	const src = (pos.source ?? '?').replace(/^.*?(node_modules\/|src\/)/, '$1');
	return { file: src, fn: `${pos.name ?? frame.functionName ?? '(anon)'}:${pos.line ?? '?'}` };
}

const byFile = new Map();
const byFn = new Map();
const byOwner = new Map();
const byOwnerFn = new Map();
const add = (map, key, ms) => map.set(key, (map.get(key) ?? 0) + ms);

const browser = await chromium.launch({ executablePath: process.env.VITALS_CHROMIUM || undefined });
for (let i = 0; i < runs; i++) {
	const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true });
	await context.addCookies([{ name: 'auth_session', value: session, domain: '127.0.0.1', path: '/' }]);
	await context.addInitScript(observe);
	const page = await context.newPage();
	const cdp = await context.newCDPSession(page);
	await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
	await cdp.send('Profiler.enable');
	await cdp.send('Profiler.setSamplingInterval', { interval: 200 });
	await cdp.send('Profiler.start');
	const t0 = Date.now();
	await page.goto(baseUrl + route, { waitUntil: 'networkidle' });
	await page.waitForTimeout(500);
	const { profile } = await cdp.send('Profiler.stop');
	const { zero, long } = await page.evaluate(() => ({ zero: Math.round(window.__zero), long: window.__long }));
	const nodes = new Map(profile.nodes.map(n => [n.id, n]));
	const parent = new Map();
	for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
	const ownerOf = id => {
		for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
			const r = resolve(nodes.get(cur).callFrame);
			if (r.file.startsWith('src/')) return r.file;
		}
		return '(no src frame)';
	};
	const bigTasks = long.filter(l => l[0] < zero);
	for (const [start, dur] of bigTasks) {
		const owners = new Map();
		let tt = profile.startTime;
		for (let s = 0; s < profile.samples.length; s++) {
			tt += profile.timeDeltas[s];
			const at = (tt - profile.startTime) / 1000;
			if (at < start || at > start + dur) continue;
			add(owners, ownerOf(profile.samples[s]), (profile.timeDeltas[s + 1] ?? 0) / 1000);
			if (process.env.OWNER && ownerOf(profile.samples[s]) === process.env.OWNER) { const r = resolve(nodes.get(profile.samples[s]).callFrame); add(byOwnerFn, `${r.file} ${r.fn}`, (profile.timeDeltas[s + 1] ?? 0) / 1000); }
		}
		const list = [...owners].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${Math.round(v)} ${k}`);
		console.log(`  long task @${start} (${dur} ms) by owner: ${list.join(' | ')}`);
		for (const [k, v] of owners) add(byOwner, k, v);
	}
	let t = profile.startTime;
	let inWindow = 0;
	for (let s = 0; s < profile.samples.length; s++) {
		t += profile.timeDeltas[s];
		const sinceStart = (t - profile.startTime) / 1000;
		const delta = (profile.timeDeltas[s + 1] ?? 0) / 1000;
		if (sinceStart > zero + 50) continue;
		const node = nodes.get(profile.samples[s]);
		const fn = node.callFrame.functionName;
		if (fn === '(idle)' || fn === '(program)' || fn === '(garbage collector)') {
			add(byFile, fn, delta);
			continue;
		}
		inWindow += delta;
		const r = resolve(node.callFrame);
		add(byFile, r.file, delta);
		add(byFn, `${r.file} ${r.fn}`, delta);
	}
	console.log(`run ${i + 1}: skeletons zero ${zero} ms, JS self time before it ${Math.round(inWindow)} ms (wall ${Date.now() - t0} ms)`);
	console.log('  long tasks before zero', JSON.stringify(long.filter(l => l[0] < zero)));
	await context.close();
}
await browser.close();

const top = (map, n) => [...map].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${Math.round(v / runs)}\t${k}`);
console.log('\nSELF TIME BY FILE (ms per load, before skeletons zero)');
for (const line of top(byFile, 30)) console.log(line);
console.log('\nTWO BIGGEST LONG TASKS, BY SOURCE OWNER (ms per load)');
for (const line of top(byOwner, 20)) console.log(line);
console.log('\nSELF TIME BY FUNCTION');
for (const line of top(byFn, 30)) console.log(line);
console.log('\nOWNER FNS'); for (const line of top(byOwnerFn, 25)) console.log(line);
