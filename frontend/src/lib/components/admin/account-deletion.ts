export interface DeletionCounts {
	vehicles: number;
	expenses: number;
}

export interface AccountDeletionPlan {
	refusal: 'self' | 'last_admin' | null;
	handedOver: DeletionCounts;
	deleted: DeletionCounts;
	accessEnds: number;
}

function plural(count: number, one: string, many: string) {
	return `${count} ${count === 1 ? one : many}`;
}

export function countsLine({ vehicles, expenses }: DeletionCounts) {
	return `${plural(vehicles, 'vehicle', 'vehicles')} · ${plural(expenses, 'expense', 'expenses')}`;
}

export function accessLine(count: number) {
	return plural(count, 'shared vehicle', 'shared vehicles');
}
