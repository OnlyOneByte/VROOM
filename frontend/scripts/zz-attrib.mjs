import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SourceMapConsumer } from 'source-map-js';

const output = join(process.cwd(), '.svelte-kit/output');
const routeId = process.argv[2] ?? '/vehicles/[id]';
const { manifest } = await import(pathToFileURL(join(output, 'server/manifest-full.js')).href);
const nodeImports = i => {
	const src = readFileSync(join(output, `server/nodes/${i}.js`), 'utf8');
	return JSON.parse(src.match(/export const imports = (\[[^\]]*\]);/)[1]);
};
const route = manifest.routes.find(r => r.id === routeId);
const shared = new Set([...manifest.client.imports, ...nodeImports(0)]);
const files = [...new Set(nodeImports(route.page.leaf))].filter(f => !shared.has(f));
const bySource = new Map();
let total = 0;
for (const f of files) {
	const file = join(output, 'client', f);
	const code = readFileSync(file, 'utf8');
	total += code.length;
	if (!existsSync(file + '.map')) {
		bySource.set(f, (bySource.get(f) ?? 0) + code.length);
		continue;
	}
	const lines = code.split('\n');
	const c = new SourceMapConsumer(JSON.parse(readFileSync(file + '.map', 'utf8')));
	const segs = [];
	c.eachMapping(m => segs.push(m));
	for (let i = 0; i < segs.length; i++) {
		const m = segs[i];
		const n = segs[i + 1];
		const end = n && n.generatedLine === m.generatedLine ? n.generatedColumn : lines[m.generatedLine - 1].length;
		const key = (m.source ?? `(none) ${f}`).replace(/^.*?(node_modules\/|src\/)/, '$1');
		bySource.set(key, (bySource.get(key) ?? 0) + (end - m.generatedColumn));
	}
}
console.log(`files ${files.length}, raw bytes ${total}`);
for (const f of files) console.log('  ' + f);
const group = new Map();
for (const [k, v] of bySource) {
	const g = process.env.DETAIL ? k : k.startsWith('node_modules/') ? k.split('/').slice(0, k.split('/')[1].startsWith('@') ? 3 : 2).join('/') : k;
	group.set(g, (group.get(g) ?? 0) + v);
}
for (const [k, v] of [...group].sort((a, b) => b[1] - a[1]).slice(0, Number(process.argv[3] ?? 60))) console.log(`${v}\t${k}`);
