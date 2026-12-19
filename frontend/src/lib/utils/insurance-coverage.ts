import type { InsuranceCoverage, TermCar } from '#lib/types/index.ts';
import { formatCurrency, toDateInputValue } from '#lib/utils/formatters.ts';

export function stillOnTerm(car: Pick<TermCar, 'removedOn'>, today = new Date()): boolean {
	return !car.removedOn || toDateInputValue(car.removedOn) > toDateInputValue(today);
}

const LABELS: Record<string, string> = {
	bi: 'Bodily injury liability',
	pd: 'Property damage liability',
	csl: 'Combined liability',
	um_bi: 'Uninsured motorist injury',
	um_pd: 'Uninsured motorist damage',
	uim: 'Underinsured motorist',
	medpay: 'Medical payments',
	pip: 'Personal injury protection',
	collision: 'Collision',
	comprehensive: 'Comprehensive',
	glass: 'Glass',
	rental: 'Rental car',
	roadside: 'Roadside assistance',
	gap: 'Gap',
	custom_equipment: 'Custom equipment',
	rideshare: 'Rideshare',
	other: 'Other coverage'
};

export function coverageLabel(coverage: Pick<InsuranceCoverage, 'code' | 'label'>): string {
	return coverage.label?.trim() || LABELS[coverage.code] || LABELS['other'] || coverage.code;
}

export function coverageValue(coverage: InsuranceCoverage, currency?: string): string {
	const money = (value: number) => formatCurrency(value, currency);
	const parts: string[] = [];
	const limits = [coverage.limitPerPerson, coverage.limitPerAccident].filter(
		(value): value is number => value !== null
	);
	if (limits.length > 0) parts.push(limits.map(money).join(' / '));
	if (coverage.limitPerDay !== null) parts.push(`${money(coverage.limitPerDay)}/day`);
	if (coverage.limitAmount !== null) parts.push(`up to ${money(coverage.limitAmount)}`);
	if (coverage.deductible !== null) parts.push(`${money(coverage.deductible)} deductible`);
	return parts.length > 0 ? parts.join(' · ') : 'Included';
}

export function coverageRows(coverages: InsuranceCoverage[], vehicleIds: string[]) {
	const rows = new Map<
		string,
		{ key: string; label: string; shared: string | null; byCar: Map<string, string> }
	>();
	for (const coverage of coverages) {
		const key = `${coverage.code}:${coverage.label?.trim() ?? ''}`;
		const row = rows.get(key) ?? {
			key,
			label: coverageLabel(coverage),
			shared: null,
			byCar: new Map()
		};
		if (coverage.vehicleId === null) row.shared = coverageValue(coverage);
		else if (vehicleIds.includes(coverage.vehicleId))
			row.byCar.set(coverage.vehicleId, coverageValue(coverage));
		rows.set(key, row);
	}
	return [...rows.values()].filter(row => row.shared !== null || row.byCar.size > 0);
}
