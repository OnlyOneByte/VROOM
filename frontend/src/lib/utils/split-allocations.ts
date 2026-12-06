import { fromMinor, toMinor } from '#lib/utils/formatters.ts';

interface Allocation {
	vehicleId: string;
	amount?: number;
	percentage?: number;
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
