import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { pwaInstallState } from '../pwa';
import {
	CLOSE_SNOOZE_MS,
	INVITE_KEY,
	NOT_NOW_SNOOZE_MS,
	SAVE_SETTLE_MS,
	closeInvite,
	dueInvite,
	isIOSSafari,
	readInvite,
	recordAccountReady,
	recordInviteAccepted,
	recordSavedExpense,
	recordVisit,
	settlingFor,
	snoozeInvite,
	undoSavedExpense
} from '../pwa-invite';

const IPHONE_SAFARI =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const IPHONE_CHROME =
	'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1';
const DESKTOP_FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0';
const realUserAgent = navigator.userAgent;

function setUserAgent(ua: string) {
	Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

function used() {
	recordSavedExpense(0);
	recordSavedExpense(0);
}

beforeEach(() => {
	localStorage.clear();
	sessionStorage.clear();
	pwaInstallState.canInstall = true;
	pwaInstallState.isInstalled = false;
	pwaInstallState.isStandalone = false;
});

afterEach(() => {
	setUserAgent(realUserAgent);
	pwaInstallState.canInstall = false;
	delete (window.navigator as { standalone?: boolean }).standalone;
	vi.restoreAllMocks();
});

describe('when the invite becomes due', () => {
	test('not on a first visit with nothing saved', () => {
		recordVisit();
		expect(dueInvite()).toBeNull();
	});

	test('after the second saved expense, once its undo window has passed', () => {
		const now = 1_000_000;
		recordSavedExpense(now);
		expect(dueInvite(now + SAVE_SETTLE_MS)).toBeNull();
		expect(settlingFor(now)).toBe(0);
		recordSavedExpense(now);
		expect(dueInvite(now + 1)).toBeNull();
		expect(settlingFor(now + 1)).toBe(SAVE_SETTLE_MS - 1);
		expect(dueInvite(now + SAVE_SETTLE_MS)).toBe('prompt');
		expect(settlingFor(now + SAVE_SETTLE_MS)).toBe(0);
	});

	test('the settle wait outlasts the undo toast', async () => {
		const { UNDO_WINDOW_MS } = await import('../pending-deletes.svelte');
		expect(SAVE_SETTLE_MS).toBeGreaterThan(UNDO_WINDOW_MS);
	});

	test('an undone save does not count', () => {
		const now = 1_000_000;
		recordSavedExpense(now);
		recordSavedExpense(now);
		undoSavedExpense();
		expect(readInvite().saves).toBe(1);
		expect(dueInvite(now + SAVE_SETTLE_MS)).toBeNull();
		undoSavedExpense();
		undoSavedExpense();
		expect(readInvite().saves).toBe(0);
	});

	test('on the third visit, counting each browser session once', () => {
		recordVisit();
		recordVisit();
		expect(readInvite().visits).toBe(1);
		sessionStorage.clear();
		recordVisit();
		sessionStorage.clear();
		recordAccountReady(true);
		expect(dueInvite()).toBeNull();
		recordVisit();
		expect(readInvite().visits).toBe(3);
		expect(dueInvite()).toBe('prompt');
	});

	test('visits alone wait until the account has a car and an expense', () => {
		for (let visit = 0; visit < 3; visit++) {
			sessionStorage.clear();
			recordVisit();
		}
		expect(dueInvite()).toBeNull();
		recordAccountReady(true);
		expect(dueInvite()).toBe('prompt');
		recordAccountReady(false);
		expect(dueInvite()).toBeNull();
	});
});

describe('what each platform gets', () => {
	test('Chromium with an install event gets the install button', () => {
		used();
		expect(dueInvite()).toBe('prompt');
	});

	test('iPhone Safari gets the Add to Home Screen steps', () => {
		pwaInstallState.canInstall = false;
		setUserAgent(IPHONE_SAFARI);
		used();
		expect(dueInvite()).toBe('ios-safari');
	});

	test('other iPhone browsers are pointed to Safari', () => {
		pwaInstallState.canInstall = false;
		setUserAgent(IPHONE_CHROME);
		used();
		expect(dueInvite()).toBe('ios-other');
		expect(isIOSSafari(IPHONE_CHROME)).toBe(false);
		expect(isIOSSafari(IPHONE_SAFARI)).toBe(true);
		expect(isIOSSafari(`${IPHONE_SAFARI} [FBAN/FBIOS;FBAV/450.0]`)).toBe(false);
		expect(isIOSSafari(`${IPHONE_SAFARI} Instagram 350.0`)).toBe(false);
	});

	test('a browser that cannot install gets nothing', () => {
		pwaInstallState.canInstall = false;
		setUserAgent(DESKTOP_FIREFOX);
		used();
		expect(dueInvite()).toBeNull();
	});
});

describe('never when the app is installed', () => {
	test('running standalone', () => {
		(window.navigator as { standalone?: boolean }).standalone = true;
		used();
		expect(dueInvite()).toBeNull();
	});

	test('after the browser reports an install', () => {
		pwaInstallState.isInstalled = true;
		used();
		expect(dueInvite()).toBeNull();
	});

	test('after an accepted install on this device', () => {
		used();
		recordInviteAccepted();
		expect(dueInvite()).toBeNull();
	});
});

describe('remembering the answer', () => {
	test('Not now snoozes for 30 days', () => {
		used();
		const now = 1_000_000;
		snoozeInvite(now);
		expect(dueInvite(now + NOT_NOW_SNOOZE_MS - 1)).toBeNull();
		expect(dueInvite(now + NOT_NOW_SNOOZE_MS)).toBe('prompt');
		expect(readInvite().dismissed).toBe(1);
	});

	test('closing snoozes for a week, and the third close stops asking', () => {
		used();
		let now = 1_000_000;
		for (let close = 1; close <= 3; close++) {
			closeInvite(now);
			now += CLOSE_SNOOZE_MS;
			expect(dueInvite(now)).toBe(close < 3 ? 'prompt' : null);
		}
		expect(readInvite().closes).toBe(3);
	});

	test('a damaged record starts over instead of throwing', () => {
		localStorage.setItem(INVITE_KEY, '{not json');
		expect(readInvite().saves).toBe(0);
		localStorage.setItem(INVITE_KEY, JSON.stringify({ saves: 'many', closes: -4 }));
		expect(readInvite()).toMatchObject({ saves: 0, closes: 0 });
	});

	test('a full storage quota does not break saving an expense', () => {
		vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
			throw new DOMException('full', 'QuotaExceededError');
		});
		expect(() => recordSavedExpense()).not.toThrow();
		expect(() => recordVisit()).not.toThrow();
	});
});
