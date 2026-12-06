import { beforeEach, describe, expect, test } from 'vitest';
import { fireEvent, render } from '@testing-library/svelte';
import ExpensesTable from '../ExpensesTable.svelte';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { Expense, Vehicle } from '#lib/types/index.ts';

const VEHICLE: Vehicle = {
	id: 'v1',
	userId: 'u1',
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'car',
	trackFuel: true,
	trackCharging: false,
	nickname: 'Daily Driver',
	createdAt: '2024-01-01T00:00:00.000Z',
	updatedAt: '2024-01-01T00:00:00.000Z'
} as unknown as Vehicle;

const rowBase = {
	vehicleId: VEHICLE.id,
	userId: 'u1',
	canEdit: true,
	canDelete: true,
	createdAt: '2024-03-12T12:00:00.000Z',
	updatedAt: '2024-03-12T12:00:00.000Z'
};

const EXPENSES: Expense[] = [
	{
		...rowBase,
		id: 'e-standalone',
		tags: [],
		category: 'fuel',
		amount: 45.5,
		date: '2024-03-15T12:00:00.000Z'
	},
	{
		...rowBase,
		id: 'g-plain-a',
		tags: [],
		category: 'maintenance',
		amount: 60,
		date: '2024-03-12T12:00:00.000Z',
		groupId: 'g-plain'
	},
	{
		...rowBase,
		id: 'g-plain-b',
		tags: [],
		category: 'maintenance',
		amount: 40,
		date: '2024-03-12T12:00:00.000Z',
		groupId: 'g-plain'
	},
	{
		...rowBase,
		id: 'g-ins-a',
		tags: ['insurance'],
		category: 'financial',
		amount: 120,
		date: '2024-03-01T12:00:00.000Z',
		groupId: 'g-ins'
	},
	{
		...rowBase,
		id: 'g-ins-b',
		tags: ['insurance'],
		category: 'financial',
		amount: 80,
		date: '2024-03-01T12:00:00.000Z',
		groupId: 'g-ins'
	}
];

const INSURANCE_REASON = 'Delete the insurance policy to remove this expense';

const INTERACTIVE = 'a[href], button, [role="button"], input, select, textarea, [tabindex]';

function mountTable(props: Record<string, unknown> = {}) {
	return render(ExpensesTable, {
		expenses: EXPENSES,
		vehicles: [VEHICLE],
		onDelete: async () => {},
		...props
	});
}

function nestedInteractive(container: HTMLElement) {
	return [...container.querySelectorAll<HTMLElement>(INTERACTIVE)]
		.filter(el => el.querySelector(INTERACTIVE) !== null)
		.map(el => `${el.tagName}[${el.getAttribute('class')?.slice(0, 40)}]`);
}

function accessibleName(el: Element) {
	return (el.getAttribute('aria-label') ?? el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

async function pressKey(el: HTMLElement, key: 'Enter' | ' ') {
	el.focus();
	await fireEvent.keyDown(el, { key, bubbles: true });
	if (el.isConnected) await fireEvent.click(el);
	if (el.isConnected) await fireEvent.keyUp(el, { key, bubbles: true });
}

function confirmationDialog() {
	return document.body.querySelector('[role="alertdialog"]');
}

function byText<T extends Element>(root: HTMLElement, selector: string, text: string) {
	const match = [...root.querySelectorAll<T>(selector)].find(
		el => el.textContent?.includes(text) && el.querySelector(INTERACTIVE) === null
	);
	if (!match) throw new Error(`no leaf ${selector} containing "${text}"`);
	return match;
}

function compactRows(container: HTMLElement) {
	const list = container.querySelector('.divide-y');
	if (!list) throw new Error('the compact layout rendered no rows container');
	return [...list.children] as HTMLElement[];
}

function compactRow(container: HTMLElement, text: string) {
	const row = compactRows(container).find(el => el.textContent?.includes(text));
	if (!row) throw new Error(`no compact row containing "${text}"`);
	return row;
}

function compactRowsWith(container: HTMLElement, text: string) {
	return compactRows(container).filter(el => el.textContent?.includes(text));
}

beforeEach(() => appStore.clearNotifications());

describe('a row never nests one control inside another', () => {
	test('collapsed rows nest nothing', () => {
		const { container } = mountTable();

		expect(nestedInteractive(container)).toEqual([]);
	});

	test('a standalone row with its actions revealed nests nothing', async () => {
		const { container } = mountTable();
		const summary = byText<HTMLElement>(container, 'button', 'Fuel & charging');

		await fireEvent.click(summary);

		expect(byText(container, 'a[href]', 'Edit')).toBeTruthy();
		expect(byText(container, 'button', 'Delete')).toBeTruthy();
		expect(nestedInteractive(container)).toEqual([]);
		expect(accessibleName(summary)).not.toMatch(/Edit|Delete/);
	});

	test('a split row with its actions revealed nests nothing', async () => {
		const { container } = mountTable();
		const summary = byText<HTMLElement>(container, 'button', 'Maintenance');

		await fireEvent.click(summary);

		expect(byText(container, 'button', 'Delete')).toBeTruthy();
		expect(nestedInteractive(container)).toEqual([]);
		expect(accessibleName(summary)).not.toMatch(/Edit|Delete/);
	});

	test('a read-only row is not a control, because it has nothing to reveal', () => {
		const { container } = mountTable({
			canWrite: false,
			expenses: EXPENSES.map(row => ({ ...row, canEdit: false, canDelete: false }))
		});
		const row = compactRow(container, 'Fuel & charging');

		expect(row.matches(INTERACTIVE)).toBe(false);
		expect(row.querySelector(INTERACTIVE)).toBeNull();
	});
});

describe('rows and their actions are operable by keyboard', () => {
	test('Enter on a row reveals its actions and reports the state', async () => {
		const { container } = mountTable();
		const summary = byText<HTMLElement>(container, 'button', 'Fuel & charging');

		expect(summary.getAttribute('aria-expanded')).toBe('false');

		await pressKey(summary, 'Enter');

		expect(summary.getAttribute('aria-expanded')).toBe('true');
		expect(byText(container, 'button', 'Delete')).toBeTruthy();
	});

	test('Enter on a split row reveals its per-vehicle portions', async () => {
		const { container } = mountTable();

		await pressKey(byText<HTMLElement>(container, 'button', 'Maintenance'), 'Enter');

		expect(compactRowsWith(container, '$60.00')).toHaveLength(1);
		expect(compactRowsWith(container, '$40.00')).toHaveLength(1);
	});

	for (const key of ['Enter', ' '] as const) {
		test(`${key === ' ' ? 'Space' : 'Enter'} on a split row's Delete opens the confirmation`, async () => {
			const { container } = mountTable();
			await fireEvent.click(byText<HTMLElement>(container, 'button', 'Maintenance'));
			const del = byText<HTMLElement>(container, 'button', 'Delete');

			await pressKey(del, key);

			expect(del.isConnected).toBe(true);
			expect(confirmationDialog()?.textContent).toContain('split expense');
		});
	}

	test("a split with only one car's share on screen still confirms the whole split's total", async () => {
		const share = { ...EXPENSES[1]!, amount: 50, groupTotal: 100 };
		const { container } = mountTable({ expenses: [share] });
		await fireEvent.click(byText<HTMLElement>(container, 'button', 'Maintenance'));

		await pressKey(byText<HTMLElement>(container, 'button', 'Delete'), 'Enter');

		expect(confirmationDialog()?.textContent).toContain('$100.00');
		expect(confirmationDialog()?.textContent).not.toContain('$50.00');
	});

	test("Enter on a standalone row's Delete opens the confirmation", async () => {
		const { container } = mountTable();
		await fireEvent.click(byText<HTMLElement>(container, 'button', 'Fuel & charging'));
		const del = byText<HTMLElement>(container, 'button', 'Delete');

		await pressKey(del, 'Enter');

		expect(confirmationDialog()).not.toBeNull();
	});
});

describe('a Delete owned by an insurance policy explains itself', () => {
	test('it is focusable, announced as disabled, described by its reason, and explains when used', async () => {
		const { container } = mountTable();
		await fireEvent.click(byText<HTMLElement>(container, 'button', 'Financial'));
		const del = container.querySelector<HTMLButtonElement>('button[aria-disabled]')!;

		expect(del).not.toBeNull();
		expect(del.disabled).toBe(false);
		expect(del.textContent).toContain('Delete');
		del.focus();
		expect(document.activeElement).toBe(del);
		expect(del.getAttribute('aria-disabled')).toBe('true');
		expect(document.getElementById(del.getAttribute('aria-describedby')!)?.textContent).toBe(
			INSURANCE_REASON
		);
		expect(del.getAttribute('title')).toBe(INSURANCE_REASON);
		const classes = (del.getAttribute('class') ?? '').split(/\s+/);
		expect(classes).not.toContain('aria-disabled:pointer-events-none');
		expect(classes).toContain('aria-disabled:pointer-events-auto');

		await pressKey(del, 'Enter');

		expect(confirmationDialog()).toBeNull();
		expect(appStore.notifications.map(n => n.message)).toContain(INSURANCE_REASON);
	});

	test('a split group with no insurance tag is still deletable', async () => {
		const { container } = mountTable();
		await fireEvent.click(byText<HTMLElement>(container, 'button', 'Maintenance'));
		const del = byText<HTMLElement>(container, 'button', 'Delete');

		expect(del.getAttribute('aria-disabled')).toBeNull();

		await pressKey(del, 'Enter');

		expect(confirmationDialog()?.textContent).toContain('split expense');
	});
});
