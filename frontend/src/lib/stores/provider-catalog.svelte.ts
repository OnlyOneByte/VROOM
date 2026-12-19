import type { PhotoCategory } from '#lib/types/index.ts';
import { providerApi } from '#lib/services/provider-api.ts';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { onSignOut } from '#lib/stores/sign-out-hooks.ts';

export interface ProviderFieldSpec {
	key: string;
	label: string;
	kind: 'text' | 'url' | 'select' | 'number' | 'path';
	required: boolean;
	placeholder?: string;
	help?: string;
	options?: { value: string; label: string }[];
	default?: string | number;
}

export interface ProviderSecretSpec {
	key: string;
	label: string;
	required: boolean;
	reenterWhenChanged?: string[];
}

export interface StorageFeatures {
	photoOnly: boolean;
	backupSheets: boolean;
	defaultFolders: Record<PhotoCategory, string>;
	defaultPhotoRootPath: string;
}

interface CatalogEntryBase {
	id: string;
	label: string;
	shortLabel: string;
	description: string;
	scope: 'user' | 'server' | 'builtin';
	connect: 'form' | 'oauth' | 'none';
	fields: ProviderFieldSpec[];
	secrets: ProviderSecretSpec[];
}

export interface StorageCatalogEntry extends CatalogEntryBase {
	capability: 'storage';
	features: StorageFeatures;
}

export type ModelCapability = 'ai.llm' | 'ai.vision';

export interface ModelCatalogEntry extends CatalogEntryBase {
	capability: ModelCapability;
	features: Record<string, never>;
}

export interface GeoCatalogEntry extends CatalogEntryBase {
	capability: 'geo';
	features: { attribution: string; minIntervalMs: number };
}

export type FormCatalogEntry = ModelCatalogEntry | GeoCatalogEntry;
export type FormCapability = FormCatalogEntry['capability'];

export const FORM_KIND_DOMAINS = {
	'ai.vision': 'vlm',
	'ai.llm': 'llm',
	geo: 'geo'
} as const satisfies Record<FormCapability, string>;

export type FormDomain = (typeof FORM_KIND_DOMAINS)[FormCapability];

export interface AuthCatalogEntry extends CatalogEntryBase {
	capability: 'auth';
	features: { pkce: boolean; verifiedEmail: boolean };
}

export interface ImportCatalogEntry extends CatalogEntryBase {
	capability: 'import';
	features: { accept: string[]; detect: true };
}

export type CatalogEntry =
	StorageCatalogEntry | ModelCatalogEntry | GeoCatalogEntry | AuthCatalogEntry | ImportCatalogEntry;

function createProviderCatalogStore() {
	let entries = $state<CatalogEntry[] | null>(null);
	let error = $state<string | null>(null);
	let inFlight: Promise<CatalogEntry[]> | null = null;

	let account = 0;

	async function ensureLoaded(): Promise<CatalogEntry[]> {
		if (entries) return entries;
		const requestedFor = account;
		if (!inFlight) {
			const request: Promise<CatalogEntry[]> = providerApi.getCatalog().finally(() => {
				if (inFlight === request) inFlight = null;
			});
			inFlight = request;
		}
		try {
			const loaded = await inFlight;
			if (requestedFor !== account) return loaded;
			entries = loaded;
			error = null;
			return loaded;
		} catch (err) {
			if (requestedFor === account) error = userFacingErrorMessage(err);
			throw err;
		}
	}

	function storageEntries(): StorageCatalogEntry[] {
		return (entries ?? []).filter((e): e is StorageCatalogEntry => e.capability === 'storage');
	}

	return {
		get storage() {
			return storageEntries();
		},
		models(capability: FormCapability): FormCatalogEntry[] {
			return (entries ?? []).filter((e): e is FormCatalogEntry => e.capability === capability);
		},
		get error() {
			return error;
		},
		get loaded() {
			return entries !== null;
		},
		storageEntry(providerType: string | null | undefined): StorageCatalogEntry | null {
			return storageEntries().find(e => e.id === providerType) ?? null;
		},
		ensureLoaded,
		reset() {
			account++;
			entries = null;
			error = null;
			inFlight = null;
		},
		load(): Promise<void> {
			return ensureLoaded().then(
				() => undefined,
				() => undefined
			);
		}
	};
}

export const providerCatalog = createProviderCatalogStore();

onSignOut(() => providerCatalog.reset());
