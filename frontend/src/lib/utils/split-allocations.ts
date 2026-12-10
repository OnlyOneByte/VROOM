import type { SplitConfig } from '#lib/types/index.ts';
import { fromMinor, toMinor } from '#lib/utils/formatters.ts';

export type SplitAllocationDraft = { vehicleId: string; amount?: number; percentage?: number };
type Allocation = SplitAllocationDraft;

export function resetSplitAllocations(
	method: 'even' | 'absolute' | 'percentage',
	vehicleIds: string[]
): SplitAllocationDraft[] {
	if (method === 'even') return [];
	if (method === 'absolute') return vehicleIds.map(id => ({ vehicleId: id, amount: 0 }));
	const pct = vehicleIds.length > 0 ? 100 / vehicleIds.length : 0;
	return vehicleIds.map(id => ({ vehicleId: id, percentage: Math.round(pct * 10) / 10 }));
}

export function buildSplitConfig(
	method: 'even' | 'absolute' | 'percentage',
	vehicleIds: string[],
	allocations: SplitAllocationDraft[]
): SplitConfig {
	if (method === 'even') return { method: 'even', vehicleIds };
	if (method === 'absolute') {
		return {
			method: 'absolute',
			allocations: allocations.map(a => ({ vehicleId: a.vehicleId, amount: a.amount ?? 0 }))
		};
	}
	return {
		method: 'percentage',
		allocations: allocations.map(a => ({ vehicleId: a.vehicleId, percentage: a.percentage ?? 0 }))
	};
}

export function splitPercentageBasisPoints(allocations: Allocation[]): number {
	return Math.round(allocations.reduce((sum, a) => sum + (a.percentage ?? 0), 0) * 100);
}

export function splitPercentagesTotal100(allocations: Allocation[]): boolean {
	return splitPercentageBasisPoints(allocations) === 10_000;
}

export function splitAmountsMatchTotal(
	allocations: Allocation[],
	totalAmount: number,
	currency?: string
): boolean {
	const sum = allocations.reduce((s, a) => s + (a.amount ?? 0), 0);
	return toMinor(sum, currency) === toMinor(totalAmount, currency);
}

export function evenSplitAmounts(totalAmount: number, count: number, currency?: string): number[] {
	const total = toMinor(totalAmount, currency);
	const base = Math.floor(total / count);
	const remainder = total - base * count;
	return Array.from({ length: count }, (_, i) =>
		fromMinor(base + (i < remainder ? 1 : 0), currency)
	);
}

export function splitProblem(
	method: 'even' | 'absolute' | 'percentage',
	allocations: Allocation[],
	totalAmount: number,
	currency?: string
): string | undefined {
	if (method === 'percentage' && !splitPercentagesTotal100(allocations)) {
		return 'Split percentages must total 100%';
	}
	if (method === 'absolute' && !splitAmountsMatchTotal(allocations, totalAmount, currency)) {
		return 'Split amounts must total the premium';
	}
	return undefined;
}
