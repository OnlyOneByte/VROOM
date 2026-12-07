import { describe, expect, test } from 'vitest';
import { areaOf, groupByArea } from '../permission-areas.ts';

describe('permission areas', () => {
	test('a permission belongs to the area its second segment names, or to Car', () => {
		expect(areaOf({ id: 'vehicle.financing.read' })).toBe('Loan');
		expect(areaOf({ id: 'vehicle.driver_stats.read' })).toBe('Drivers');
		expect(areaOf({ id: 'vehicle.read' })).toBe('Car');
	});

	test('Show locations has its own area, right after Trips', () => {
		const rows = [
			{ id: 'vehicle.read' },
			{ id: 'vehicle.location.read' },
			{ id: 'vehicle.trip.read' }
		];
		expect(groupByArea(rows).map(g => g.area)).toEqual(['Trips', 'Locations', 'Car']);
	});

	test('groups keep the area order, drop empty areas and keep row order inside each', () => {
		const rows = [
			{ id: 'vehicle.read' },
			{ id: 'vehicle.trip.write' },
			{ id: 'vehicle.financing.read' },
			{ id: 'vehicle.trip.read' }
		];
		expect(groupByArea(rows).map(g => [g.area, g.rows.map(r => r.id)])).toEqual([
			['Loan', ['vehicle.financing.read']],
			['Trips', ['vehicle.trip.write', 'vehicle.trip.read']],
			['Car', ['vehicle.read']]
		]);
	});
});
