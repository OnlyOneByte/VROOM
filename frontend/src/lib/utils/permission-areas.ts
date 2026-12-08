const AREAS: Record<string, string> = {
	financing: 'Loan',
	insurance: 'Insurance',
	expense: 'Expenses',
	odometer: 'Odometer',
	trip: 'Trips',
	location: 'Locations',
	reminder: 'Reminders',
	photo: 'Photos',
	driver: 'Drivers',
	driver_stats: 'Drivers',
	share: 'People',
	community: 'Community',
	assistant: 'Assistant'
};

export const AREA_ORDER = [...new Set([...Object.values(AREAS), 'Car'])];

export const areaOf = (permission: { id: string }): string =>
	AREAS[permission.id.split('.')[1] ?? ''] ?? 'Car';

export function groupByArea<T extends { id: string }>(
	rows: readonly T[]
): { area: string; rows: T[] }[] {
	return AREA_ORDER.map(area => ({ area, rows: rows.filter(row => areaOf(row) === area) })).filter(
		group => group.rows.length > 0
	);
}
