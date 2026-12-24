import { browser } from '$app/env';
import type { DistanceUnit, ImportDateFormat, VolumeUnit } from '#lib/types/index.ts';
import type { ImportFormatChoices } from '#lib/types/import-mapping.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';

const STORAGE_KEY = 'vroom.import.picks';
const EMPTY = '{}';

const DATE_FORMATS: readonly ImportDateFormat[] = ['mdy', 'dmy'];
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

function readAll(stored: string | null): PicksByPreset {
	try {
		const parsed: unknown = JSON.parse(stored ?? 'null');
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as PicksByPreset)
			: {};
	} catch {
		return {};
	}
}

export function rememberedImportPicks(presetId: string): ImportFormatChoices {
	const owner = currentOfflineQueueOwner();
	if (!browser || !owner) return {};
	return picksFor(readAll(localStorage.getItem(importPicksKey(owner))), presetId);
}

function picksFor(all: PicksByPreset, presetId: string): ImportFormatChoices {
	return Object.hasOwn(all, presetId) ? validPicks(all[presetId]) : {};
}

export interface PendingImportPicks {
	save(): void;
	release(): void;
}

export function holdImportPicks(
	presetId: string,
	picks: ImportFormatChoices
): PendingImportPicks | null {
	const owner = currentOfflineQueueOwner();
	const valid = validPicks(picks);
	if (!browser || !owner || Object.keys(valid).length === 0) return null;
	const key = importPicksKey(owner);
	let created = false;
	try {
		if (localStorage.getItem(key) === null) {
			localStorage.setItem(key, EMPTY);
			created = true;
		}
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to remember the import choices:', error);
		return null;
	}
	return {
		save() {
			try {
				const stored = localStorage.getItem(key);
				if (stored === null) return;
				const all = readAll(stored);
				localStorage.setItem(
					key,
					JSON.stringify({ ...all, [presetId]: { ...picksFor(all, presetId), ...valid } })
				);
			} catch (error) {
				if (import.meta.env.DEV) console.error('Failed to remember the import choices:', error);
			}
		},
		release() {
			try {
				if (created && localStorage.getItem(key) === EMPTY) localStorage.removeItem(key);
			} catch {
				return;
			}
		}
	};
}
