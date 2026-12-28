import { browser } from '$app/env';
import type { DistanceUnit, ImportDateFormat, VolumeUnit } from '#lib/types/index.ts';
import type { ImportChoiceField, ImportFormatChoices } from '#lib/types/import-mapping.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';

const STORAGE_KEY = 'vroom.import.picks';
const SIGN_OUT_MARK_KEY = 'vroom.import.picks.signed-out';

export interface ImportPicks {
	dateFormat?: ImportDateFormat;
	distanceUnit?: DistanceUnit;
	volumeUnit?: VolumeUnit;
}

interface RememberedPick {
	pick: string;
	fileSaid: string;
}

type RememberedPicks = Partial<Record<ImportChoiceField, RememberedPick>>;

export interface PendingImportPicks {
	save(): void;
}

const ALLOWED: Record<ImportChoiceField, readonly string[]> = {
	dateFormat: ['mdy', 'dmy'],
	distanceUnit: ['miles', 'kilometers'],
	volumeUnit: ['gallons_us', 'gallons_uk', 'liters']
};

const CHOICE_FIELDS = Object.keys(ALLOWED) as ImportChoiceField[];

export function importPicksKey(owner: string): string {
	return `${STORAGE_KEY}:${owner}`;
}

function allowed(field: ImportChoiceField, value: unknown): value is string {
	return typeof value === 'string' && ALLOWED[field].includes(value);
}

function validPicks(value: unknown): RememberedPicks {
	if (!value || typeof value !== 'object') return {};
	const stored = value as Record<string, { pick?: unknown; fileSaid?: unknown } | undefined>;
	const picks: RememberedPicks = {};
	for (const field of CHOICE_FIELDS) {
		const entry = stored[field];
		if (!entry || typeof entry !== 'object') continue;
		const { pick, fileSaid } = entry;
		if (allowed(field, pick) && allowed(field, fileSaid)) picks[field] = { pick, fileSaid };
	}
	return picks;
}

function readAll(owner: string): Record<string, RememberedPicks> {
	try {
		const stored = JSON.parse(localStorage.getItem(importPicksKey(owner)) ?? 'null');
		if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
		const all: Record<string, RememberedPicks> = {};
		for (const [preset, picks] of Object.entries(stored)) all[preset] = validPicks(picks);
		return all;
	} catch {
		return {};
	}
}

function signOutMark(): string | null {
	try {
		return localStorage.getItem(SIGN_OUT_MARK_KEY);
	} catch {
		return null;
	}
}

export function rememberedPicksFor(presetId: string, defaults: ImportFormatChoices): ImportPicks {
	const owner = currentOfflineQueueOwner();
	if (!browser || !owner) return {};
	const remembered = readAll(owner)[presetId] ?? {};
	const picks: Record<string, string> = {};
	for (const field of defaults.unresolved ?? []) {
		const entry = remembered[field];
		if (entry && entry.fileSaid === defaults[field]) picks[field] = entry.pick;
	}
	return picks as ImportPicks;
}

function picksToRemember(defaults: ImportFormatChoices, picks: ImportPicks): RememberedPicks {
	const remembered: RememberedPicks = {};
	for (const field of CHOICE_FIELDS) {
		const pick = picks[field];
		const fileSaid = defaults[field];
		if (allowed(field, pick) && allowed(field, fileSaid)) remembered[field] = { pick, fileSaid };
	}
	return remembered;
}

export function holdImportPicks(
	presetId: string,
	defaults: ImportFormatChoices,
	picks: ImportPicks
): PendingImportPicks {
	const owner = currentOfflineQueueOwner();
	const mark = browser ? signOutMark() : null;
	const remembered = picksToRemember(defaults, picks);
	return {
		save() {
			if (!browser || !owner || currentOfflineQueueOwner() !== owner) return;
			if (signOutMark() !== mark) return;
			try {
				const all = readAll(owner);
				localStorage.setItem(
					importPicksKey(owner),
					JSON.stringify({ ...all, [presetId]: remembered })
				);
			} catch (error) {
				if (import.meta.env.DEV) console.error('Failed to remember the import picks:', error);
			}
		}
	};
}

export function forgetImportPicks(owner: string): void {
	localStorage.removeItem(importPicksKey(owner));
	localStorage.setItem(SIGN_OUT_MARK_KEY, crypto.randomUUID());
}
