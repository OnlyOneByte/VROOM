import { beforeEach, describe, expect, test, vi } from 'vitest';

type Snapshot = { id: string; capture: () => unknown; restore: (value: unknown) => void };

const nav = vi.hoisted(() => ({
	before: (_navigation: { type: string }) => {},
	snapshot: null as Snapshot | null
}));

vi.mock('$app/navigation', () => ({
	beforeNavigate: (hook: typeof nav.before) => (nav.before = hook),
	snapshot: (options: Snapshot) => (nav.snapshot = options)
}));

const { keepDraftOnBack } = await import('../back-draft');

let restored: string[] = [];

beforeEach(() => {
	restored = [];
	keepDraftOnBack({ id: 'form', capture: () => 'typed', restore: draft => restored.push(draft) });
});

describe('keepDraftOnBack', () => {
	test('keeps the draft when the person leaves by a link or Back', () => {
		nav.before({ type: 'link' });
		expect(nav.snapshot?.capture()).toBe('typed');
		nav.before({ type: 'popstate' });
		expect(nav.snapshot?.capture()).toBe('typed');
		expect(nav.snapshot?.id).toBe('form');
	});

	test('keeps nothing when the form leaves by itself after Save, Cancel or Delete', () => {
		nav.before({ type: 'goto' });
		expect(nav.snapshot?.capture()).toBeNull();
	});

	test('restores a kept draft and ignores an empty one', () => {
		nav.snapshot?.restore('typed');
		nav.snapshot?.restore(null);
		expect(restored).toEqual(['typed']);
	});
});
