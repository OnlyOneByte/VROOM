import { readFileSync } from 'node:fs';
const p = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const byId = new Map(p.nodes.map(n => [n.id, n]));
const dt = p.timeDeltas;
const spans = [];
let st = 0, acc = 0, t = 0, t0 = 0;
for (let i = 0; i < p.samples.length; i++) {
	const ms = (dt[i + 1] ?? 0) / 1000;
	const idle = byId.get(p.samples[i]).callFrame.functionName === '(idle)';
	if (idle) { if (acc > 40) spans.push([st, i, acc, t0]); acc = 0; st = i + 1; t0 = t + ms; }
	else acc += ms;
	t += ms;
}
for (const s of spans) console.log(`span at ${s[3].toFixed(0)}ms len ${s[2].toFixed(0)} samples ${s[0]}-${s[1]}`);
