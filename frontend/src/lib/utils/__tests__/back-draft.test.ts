import { beforeEach, describe, expect, test, vi } from 'vitest';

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

const { keepDraftOnBack } = await import('../back-draft');
const { authStore } = await import('#lib/stores/auth.svelte.ts');
const { clearOfflineCaches } = await import('../offline-storage');

const user = (id: string) => ({
	id,
	email: `${id}@example.com`,
	displayName: id,
	createdAt: '2026-01-01T00:00:00Z',
	updatedAt: '2026-01-01T00:00:00Z'
});

let restored: string[] = [];
let saving = false;

beforeEach(() => {
	restored = [];
	saving = false;
	sessionStorage.clear();
	authStore.setUser(user('ana'));
	keepDraftOnBack({
		id: 'form',
		capture: () => 'typed',
		restore: draft => restored.push(draft),
		saving: () => saving
	});
});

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

	test('keeps nothing while a save is still in flight, even if the person taps away', () => {
		saving = true;
		leaveAndComeBack('link');
		leaveAndComeBack('popstate');
		expect(restored).toEqual([]);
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
});
