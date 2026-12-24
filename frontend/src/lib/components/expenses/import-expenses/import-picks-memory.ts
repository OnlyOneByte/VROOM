import { browser } from '$app/env';
import type { DistanceUnit, ImportDateFormat, VolumeUnit } from '#lib/types/index.ts';
import type { ImportFormatChoices } from '#lib/types/import-mapping.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';

const STORAGE_KEY = 'vroom.import.picks';

const DATE_FORMATS: readonly ImportDateFormat[] = ['iso', 'mdy', 'dmy', 'epoch'];
const DISTANCE_UNITS: readonly DistanceUnit[] = ['miles', 'kilometers'];
const VOLUME_UNITS: readonly VolumeUnit[] = ['gallons_us', 'gallons_uk', 'liters'];

type PicksByPreset = Record<string, ImportFormatChoices>;

export function importPicksKey(owner: string): string {
	return `${STORAGE_KEY}:${owner}`;
}

function oneOf<T extends string>(allowed: readonly T[], value: unknown): T | undefined {
	return allowed.find(option => option === value);
}

function validPicks(value: unknown): ImportFormatChoices {
	if (!value || typeof value !== 'object') return {};
	const stored = value as Partial<Record<keyof ImportFormatChoices, unknown>>;
	const dateFormat = oneOf(DATE_FORMATS, stored.dateFormat);
	const distanceUnit = oneOf(DISTANCE_UNITS, stored.distanceUnit);
	const volumeUnit = oneOf(VOLUME_UNITS, stored.volumeUnit);
	return {
		...(dateFormat && { dateFormat }),
		...(distanceUnit && { distanceUnit }),
		...(volumeUnit && { volumeUnit })
	};
}

function readAll(owner: string): PicksByPreset {
	try {
		const stored = JSON.parse(localStorage.getItem(importPicksKey(owner)) ?? 'null');
		return stored && typeof stored === 'object' ? (stored as PicksByPreset) : {};
	} catch {
		return {};
	}
}

export function rememberedImportPicks(presetId: string): ImportFormatChoices {
	const owner = currentOfflineQueueOwner();
	if (!browser || !owner) return {};
	const all = readAll(owner);
	return Object.hasOwn(all, presetId) ? validPicks(all[presetId]) : {};
}

export function rememberImportPicks(presetId: string, picks: ImportFormatChoices): void {
	const owner = currentOfflineQueueOwner();
	if (!browser || !owner) return;
	const valid = validPicks(picks);
	if (Object.keys(valid).length === 0) return;
	try {
		localStorage.setItem(
			importPicksKey(owner),
			JSON.stringify({ ...readAll(owner), [presetId]: valid })
		);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to remember the import choices:', error);
	}
}
