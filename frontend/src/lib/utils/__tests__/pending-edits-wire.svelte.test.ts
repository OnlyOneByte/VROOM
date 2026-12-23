import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BackendExpenseResponse, Expense } from '#lib/types/index.ts';

const appStore = vi.hoisted(() => ({
	addNotification: vi.fn(),
	dismissToast: vi.fn(),
	reset: vi.fn()
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({ appStore }));

const wire = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('#lib/services/api-client.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/services/api-client.ts')>()),
	apiClient: { get: wire.get, put: wire.put }
}));

import { fromBackendExpense } from '#lib/services/api-transformer.ts';
import { ApiError, REQUEST_TIMEOUT_MESSAGE } from '#lib/utils/error-handling.ts';
import {
	EDIT_TIMEOUT_MS,
	EXPENSE_CHANGED_MESSAGE,
	applyMyChanges,
	editFailureStates,
	resetPendingEdits,
	retryEdit,
	scheduleEdit,
	undoEdit
} from '../pending-edits.svelte.ts';

type Body = Record<string, unknown>;

const server: { row: BackendExpenseResponse; puts: Body[]; tick: number } = {
	row: {} as BackendExpenseResponse,
	puts: [],
	tick: 0
};

function seed(over: Partial<BackendExpenseResponse>): Expense {
	server.tick = 0;
	server.puts = [];
	server.row = {
		id: 'e1',
		vehicleId: 'v1',
		userId: 'u1',
		tags: [],
		category: 'maintenance',
		expenseAmount: 40,
		date: '2026-11-20T12:00:00.000Z',
		description: 'Oil',
		missedFillup: false,
		createdAt: '2026-11-20T12:00:00.000Z',
		updatedAt: '2026-11-20T12:00:00.000Z',
		...over
	};
	return fromBackendExpense(server.row);
}

function write(fields: Body): BackendExpenseResponse {
	const written = Object.entries(fields).filter(([, value]) => value !== undefined);
	server.tick += 1;
	server.row = {
		...server.row,
		...Object.fromEntries(written),
		updatedAt: `2026-11-20T12:00:${String(server.tick).padStart(2, '0')}.000Z`
	};
	return server.row;
}

function otherEditorSaves(fields: Partial<BackendExpenseResponse>): void {
	write(fields);
}

type WireOptions = { signal?: AbortSignal };

function neverAnswers(options: WireOptions | undefined): Promise<BackendExpenseResponse> {
	return new Promise((_, reject) => {
		options?.signal?.addEventListener('abort', () => reject(options.signal?.reason));
	});
}

async function hangsWithoutCommitting(
	_url: string,
	body: Body,
	options?: WireOptions
): Promise<BackendExpenseResponse> {
	server.puts.push(body);
	return neverAnswers(options);
}

async function commitsThenHangs(
	url: string,
	body: Body,
	options?: WireOptions
): Promise<BackendExpenseResponse> {
	await respond(url, body);
	return neverAnswers(options);
}

async function respond(_url: string, body: Body): Promise<BackendExpenseResponse> {
	server.puts.push(body);
	const { expectedUpdatedAt, timeZone: _zone, ...fields } = body;
	if (expectedUpdatedAt && expectedUpdatedAt !== server.row.updatedAt) {
		throw new ApiError('changed', 409, { updatedAt: server.row.updatedAt }, 'EXPENSE_CHANGED');
	}
	return write(fields);
}

function formPayload(before: Expense, over: Partial<Expense> = {}) {
	return {
		vehicleId: before.vehicleId,
		tags: before.tags,
		category: before.category,
		amount: before.amount,
		date: before.date,
		mileage: before.mileage,
		volume: before.volume,
		charge: before.charge,
		fuelType: before.fuelType,
		chargerType: null,
		description: before.description,
		location: undefined,
		currency: 'USD',
		missedFillup: false,
		sourceType: undefined,
		sourceId: undefined,
		...over
	};
}

function save(before: Expense, over: Partial<Expense>): void {
	scheduleEdit(before, { ...before, ...over }, formPayload(before, over));
}

async function settledPuts(count: number): Promise<void> {
	await vi.waitFor(() => expect(server.puts).toHaveLength(count));
	await new Promise(resolve => setTimeout(resolve, 0));
}

async function conflictShown(before: Expense, puts: number): Promise<void> {
	await settledPuts(puts);
	expect(editFailureStates([before])).toHaveLength(1);
}

describe('an online expense edit at the wire', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		wire.put.mockImplementation(respond);
		wire.get.mockImplementation(async () => server.row);
	});
	afterEach(() => resetPendingEdits());

	test('clearing a mileage reading sends null, and the server drops it', async () => {
		const before = seed({ mileage: 12000 });
		save(before, { mileage: undefined });
		await settledPuts(1);

		expect(server.puts[0]).toMatchObject({ mileage: null });
		expect(server.row.mileage).toBeNull();
	});

	test('a fill-up recategorised as maintenance sends volume null, and the server drops it', async () => {
		const before = seed({ category: 'fuel', fuelType: 'Regular', volume: 40, mileage: 1000 });
		save(before, { category: 'maintenance', volume: undefined, fuelType: undefined });
		await settledPuts(1);

		expect(server.puts[0]).toMatchObject({ volume: null, mileage: 1000 });
		expect(server.row.volume).toBeNull();
	});

	test('clearing an electric charge sends volume null', async () => {
		const before = seed({ category: 'fuel', fuelType: 'Electric', volume: 30 });
		expect(before.charge).toBe(30);
		save(before, { charge: undefined });
		await settledPuts(1);

		expect(server.puts[0]).toMatchObject({ volume: null });
		expect(server.row.volume).toBeNull();
	});

	test('an edit that leaves a blank mileage alone never sends it', async () => {
		const before = seed({});
		save(before, { amount: 55 });
		await settledPuts(1);

		expect(server.puts[0]).not.toHaveProperty('mileage');
		expect(server.puts[0]).not.toHaveProperty('volume');
	});

	test('a repeated conflict never claims the mileage another editor added as my edit', async () => {
		const before = seed({});
		otherEditorSaves({ description: 'Oil change' });
		save(before, { amount: 55 });
		await conflictShown(before, 1);

		otherEditorSaves({ mileage: 1200 });
		applyMyChanges('e1');
		await conflictShown(before, 2);

		applyMyChanges('e1');
		await settledPuts(3);

		expect(editFailureStates([before])).toEqual([]);
		expect(server.row).toMatchObject({ expenseAmount: 55, mileage: 1200 });
		for (const body of server.puts) expect(body).not.toHaveProperty('mileage');
	});

	test('a repeated conflict on a cleared reading still sends my clear', async () => {
		const before = seed({ mileage: 12000 });
		otherEditorSaves({ description: 'Oil change' });
		save(before, { mileage: undefined });
		await conflictShown(before, 1);

		otherEditorSaves({ description: 'Oil and filter' });
		applyMyChanges('e1');
		await conflictShown(before, 2);

		applyMyChanges('e1');
		await settledPuts(3);

		for (const body of server.puts) expect(body).toMatchObject({ mileage: null });
		expect(server.row.mileage).toBeNull();
	});

	test('an Undo that conflicts still restores the reading I cleared once applied', async () => {
		const before = seed({ mileage: 12000 });
		save(before, { mileage: undefined });
		await settledPuts(1);
		expect(server.row.mileage).toBeNull();

		otherEditorSaves({ location: 'Garage' });
		undoEdit('e1');
		await conflictShown(before, 2);

		applyMyChanges('e1');
		await settledPuts(3);

		expect(editFailureStates([before])).toEqual([]);
		expect(server.row).toMatchObject({ mileage: 12000, expenseAmount: 40 });
	});

	test('an Undo of an edit that never landed never clears the reading another editor saved', async () => {
		const before = seed({});
		otherEditorSaves({ mileage: 1200 });
		save(before, { mileage: 500 });
		undoEdit('e1');
		await conflictShown(before, 2);

		applyMyChanges('e1');
		await settledPuts(3);

		expect(editFailureStates([before])).toEqual([]);
		expect(server.puts[1]).not.toHaveProperty('mileage');
		expect(server.puts[2]).not.toHaveProperty('mileage');
		expect(server.row).toMatchObject({ mileage: 1200, expenseAmount: 40 });
	});

	test('an Undo of a record with mileage sends the stored reading and no new nulls', async () => {
		const before = seed({ category: 'fuel', fuelType: 'Regular', mileage: 12000, volume: 40 });
		save(before, { mileage: undefined, volume: undefined, amount: 55 });
		await settledPuts(1);
		expect(server.puts[0]).toMatchObject({ mileage: null, volume: null });

		undoEdit('e1');
		await settledPuts(2);

		const { expectedUpdatedAt: _expected, timeZone: _zone, ...undo } = server.puts[1] ?? {};
		expect(undo).toEqual({
			vehicleId: 'v1',
			tags: [],
			category: 'fuel',
			expenseAmount: 40,
			date: '2026-11-20T12:00:00.000Z',
			mileage: 12000,
			volume: 40,
			fuelType: 'Regular',
			chargerType: null,
			description: 'Oil',
			location: null,
			missedFillup: false
		});
		expect(server.row).toMatchObject({ mileage: 12000, volume: 40, expenseAmount: 40 });
	});

	test('an Undo after an edit that left the mileage alone sends the reading, not null', async () => {
		const before = seed({ mileage: 12000 });
		save(before, { amount: 55 });
		await settledPuts(1);

		undoEdit('e1');
		await settledPuts(2);

		expect(server.puts[1]).toMatchObject({ mileage: 12000 });
		expect(server.puts[1]).not.toHaveProperty('volume');
	});

	test('an Undo that conflicts keeps the mileage another editor added, which my edit never touched', async () => {
		const before = seed({});
		save(before, { amount: 55 });
		await settledPuts(1);

		otherEditorSaves({ mileage: 1200 });
		undoEdit('e1');
		await conflictShown(before, 2);

		applyMyChanges('e1');
		await settledPuts(3);

		expect(server.row).toMatchObject({ expenseAmount: 40, mileage: 1200 });
		for (const body of server.puts) expect(body).not.toHaveProperty('mileage');
	});
});

describe('an online expense edit whose save timed out', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.useFakeTimers();
		wire.put.mockImplementation(respond);
		wire.get.mockImplementation(async () => server.row);
	});
	afterEach(() => {
		resetPendingEdits();
		vi.useRealTimers();
	});

	test('Retry shows the conflict when another editor saved a reading over my uncommitted clear, and Apply my changes still clears it', async () => {
		const before = seed({ mileage: 12000 });
		wire.put.mockImplementationOnce(hangsWithoutCommitting);
		save(before, { mileage: undefined });
		await vi.advanceTimersByTimeAsync(EDIT_TIMEOUT_MS);
		expect(editFailureStates([before])).toEqual([
			['e1', expect.objectContaining({ error: REQUEST_TIMEOUT_MESSAGE })]
		]);

		otherEditorSaves({ mileage: 13000 });
		retryEdit('e1');
		await vi.advanceTimersByTimeAsync(0);

		expect(server.puts).toHaveLength(2);
		expect(server.puts[1]).toMatchObject({ mileage: null });
		expect(wire.get).toHaveBeenCalled();
		expect(server.row.mileage).toBe(13000);
		expect(editFailureStates([before])).toEqual([
			['e1', expect.objectContaining({ error: EXPENSE_CHANGED_MESSAGE, conflict: true })]
		]);

		applyMyChanges('e1');
		await vi.advanceTimersByTimeAsync(0);

		expect(server.puts).toHaveLength(3);
		expect(server.puts[2]).toMatchObject({ mileage: null });
		expect(server.row.mileage).toBeNull();
		expect(editFailureStates([before])).toEqual([]);
	});

	test('Retry finds my clear that the server committed before the timeout, and settles without a conflict', async () => {
		const before = seed({ mileage: 12000 });
		wire.put.mockImplementationOnce(commitsThenHangs);
		save(before, { mileage: undefined });
		await vi.advanceTimersByTimeAsync(EDIT_TIMEOUT_MS);
		expect(server.row.mileage).toBeNull();

		retryEdit('e1');
		await vi.advanceTimersByTimeAsync(0);

		expect(server.puts).toHaveLength(2);
		expect(server.row.mileage).toBeNull();
		expect(editFailureStates([before])).toEqual([]);
	});
});
