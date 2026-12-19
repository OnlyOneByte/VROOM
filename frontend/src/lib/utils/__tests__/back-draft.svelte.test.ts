import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { flushSync } from 'svelte';

type Snapshot = { id: string; capture: () => string | null; restore: (key: string | null) => void };

const nav = vi.hoisted(() => ({
	before: (_navigation: { type: string }) => {},
	after: () => {},
	snapshot: null as unknown as Snapshot
}));

vi.mock('$app/navigation', () => ({
	beforeNavigate: (hook: typeof nav.before) => (nav.before = hook),
	afterNavigate: (hook: typeof nav.after) => (nav.after = hook),
	snapshot: (options: Snapshot) => (nav.snapshot = options)
}));

const { keepDraftOnBack } = await import('../back-draft.svelte');
const { authStore } = await import('#lib/stores/auth.svelte.ts');
const { clearOfflineCaches } = await import('#lib/utils/offline-owner.ts');

const user = (id: string) => ({
	id,
	email: `${id}@example.com`,
	displayName: id,
	createdAt: '2026-01-01T00:00:00Z',
	updatedAt: '2026-01-01T00:00:00Z'
});

let restored: unknown[] = [];
let typed: unknown = 'typed';
const form = $state({ saving: false });
let stop = () => {};

beforeEach(() => {
	restored = [];
	typed = 'typed';
	form.saving = false;
	sessionStorage.clear();
	authStore.setUser(user('ana'));
	stop = $effect.root(() => {
		keepDraftOnBack({
			id: 'form',
			capture: () => typed,
			restore: draft => restored.push(draft),
			saving: () => form.saving
		});
	});
	flushSync();
});

afterEach(() => stop());

function leaveAndComeBack(type: string): void {
	const key = type === 'popstate' ? nav.snapshot.capture() : null;
	nav.before({ type });
	const captured = type === 'popstate' ? key : nav.snapshot.capture();
	nav.snapshot.restore(captured);
}

describe('keepDraftOnBack', () => {
	test('keeps the draft when the person leaves by a link or Back', () => {
		leaveAndComeBack('link');
		leaveAndComeBack('popstate');
		expect(restored).toEqual(['typed', 'typed']);
	});

	test('keeps nothing when the form leaves by itself after Save, Cancel or Delete', () => {
		leaveAndComeBack('goto');
		expect(restored).toEqual([]);
	});

	test('keeps nothing while a save is in flight, even if the person taps away', () => {
		form.saving = true;
		flushSync();
		leaveAndComeBack('link');
		leaveAndComeBack('popstate');
		expect(restored).toEqual([]);
	});

	test('a link tapped mid-save never keeps the saved entry, even when the save goto skips the hook', () => {
		form.saving = true;
		flushSync();
		nav.before({ type: 'link' });
		expect(nav.snapshot.capture()).toBeNull();
		form.saving = false;
		flushSync();
		const key = nav.snapshot.capture();
		nav.snapshot.restore(key);
		expect(restored).toEqual([]);
	});

	test('a save that failed with no navigation keeps the entry for Back, unchanged or edited', () => {
		form.saving = true;
		flushSync();
		form.saving = false;
		flushSync();
		leaveAndComeBack('popstate');
		expect(restored).toEqual(['typed']);

		typed = 'typed, then fixed after a failed save';
		leaveAndComeBack('link');
		expect(restored).toEqual(['typed', 'typed, then fixed after a failed save']);
	});

	test('a goto that stayed on the page does not cost the next Back its draft', () => {
		nav.before({ type: 'goto' });
		nav.after();
		leaveAndComeBack('popstate');
		expect(restored).toEqual(['typed']);
	});

	test('a draft is never shown to another account, and signing out deletes them all', () => {
		nav.before({ type: 'link' });
		const key = nav.snapshot.capture();
		authStore.setUser(user('ben'));
		nav.snapshot.restore(key);
		expect(restored).toEqual([]);

		authStore.setUser(user('ana'));
		nav.before({ type: 'link' });
		const kept = nav.snapshot.capture();
		clearOfflineCaches('ana');
		nav.snapshot.restore(kept);
		expect(restored).toEqual([]);
		expect(sessionStorage.getItem('vroom:back-drafts') ?? '{}').toBe('{}');
	});

	test('nothing is stored once signed out, so a sign-out that reloads leaves no draft behind', () => {
		authStore.clearUser();
		nav.before({ type: 'link' });
		expect(nav.snapshot.capture()).toBeNull();
		expect(sessionStorage.getItem('vroom:back-drafts')).toBeNull();
	});

	test('a draft that is not plain data, such as a Date, is not kept rather than kept wrong', () => {
		typed = { when: new Date('2026-03-01T00:00:00Z') };
		nav.before({ type: 'link' });
		expect(nav.snapshot.capture()).toBeNull();
	});

	test('an empty or blank text draft stores nothing', () => {
		for (const blank of ['', '   ']) {
			typed = blank;
			nav.before({ type: 'link' });
			expect(nav.snapshot.capture()).toBeNull();
		}
		expect(sessionStorage.getItem('vroom:back-drafts')).toBeNull();
	});

	test('a plain draft keeps its values exactly', () => {
		typed = { amount: '42.17', tags: ['oil'], missedFillup: false, mileage: 0 };
		leaveAndComeBack('link');
		expect(restored).toEqual([{ amount: '42.17', tags: ['oil'], missedFillup: false, mileage: 0 }]);
	});
});
