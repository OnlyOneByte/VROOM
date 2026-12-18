import { browser } from '$app/env';
import { getPlatformInfo, isInstalledApp, pwaInstallState } from '#lib/utils/pwa.ts';

export type InviteKind = 'prompt' | 'ios-safari' | 'ios-other';

export interface InviteRecord {
	visits: number;
	saves: number;
	snoozedUntil: number;
	closes: number;
	shown: number;
	accepted: number;
	dismissed: number;
}

export const INVITE_KEY = 'vroom-pwa-invite';
export const VISIT_KEY = 'vroom-pwa-visit';
export const VISITS_BEFORE_INVITE = 3;
export const SAVES_BEFORE_INVITE = 2;
export const CLOSES_BEFORE_STOP = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
export const NOT_NOW_SNOOZE_MS = 30 * DAY_MS;
export const CLOSE_SNOOZE_MS = 7 * DAY_MS;

const EMPTY: InviteRecord = {
	visits: 0,
	saves: 0,
	snoozedUntil: 0,
	closes: 0,
	shown: 0,
	accepted: 0,
	dismissed: 0
};

const count = (value: unknown): number =>
	typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;

export function readInvite(): InviteRecord {
	if (!browser) return { ...EMPTY };
	try {
		const raw = JSON.parse(localStorage.getItem(INVITE_KEY) ?? '{}') as Record<string, unknown>;
		const record = { ...EMPTY };
		for (const key of Object.keys(EMPTY) as (keyof InviteRecord)[]) record[key] = count(raw[key]);
		return record;
	} catch {
		return { ...EMPTY };
	}
}

function update(change: (record: InviteRecord) => void): void {
	if (!browser) return;
	const record = readInvite();
	change(record);
	try {
		localStorage.setItem(INVITE_KEY, JSON.stringify(record));
	} catch {
		return;
	}
}

export function recordVisit(): void {
	if (!browser) return;
	try {
		if (sessionStorage.getItem(VISIT_KEY)) return;
		sessionStorage.setItem(VISIT_KEY, '1');
	} catch {
		return;
	}
	update(record => record.visits++);
}

export function recordSavedExpense(): void {
	update(record => record.saves++);
}

export function recordInviteShown(): void {
	update(record => record.shown++);
}

export function recordInviteAccepted(): void {
	update(record => record.accepted++);
}

export function snoozeInvite(now = Date.now()): void {
	update(record => {
		record.dismissed++;
		record.snoozedUntil = now + NOT_NOW_SNOOZE_MS;
	});
}

export function closeInvite(now = Date.now()): void {
	update(record => {
		record.closes++;
		record.snoozedUntil = now + CLOSE_SNOOZE_MS;
	});
}

export function isIOSSafari(ua: string): boolean {
	return !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|DuckDuckGo|YaBrowser|FBAN|FBAV|Instagram|Line\//.test(ua);
}

export function installKind(): InviteKind | null {
	if (!browser || isInstalledApp() || pwaInstallState.isInstalled) return null;
	if (pwaInstallState.canInstall) return 'prompt';
	if (!getPlatformInfo().isIOS) return null;
	return isIOSSafari(navigator.userAgent) ? 'ios-safari' : 'ios-other';
}

export function dueInvite(now = Date.now()): InviteKind | null {
	const kind = installKind();
	if (!kind) return null;
	const record = readInvite();
	if (record.accepted > 0 || record.closes >= CLOSES_BEFORE_STOP) return null;
	if (now < record.snoozedUntil) return null;
	const used = record.visits >= VISITS_BEFORE_INVITE || record.saves >= SAVES_BEFORE_INVITE;
	return used ? kind : null;
}
