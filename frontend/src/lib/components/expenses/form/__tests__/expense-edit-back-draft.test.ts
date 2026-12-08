import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { ApiError } from '#lib/utils/error-handling.ts';
import { BACK_DRAFTS_KEY } from '#lib/utils/offline-storage.ts';
import type { Expense, Vehicle } from '#lib/types/index.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { offlineChangeQueue } from '#lib/stores/offline.svelte.ts';
import { dateOnlyToISO } from '#lib/utils/formatters.ts';

type Snapshot = { id: string; capture: () => string | null; restore: (key: string | null) => void };

type Leaving = (navigation: { type: string; cancel: () => void }) => void;

const { nav, getExpense } = vi.hoisted(() => ({
	nav: { snapshots: [] as Snapshot[], leaving: [] as Leaving[] },
	getExpense: vi.fn<(id: string) => Promise<Expense | null>>()
}));

vi.mock('$app/navigation', () => ({
	snapshot: (options: Snapshot) => nav.snapshots.push(options),
	goto: vi.fn(() => Promise.resolve()),
	beforeNavigate: (callback: Leaving) => nav.leaving.push(callback),
	afterNavigate: vi.fn(),
	refreshAll: vi.fn()
}));

const CAMRY: Vehicle = {
	id: 'v1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
};

vi.mock('#lib/services/vehicle-api.ts', () => ({
	vehicleApi: { getVehicles: vi.fn(async () => [CAMRY]), getVehicle: vi.fn(async () => CAMRY) }
}));
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		getExpense,
		getSplitExpense: vi.fn(async () => ({
			groupId: 'g1',
			groupTotal: 100,
			splitMethod: 'even',
			siblings: [{ ...EXISTING, groupId: 'g1', groupTotal: 100, splitMethod: 'even', amount: 100 }]
		})),
		getExpensesByVehicle: vi.fn(async () => ({ data: [] })),
		getPhotos: vi.fn(async () => ({ data: [] })),
		getPhotoThumbnailUrl: vi.fn(() => '')
	}
}));

const ExpenseForm = (await import('../ExpenseForm.svelte')).default;

const EXISTING: Expense = {
	id: 'exp-1',
	canEdit: true,
	canDelete: true,
	vehicleId: 'v1',
	userId: 'u1',
	tags: [],
	category: 'maintenance',
	amount: 79.99,
	date: dateOnlyToISO('2026-05-10'),
	description: 'Oil change',
	createdAt: '2026-05-10T12:00:00.000Z',
	updatedAt: '2026-05-10T12:00:00.000Z'
};

function amount(): HTMLInputElement {
	return document.getElementById('amount') as HTMLInputElement;
}

function editSnapshot(): Snapshot {
	const found = nav.snapshots.find(s => s.id === 'expense-edit-form');
	if (!found) throw new Error('no edit snapshot');
	return found;
}

async function openEdit(expense: Expense) {
	nav.snapshots = [];
	nav.leaving = [];
	getExpense.mockResolvedValue(expense);
	render(ExpenseForm, { props: { expenseId: expense.id } });
	await screen.findByTestId('expense-edit-header');
	await vi.waitFor(() => expect(amount().value).not.toBe(''));
}

async function comeBack(key: string | null, expense: Expense) {
	cleanup();
	nav.snapshots = [];
	getExpense.mockResolvedValue(expense);
	render(ExpenseForm, { props: { expenseId: expense.id } });
	editSnapshot().restore(key);
	await screen.findByTestId('expense-edit-header');
	await vi.waitFor(() => expect(amount().value).not.toBe(''));
}

beforeEach(() => {
	sessionStorage.clear();
	appStore.clearNotifications();
	authStore.setUser({
		id: 'u1',
		email: 'ada@example.com',
		displayName: 'Ada',
		createdAt: '2026-01-01T00:00:00.000Z',
		updatedAt: '2026-01-01T00:00:00.000Z'
	});
	vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
});

afterEach(() => {
	cleanup();
	offlineChangeQueue.current = [];
	authStore.clearUser();
	vi.restoreAllMocks();
});

describe('Expense edit on Back', () => {
	test('unsaved edits come back when the entry has not changed', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		const key = editSnapshot().capture();
		expect(key).not.toBeNull();
		await comeBack(key, EXISTING);
		await vi.waitFor(() => expect(amount().value).toBe('85.00'));
	});

	test('an untouched edit form keeps nothing', async () => {
		await openEdit(EXISTING);
		expect(editSnapshot().capture()).toBeNull();
	});

	test('leaving after a save, which navigates with goto, keeps nothing', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		for (const leave of nav.leaving) leave({ type: 'goto', cancel: () => {} });
		expect(editSnapshot().capture()).toBeNull();
	});

	test('retyping the saved amount keeps nothing', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '79.99' } });
		expect(editSnapshot().capture()).toBeNull();
	});

	test('edits are dropped, with a notice, when the entry changed since', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		const key = editSnapshot().capture();
		const newer = { ...EXISTING, amount: 90, updatedAt: '2026-05-11T09:00:00.000Z' };
		await comeBack(key, newer);
		await vi.waitFor(() =>
			expect(appStore.notifications.map(n => n.message)).toContain(
				'This entry changed since you left it, so your unsaved edits were not kept.'
			)
		);
		expect(amount().value).toBe('90.00');
	});

	test('edits are dropped when the entry loads differently with the same updatedAt', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		const key = editSnapshot().capture();
		await comeBack(key, { ...EXISTING, amount: 95 });
		await vi.waitFor(() =>
			expect(appStore.notifications.map(n => n.message)).toContain(
				'This entry changed since you left it, so your unsaved edits were not kept.'
			)
		);
		expect(amount().value).toBe('95.00');
	});

	test('edits are dropped when an offline edit to the entry is waiting to sync', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		const key = editSnapshot().capture();
		offlineChangeQueue.current = [
			{
				kind: 'update',
				id: 'change-1',
				serverId: EXISTING.id,
				vehicleId: EXISTING.vehicleId,
				baseUpdatedAt: EXISTING.updatedAt,
				changes: { amount: 95 },
				timestamp: 1
			}
		];
		await comeBack(key, EXISTING);
		await vi.waitFor(() =>
			expect(appStore.notifications.map(n => n.message)).toContain(
				'This entry changed since you left it, so your unsaved edits were not kept.'
			)
		);
		expect(amount().value).toBe('95.00');
	});

	test('a restored change of car drops the loan payment link', async () => {
		const payment = {
			...EXISTING,
			category: 'financial' as const,
			sourceType: 'financing' as const,
			sourceId: 'loan-1'
		};
		await openEdit(payment);
		expect(screen.getByText('Financing payment')).toBeTruthy();
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		const key = editSnapshot().capture() ?? '';
		const all = JSON.parse(sessionStorage.getItem(BACK_DRAFTS_KEY) ?? '{}');
		const [owner, json] = all[key];
		const kept = JSON.parse(json);
		kept.value.form.vehicleId = 'v2';
		all[key] = [owner, JSON.stringify(kept)];
		sessionStorage.setItem(BACK_DRAFTS_KEY, JSON.stringify(all));

		await comeBack(key, payment);
		await vi.waitFor(() => expect(amount().value).toBe('85.00'));
		expect(screen.queryByText('Financing payment')).toBeNull();
	});

	test('edits survive a failed reload and come back after Retry', async () => {
		await openEdit(EXISTING);
		await fireEvent.input(amount(), { target: { value: '85.00' } });
		const key = editSnapshot().capture();
		cleanup();
		nav.snapshots = [];
		getExpense.mockRejectedValueOnce(new ApiError('Internal server error', 500));
		render(ExpenseForm, { props: { expenseId: EXISTING.id } });
		editSnapshot().restore(key);
		const card = await screen.findByTestId('expense-load-error');
		expect(appStore.notifications).toEqual([]);

		getExpense.mockResolvedValue(EXISTING);
		await fireEvent.click(within(card).getByRole('button', { name: 'Retry' }));
		await vi.waitFor(() => expect(amount().value).toBe('85.00'));
	});

	test('a split group edit keeps nothing', async () => {
		await openEdit({ ...EXISTING, groupId: 'g1', groupTotal: 100, splitMethod: 'even' });
		await screen.findByTestId('split-edit-note');
		await fireEvent.input(amount(), { target: { value: '120.00' } });
		expect(editSnapshot().capture()).toBeNull();
	});
});
