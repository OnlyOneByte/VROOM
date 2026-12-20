import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { type CatalogEntry, FORM_KIND_DOMAINS } from '#lib/stores/provider-catalog.svelte.ts';

const BACKEND_KINDS_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/api/providers/kinds.ts'
);

const FRONTEND_CAPABILITIES = {
	storage: true,
	auth: true,
	'ai.llm': true,
	'ai.vision': true,
	import: true,
	geo: true
} satisfies Record<CatalogEntry['capability'], true>;

const OWN_FLOW_CAPABILITIES = new Set(['storage', 'auth']);

function backendKinds(): Map<string, string | null> {
	const src = readFileSync(BACKEND_KINDS_PATH, 'utf8');
	const block = src.match(/export\s+const\s+PROVIDER_KINDS\s*=\s*\{([\s\S]*?)\n\}\s*as const/);
	if (!block?.[1]) throw new Error(`PROVIDER_KINDS not found in ${BACKEND_KINDS_PATH}`);
	const body = block[1];
	const keys = [...body.matchAll(/^ {2}(?:'([^']+)'|([\w]+)):/gm)];
	return new Map(
		keys.flatMap((key, i) => {
			const id = (key[1] ?? key[2]) as string;
			const entry = body.slice(key.index, keys[i + 1]?.index);
			if (/\bserverOnly:\s*true\b/.test(entry)) return [];
			const domain = entry.match(/\bdomain:\s*(?:'([^']+)'|(null))/);
			if (!domain) throw new Error(`PROVIDER_KINDS.${id} has no domain`);
			return [[id, domain[1] ?? null] as const];
		})
	);
}

describe('provider kinds parity with the backend', () => {
	it('knows exactly the capabilities the backend catalog serves', () => {
		const backend = [...backendKinds().keys()];
		expect(backend.length).toBeGreaterThan(0);
		expect(Object.keys(FRONTEND_CAPABILITIES).sort()).toEqual(backend.sort());
	});

	it('leaves out server-only kinds, which the catalog never serves', () => {
		const src = readFileSync(BACKEND_KINDS_PATH, 'utf8');
		expect(src).toMatch(/\bdatabase:\s*\{[^}]*\bserverOnly:\s*true\b/);
		expect(backendKinds().has('database')).toBe(false);
	});

	it('maps every form-connected kind to the domain the providers API stores it under', () => {
		const formKinds = [...backendKinds()].filter(
			([capability, domain]) => domain !== null && !OWN_FLOW_CAPABILITIES.has(capability)
		);
		expect(Object.entries(FORM_KIND_DOMAINS).sort()).toEqual(formKinds.sort());
	});
});
