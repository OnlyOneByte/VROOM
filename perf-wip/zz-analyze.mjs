import { readFileSync, existsSync } from 'node:fs';
import { SourceMapConsumer } from 'source-map-js';
const maps = new Map();
function mapOf(file) {
	if (!maps.has(file)) {
		const m = `build/client/_app/immutable/${file}.map`;
		maps.set(file, existsSync(m) ? new SourceMapConsumer(JSON.parse(readFileSync(m, 'utf8'))) : null);
	}
	return maps.get(file);
}

const p = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const byId = new Map(p.nodes.map(n => [n.id, n]));
const parent = new Map();
for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const self = new Map();
const incl = new Map();
const key = n => {
	const f = n.callFrame;
	const rel = f.url.split('/_app/immutable/')[1];
	const c = rel && mapOf(rel);
	if (c) {
		const o = c.originalPositionFor({ line: f.lineNumber + 1, column: f.columnNumber });
		if (o.source) return `${o.name || f.functionName || '(anon)'} ${o.source.replace(/.*node_modules\//, '').replace(/^(\.\.\/)+/, '')}:${o.line}`;
	}
	return `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber + 1}`;
};
const dt = p.timeDeltas;
let lo = 0, hi = p.samples.length;
if (process.env.LONGEST) {
	let best = [0, 0, 0], st = 0, acc = 0, gap = 0;
	for (let i = 0; i < p.samples.length; i++) {
		const idle = byId.get(p.samples[i]).callFrame.functionName === '(idle)';
		const ms = (dt[i + 1] ?? 0) / 1000;
		if (idle) { gap += ms; if (gap > 2) { if (acc > best[2]) best = [st, i, acc]; acc = 0; st = i + 1; } }
		else { gap = 0; acc += ms; }
	}
	[lo, hi] = best;
	console.log(`longest busy span ${best[2].toFixed(0)} ms`);
}
if (process.env.RANGE) [lo, hi] = process.env.RANGE.split('-').map(Number);
for (let i = lo; i < hi; i++) {
	const ms = (dt[i + 1] ?? 0) / 1000;
	let id = p.samples[i];
	const n = byId.get(id);
	self.set(key(n), (self.get(key(n)) ?? 0) + ms);
	const seen = new Set();
	while (id !== undefined) {
		const k = key(byId.get(id));
		if (!seen.has(k)) {
			incl.set(k, (incl.get(k) ?? 0) + ms);
			seen.add(k);
		}
		id = parent.get(id);
	}
}
const top = (m, n) =>
	[...m.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, n)
		.map(([k, v]) => `${v.toFixed(0).padStart(6)}  ${k}`)
		.join('\n');
const filter = process.argv[3] ?? '';
console.log('SELF\n' + top(new Map([...self].filter(([k]) => k.includes(filter))), 25));
console.log('INCL\n' + top(new Map([...incl].filter(([k]) => k.includes(filter) && !k.includes('svelte/src/') && !/^\S+ \w+\.js:/.test(k))), 70));
