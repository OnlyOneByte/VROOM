<script lang="ts">
	import StatCardGrid from '#lib/components/charts/StatCardGrid.svelte';
	import { Banknote, Calendar, TrendingUp, Hash, DollarSign, TriangleAlert } from '@lucide/svelte';
	import { formatCurrency, formatDate, formatNumber } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { VehicleFinancing, UnitPreferences } from '#lib/types/index.ts';
	import { calculateLeaseOverage } from '#lib/utils/financing-calculations.ts';
	import type { AmortizationEntry } from '#lib/utils/financing-calculations.ts';

	interface Props {
		financing: VehicleFinancing;
		totalInterestPaid: number;
		totalPrincipalPaid: number;
		estimatedPayoffDate: Date;
		paymentsCount: number;
		amortizationSchedule?: AmortizationEntry[];
		mileageUsed?: number;
		unitPreferences?: UnitPreferences;
		currency?: string | undefined;
	}

	let {
		currency,
		financing,
		totalInterestPaid,
		totalPrincipalPaid,
		estimatedPayoffDate,
		paymentsCount,
		amortizationSchedule = [],
		mileageUsed = 0,
		unitPreferences
	}: Props = $props();

	let units = $derived(unitPreferences ?? settingsStore.unitPreferences);
	let distLabel = $derived(getDistanceUnitLabel(units.distanceUnit, true));

	let isLoanWithApr = $derived(
		financing.financingType === 'loan' && financing.apr != null && financing.apr > 0
	);

	let remainingMonths = $derived(Math.max(0, financing.termMonths - paymentsCount));

	let totalCostOfLoan = $derived.by(() => {
		if (!isLoanWithApr || amortizationSchedule.length === 0) return financing.originalAmount;
		const totalProjectedInterest = amortizationSchedule.reduce(
			(sum, entry) => sum + entry.interestAmount,
			0
		);
		return financing.originalAmount + totalProjectedInterest;
	});

	let interestPercentage = $derived.by(() => {
		if (financing.originalAmount <= 0) return 0;
		const totalInterest = totalCostOfLoan - financing.originalAmount;
		return Math.round((totalInterest / financing.originalAmount) * 100);
	});

	let leaseOverage = $derived(calculateLeaseOverage(financing, mileageUsed));
	let excessMiles = $derived(leaseOverage.excessMiles);
	let overageCost = $derived(leaseOverage.overageCost);

	let metricItems = $derived.by(() => {
		const items: Array<{
			label: string;
			value: string | number;
			icon: typeof TrendingUp;
			iconColor: string;
			subtitle: string;
		}> = [];

		if (isLoanWithApr) {
			items.push({
				label: 'Principal vs interest',
				value: formatCurrency(totalPrincipalPaid, currency),
				subtitle: `+ ${formatCurrency(totalInterestPaid, currency)} interest`,
				icon: TrendingUp,
				iconColor: 'chart-1'
			});
		}

		items.push({
			label: 'Payments made',
			value: paymentsCount,
			subtitle: `of ${financing.termMonths} scheduled`,
			icon: Hash,
			iconColor: 'chart-3'
		});

		items.push({
			label: financing.financingType === 'lease' ? 'Lease end date' : 'Estimated payoff',
			value: formatDate(estimatedPayoffDate),
			subtitle: `${remainingMonths} month${remainingMonths !== 1 ? 's' : ''} remaining`,
			icon: Calendar,
			iconColor: 'chart-4'
		});

		if (isLoanWithApr) {
			items.push({
				label: 'Total cost of loan',
				value: formatCurrency(totalCostOfLoan, currency),
				subtitle: `${interestPercentage}% over principal`,
				icon: Banknote,
				iconColor: 'chart-5'
			});
		}

		if (financing.financingType === 'lease' && financing.residualValue) {
			items.push({
				label: 'Residual value (buyout)',
				value: formatCurrency(financing.residualValue, currency),
				subtitle: 'End-of-lease purchase option',
				icon: DollarSign,
				iconColor: 'chart-5'
			});
		}

		if (
			financing.financingType === 'lease' &&
			financing.mileageLimit &&
			financing.excessMileageFee
		) {
			items.push({
				label: 'Mileage overage',
				value:
					excessMiles > 0 ? formatCurrency(overageCost, currency) : formatCurrency(0, currency),
				subtitle: `${excessMiles > 0 ? `${formatNumber(excessMiles, 0)} ${distLabel} over` : 'Within limit'} · ${formatCurrency(financing.excessMileageFee, currency)}/${distLabel}`,
				icon: TriangleAlert,
				iconColor: excessMiles > 0 ? 'destructive' : 'chart-2'
			});
		}

		return items;
	});
</script>

<StatCardGrid items={metricItems} columns={4} />
