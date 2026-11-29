import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_PROVIDER_ICON, PROVIDER_UI, providerIcon } from '#lib/constants/providers.ts';
import { STORAGE_CATALOG } from '#lib/stores/__tests__/provider-catalog-fixtures.ts';

const BACKEND_REGISTRY_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/api/providers/domains/storage/registry.ts'
);

function backendStorageEntries(): { id: string; connect: string }[] {
	const src = readFileSync(BACKEND_REGISTRY_PATH, 'utf8');
	const block = src.match(/export const STORAGE_PROVIDERS = \{\n([\s\S]*?)\n\} satisfies/)?.[1];
	if (!block) throw new Error(`STORAGE_PROVIDERS not found in ${BACKEND_REGISTRY_PATH}`);
	const starts = [...block.matchAll(/^ {2}'?([\w-]+)'?:/gm)];
	return starts.map((m, i) => {
		const body = block.slice(m.index, starts[i + 1]?.index ?? block.length);
		return { id: m[1] as string, connect: /connect: '(\w+)'/.exec(body)?.[1] ?? '' };
	});
}

function backendStorageIds(): string[] {
	return backendStorageEntries().map(e => e.id);
}

describe('storage provider UI entries', () => {
	it('gives every backend provider an icon, its own or the default', () => {
		const ids = backendStorageIds();
		expect(ids).toEqual(
			expect.arrayContaining(['google-drive', 'google-photos', 's3', 'webdav', 'fake'])
		);
		for (const id of ids) {
			if (PROVIDER_UI[id]) expect(providerIcon(id), id).toBe(PROVIDER_UI[id].icon);
		}
		expect(providerIcon('webdav')).toBe(DEFAULT_PROVIDER_ICON);
		expect(providerIcon('a-new-form-provider')).toBe(DEFAULT_PROVIDER_ICON);
	});

	it('has a UI entry, with its own form, for every OAuth provider', () => {
		const oauth = backendStorageEntries().filter(e => e.connect === 'oauth');
		expect(oauth.map(e => e.id)).toEqual(expect.arrayContaining(['google-drive', 'google-photos']));
		for (const { id } of oauth) expect(PROVIDER_UI[id]?.form, id).toBeDefined();
	});

	it('keeps no UI entry for a provider the backend no longer has', () => {
		const ids = backendStorageIds();
		for (const id of Object.keys(PROVIDER_UI)) expect(ids, id).toContain(id);
	});

	it('uses only backend provider ids in the test catalog', () => {
		const ids = backendStorageIds();
		for (const entry of STORAGE_CATALOG) expect(ids, entry.id).toContain(entry.id);
	});
});
