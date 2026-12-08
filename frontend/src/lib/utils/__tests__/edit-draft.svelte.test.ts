import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { flushSync } from 'svelte';

type Snapshot = { id: string; capture: () => string | null; restore: (key: string | null) => void };

const nav = vi.hoisted(() => ({
	before: (_navigation: { type: string }) => {},
	snapshot: null as unknown as Snapshot
}));

vi.mock('$app/navigation', () => ({
	beforeNavigate: (hook: typeof nav.before) => (nav.before = hook),
	afterNavigate: () => {},
	snapshot: (options: Snapshot) => (nav.snapshot = options)
}));

const { keepEditDraftOnBack, EDIT_DRAFT_DROPPED } = await import('../back-draft.svelte');
const { authStore } = await import('#lib/stores/auth.svelte.ts');
const { appStore } = await import('#lib/stores/app.svelte.ts');

type Fields = { name: string; miles: number; openedAt: number };
type Record = { version: string; fields: Fields };

let values: Fields;
let record: Record | null;
let loaded: () => void = () => {};
let stop = () => {};

const SAVED: Record = { version: 'r1@1', fields: { name: 'Camry', miles: 100, openedAt: 1 } };

function open(server: Record | null, opened = 1) {
	stop();
	values = { name: '', miles: 0, openedAt: opened };
	record = null;
	stop = $effect.root(() => {
		loaded = keepEditDraftOnBack<Fields>({
			id: 'edit',
			version: () => record?.version ?? null,
			capture: () => ({ ...values }),
			compare: ({ openedAt: _openedAt, ...rest }) => rest,
			apply: draft => Object.assign(values, draft),
			saving: () => false
		});
	});
	flushSync();
	return {
		load() {
			record = server;
			if (server) values = { ...server.fields, openedAt: opened };
			loaded();
		}
	};
}

function leave(): string | null {
	nav.before({ type: 'link' });
	return nav.snapshot.capture();
}

const notices = () => appStore.notifications.map(n => n.message);

beforeEach(() => {
	sessionStorage.clear();
	appStore.clearNotifications();
	authStore.setUser({
		id: 'ana',
		email: 'ana@example.com',
		displayName: 'Ana',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z'
	});
});

afterEach(() => {
	stop();
	stop = () => {};
	authStore.clearUser();
});

describe('keepEditDraftOnBack', () => {
	test('keeps nothing for an untouched form, or one changed only in ignored fields', () => {
		open(SAVED).load();
		expect(leave()).toBeNull();
		values.openedAt = 99;
		expect(leave()).toBeNull();
	});

	test('keeps nothing before the record has loaded', () => {
		open(SAVED);
		values.name = 'typed';
		expect(leave()).toBeNull();
	});

	test('brings edits back when the record loads the same, before or after the restore', () => {
		open(SAVED).load();
		values.name = 'Camry LE';
		const key = leave();

		const early = open(SAVED, 5);
		early.load();
		nav.snapshot.restore(key);
		expect(values).toEqual({ name: 'Camry LE', miles: 100, openedAt: 1 });

		open(SAVED).load();
		values.miles = 120;
		const second = leave();
		const late = open(SAVED, 5);
		nav.snapshot.restore(second);
		late.load();
		expect(values).toEqual({ name: 'Camry', miles: 120, openedAt: 1 });
		expect(notices()).toEqual([]);
	});

	test('drops edits, with a notice, when the version moved', () => {
		open(SAVED).load();
		values.name = 'Camry LE';
		const key = leave();
		const newer = open({ ...SAVED, version: 'r1@2' });
		nav.snapshot.restore(key);
		newer.load();
		expect(values.name).toBe('Camry');
		expect(notices()).toEqual([EDIT_DRAFT_DROPPED]);
	});

	test('drops edits, with a notice, when the record loads differently under the same version', () => {
		open(SAVED).load();
		values.name = 'Camry LE';
		const key = leave();
		const queued = open({ ...SAVED, fields: { ...SAVED.fields, miles: 150 } });
		nav.snapshot.restore(key);
		queued.load();
		expect(values).toEqual({ name: 'Camry', miles: 150, openedAt: 1 });
		expect(notices()).toEqual([EDIT_DRAFT_DROPPED]);
	});

	test('waits through a failed load and applies on the first successful one', () => {
		open(SAVED).load();
		values.name = 'Camry LE';
		const key = leave();
		const retry = open(SAVED);
		nav.snapshot.restore(key);
		expect(values.name).toBe('');
		retry.load();
		expect(values.name).toBe('Camry LE');
	});
});
