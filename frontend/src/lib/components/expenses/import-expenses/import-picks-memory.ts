import { browser } from '$app/env';
import type { DistanceUnit, ImportDateFormat, VolumeUnit } from '#lib/types/index.ts';
import type { ImportChoiceField } from '#lib/types/import-mapping.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';

const STORAGE_KEY = 'vroom.import.picks';

export interface ImportPicks {
	dateFormat?: ImportDateFormat;
	distanceUnit?: DistanceUnit;
	volumeUnit?: VolumeUnit;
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

function validPicks(value: unknown): ImportPicks {
	if (!value || typeof value !== 'object') return {};
	const stored = value as Record<string, unknown>;
	const picks: Record<string, string> = {};
	for (const field of CHOICE_FIELDS) {
		const pick = stored[field];
		if (typeof pick === 'string' && ALLOWED[field].includes(pick)) picks[field] = pick;
	}
	return picks as ImportPicks;
}

function readAll(owner: string): Record<string, ImportPicks> {
	try {
		const stored = JSON.parse(localStorage.getItem(importPicksKey(owner)) ?? 'null');
		if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
		const all: Record<string, ImportPicks> = {};
		for (const [preset, picks] of Object.entries(stored)) all[preset] = validPicks(picks);
		return all;
	} catch {
		return {};
	}
}

export function readImportPicks(presetId: string): ImportPicks {
	const owner = currentOfflineQueueOwner();
	if (!browser || !owner) return {};
	return readAll(owner)[presetId] ?? {};
}

export function rememberImportPicks(presetId: string, picks: ImportPicks): void {
	const owner = currentOfflineQueueOwner();
	if (!browser || !owner) return;
	try {
		const all = readAll(owner);
		localStorage.setItem(
			importPicksKey(owner),
			JSON.stringify({ ...all, [presetId]: validPicks(picks) })
		);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to remember the import picks:', error);
	}
}
