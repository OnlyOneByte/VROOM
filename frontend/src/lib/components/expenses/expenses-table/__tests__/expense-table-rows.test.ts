import { describe, expect, test } from 'vitest';
import type { Expense, UnitPreferences, Vehicle } from '#lib/types/index.ts';
import {
	buildDisplayRows,
	fillLabel,
	monthLabel,
	monthSections,
	odometerLabel,
	rowKey,
	rowTitle,
	tagsBesideCategory,
	visibleExpenses,
	type GroupRow,
	type VisibleExpenseOptions
} from '../expense-table-rows';

function expense(overrides: Partial<Expense> & Pick<Expense, 'id'>): Expense {
	return {
		vehicleId: 'v1',
		userId: 'u1',
		tags: [],
		category: 'fuel',
		amount: 10,
		date: '2024-03-15T12:00:00.000Z',
		createdAt: '2024-03-15T12:00:00.000Z',
		updatedAt: '2024-03-15T12:00:00.000Z',
		...overrides
	} as Expense;
}

const VEHICLES = new Map<string, Vehicle>([
	['v1', { id: 'v1', make: 'Toyota', model: 'Camry', nickname: 'Daily' } as Vehicle],
	['v2', { id: 'v2', make: 'Ford', model: 'F-150', nickname: 'Truck' } as Vehicle]
]);

const VIEW: VisibleExpenseOptions = {
	categoryFilter: '',
	filterByCategory: true,
	sortLocally: true,
	sortBy: 'date',
	sortOrder: 'desc'
};

describe('visibleExpenses', () => {
	const list = [
		expense({ id: 'a', category: 'fuel', amount: 5, date: '2024-01-01T00:00:00.000Z' }),
		expense({ id: 'b', category: 'maintenance', amount: 50, date: '2024-03-01T00:00:00.000Z' }),
		expense({ id: 'c', category: 'fuel', amount: 20, date: '2024-02-01T00:00:00.000Z' })
	];

	test('narrows to the active category when the filter is applied locally', () => {
		const ids = visibleExpenses(list, { ...VIEW, categoryFilter: 'fuel' }).map(e => e.id);

		expect(ids).toEqual(['c', 'a']);
	});

	test('narrows to any of several categories', () => {
		const ids = visibleExpenses(
			[...list, expense({ id: 'd', category: 'financial', date: '2024-04-01T00:00:00.000Z' })],
			{ ...VIEW, categoryFilter: 'fuel,maintenance' }
		).map(e => e.id);

		expect(ids).toEqual(['b', 'c', 'a']);
	});

	test('keeps every row when no category is selected', () => {
		expect(visibleExpenses(list, VIEW)).toHaveLength(3);
	});

	test('leaves the category alone when the parent already applied it', () => {
		const ids = visibleExpenses(list, {
			...VIEW,
			categoryFilter: 'fuel',
			filterByCategory: false
		}).map(e => e.id);

		expect(ids).toEqual(['b', 'c', 'a']);
	});

	test('sorts by the active field and direction when sorting locally', () => {
		const ids = visibleExpenses(list, { ...VIEW, sortBy: 'amount', sortOrder: 'asc' }).map(
			e => e.id
		);

		expect(ids).toEqual(['a', 'c', 'b']);
	});

	test('preserves the server order when sorting is left to the parent', () => {
		const ids = visibleExpenses(list, { ...VIEW, sortLocally: false, sortBy: 'amount' }).map(
			e => e.id
		);

		expect(ids).toEqual(['a', 'b', 'c']);
	});

	test('never reorders the array it was given', () => {
		const snapshot = list.map(e => e.id);

		visibleExpenses(list, { ...VIEW, sortBy: 'amount', sortOrder: 'asc' });

		expect(list.map(e => e.id)).toEqual(snapshot);
	});
});

describe('buildDisplayRows', () => {
	test('folds split siblings into one group row and keeps standalone expenses as they are', () => {
		const rows = buildDisplayRows(
			[
				expense({ id: 's1', date: '2024-03-20T00:00:00.000Z' }),
				expense({
					id: 'g1',
					groupId: 'g',
					vehicleId: 'v1',
					amount: 60,
					date: '2024-03-10T00:00:00.000Z'
				}),
				expense({
					id: 'g2',
					groupId: 'g',
					vehicleId: 'v2',
					amount: 40,
					date: '2024-03-10T00:00:00.000Z'
				})
			],
			VEHICLES,
			{ sortBy: 'date', sortOrder: 'desc' }
		);

		expect(rows.map(r => r.type)).toEqual(['standalone', 'group']);
		const group = rows[1] as GroupRow;
		expect(group.totalAmount).toBe(100);
		expect(group.children.map(c => c.id)).toEqual(['g1', 'g2']);
		expect(group.vehicleNames).toEqual(['Daily', 'Truck']);
	});

	test('lists each vehicle name once, and skips children whose vehicle is unknown', () => {
		const rows = buildDisplayRows(
			[
				expense({ id: 'g1', groupId: 'g', vehicleId: 'v1' }),
				expense({ id: 'g2', groupId: 'g', vehicleId: 'v1' }),
				expense({ id: 'g3', groupId: 'g', vehicleId: 'gone' })
			],
			VEHICLES,
			{ sortBy: 'date', sortOrder: 'desc' }
		);

		expect((rows[0] as GroupRow).vehicleNames).toEqual(['Daily']);
	});

	test('rounds the group total to cents', () => {
		const rows = buildDisplayRows(
			[
				expense({ id: 'g1', groupId: 'g', amount: 0.1 }),
				expense({ id: 'g2', groupId: 'g', amount: 0.2 })
			],
			VEHICLES,
			{ sortBy: 'amount', sortOrder: 'asc' }
		);

		expect((rows[0] as GroupRow).totalAmount).toBe(0.3);
	});

	test('ranks a group by its combined total, not by one portion, when sorting by amount', () => {
		const list = [
			expense({ id: 'single', amount: 50 }),
			expense({ id: 'g1', groupId: 'g', amount: 30 }),
			expense({ id: 'g2', groupId: 'g', amount: 30 })
		];

		expect(
			buildDisplayRows(list, VEHICLES, { sortBy: 'amount', sortOrder: 'desc' }).map(rowKey)
		).toEqual(['g', 'single']);
		expect(
			buildDisplayRows(list, VEHICLES, { sortBy: 'amount', sortOrder: 'asc' }).map(rowKey)
		).toEqual(['single', 'g']);
	});

	test('takes the group category, date, description and tags from its first child', () => {
		const rows = buildDisplayRows(
			[
				expense({
					id: 'g1',
					groupId: 'g',
					category: 'financial',
					description: 'Policy',
					tags: ['insurance'],
					date: '2024-02-02T00:00:00.000Z'
				}),
				expense({ id: 'g2', groupId: 'g', category: 'misc', description: 'ignored' })
			],
			VEHICLES,
			{ sortBy: 'date', sortOrder: 'desc' }
		);

		expect(rows[0]).toMatchObject({
			type: 'group',
			category: 'financial',
			description: 'Policy',
			tags: ['insurance'],
			date: '2024-02-02T00:00:00.000Z'
		});
	});

	test('gives a group with no tags an empty tag list', () => {
		const rows = buildDisplayRows(
			[expense({ id: 'g1', groupId: 'g', tags: undefined as unknown as string[] })],
			VEHICLES,
			{
				sortBy: 'date',
				sortOrder: 'desc'
			}
		);

		expect((rows[0] as GroupRow).tags).toEqual([]);
	});
});

describe('rowKey', () => {
	test('keys a standalone row by its expense id and a group row by its group id', () => {
		const rows = buildDisplayRows(
			[expense({ id: 'solo' }), expense({ id: 'g1', groupId: 'grp' })],
			VEHICLES,
			{ sortBy: 'date', sortOrder: 'desc' }
		);

		expect(rows.map(rowKey).sort()).toEqual(['grp', 'solo']);
	});
});

describe('tagsBesideCategory', () => {
	test('drops a tag that repeats the category id or label, in any case', () => {
		expect(tagsBesideCategory(['fuel', 'Costco', ' FUEL '], 'fuel')).toEqual(['Costco']);
		expect(tagsBesideCategory(['financial', 'loan'], 'financial')).toEqual(['loan']);
		expect(tagsBesideCategory(['Maintenance', 'oil'], 'maintenance')).toEqual(['oil']);
	});

	test('keeps every tag when none repeats the category, and handles no tags', () => {
		expect(tagsBesideCategory(['road trip'], 'fuel')).toEqual(['road trip']);
		expect(tagsBesideCategory(undefined, 'misc')).toEqual([]);
	});
});

describe('monthSections', () => {
	const local = (y: number, m: number, d: number) => new Date(y, m, d, 12).toISOString();

	test('splits date-sorted rows into one run per local month', () => {
		const rows = buildDisplayRows(
			[
				expense({ id: 'a', date: local(2026, 10, 21) }),
				expense({ id: 'b', date: local(2026, 10, 1) }),
				expense({ id: 'g1', groupId: 'g', date: local(2026, 9, 31) }),
				expense({ id: 'g2', groupId: 'g', date: local(2026, 9, 31) }),
				expense({ id: 'c', date: local(2026, 8, 5) })
			],
			VEHICLES,
			{ sortBy: 'date', sortOrder: 'desc' }
		);

		expect(monthSections(rows).map(s => [s.month, s.rows.map(rowKey)])).toEqual([
			['2026-11', ['a', 'b']],
			['2026-10', ['g']],
			['2026-09', ['c']]
		]);
	});

	test('an empty list has no sections', () => {
		expect(monthSections([])).toEqual([]);
	});
});

describe('monthLabel', () => {
	test('names the month and year', () => {
		expect(monthLabel('2026-11')).toBe('November 2026');
		expect(monthLabel('2027-01')).toBe('January 2027');
	});
});

describe('rowTitle', () => {
	test('uses the trimmed description and keeps the category for the meta line', () => {
		expect(rowTitle('  Arco ', 'fuel')).toEqual({ title: 'Arco', categoryInMeta: true });
	});

	test('falls back to the category name when there is no description', () => {
		expect(rowTitle('   ', 'maintenance')).toEqual({
			title: 'Maintenance',
			categoryInMeta: false
		});
		expect(rowTitle(undefined, 'misc')).toEqual({ title: 'Misc', categoryInMeta: false });
	});
});

describe('fillLabel', () => {
	const gallons: UnitPreferences = {
		distanceUnit: 'miles',
		volumeUnit: 'gallons_us',
		chargeUnit: 'kwh'
	};
	const litres: UnitPreferences = { ...gallons, distanceUnit: 'kilometers', volumeUnit: 'liters' };

	test('a fill-up shows its volume in the given unit', () => {
		expect(fillLabel(expense({ id: 'a', volume: 8.123 }), gallons)).toBe('8.12 gal');
		expect(fillLabel(expense({ id: 'b', volume: 40 }), litres)).toBe('40 L');
	});

	test('a charge shows kWh, and other categories or empty fills show nothing', () => {
		const charge = expense({ id: 'c', fuelType: 'Level 2 (AC)', charge: 51.6 });
		expect(fillLabel(charge, litres)).toBe('51.6 kWh');
		expect(fillLabel(expense({ id: 'd' }), gallons)).toBeNull();
		expect(fillLabel(expense({ id: 'e', category: 'misc', volume: 3 }), gallons)).toBeNull();
	});
});

describe('odometerLabel', () => {
	const miles: UnitPreferences = {
		distanceUnit: 'miles',
		volumeUnit: 'gallons_us',
		chargeUnit: 'kwh'
	};

	test('any entry with a reading shows it in the distance unit', () => {
		expect(odometerLabel(expense({ id: 'a', mileage: 45300 }), miles)).toBe('45,300 mi');
		const service = expense({ id: 'b', category: 'maintenance', mileage: 72000 });
		expect(odometerLabel(service, { ...miles, distanceUnit: 'kilometers' })).toBe('72,000 km');
	});

	test('an entry without a reading shows nothing', () => {
		expect(odometerLabel(expense({ id: 'c' }), miles)).toBeNull();
	});
});
