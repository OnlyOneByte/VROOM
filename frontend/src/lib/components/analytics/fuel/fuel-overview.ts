import type { FuelAdvancedResponse, FuelStatsResponse, MonthlyPrice } from '#lib/types/index.ts';
import { CHARGER_TYPE_LABELS } from '#lib/types/index.ts';
import { isInProgressPeriod, parseMonthToDate } from '#lib/utils/chart-formatters.ts';

export interface PriceSummary {
	fuelType: string;
	average: number;
	low: number;
	high: number;
	cheapestMonth: string;
	months: number;
	leftOutMonth: boolean;
}

function mainFuelType(history: MonthlyPrice[]): string | null {
	const types = new Map<string, { count: number; last: string }>();
	for (const item of history) {
		const t = types.get(item.fuelType) ?? { count: 0, last: '' };
		t.count += item.count;
		if (item.lastDate > t.last) t.last = item.lastDate;
		types.set(item.fuelType, t);
	}
	let best: { type: string; count: number; last: string } | null = null;
	for (const [type, t] of types) {
		if (!best || t.count > best.count || (t.count === best.count && t.last > best.last)) {
			best = { type, ...t };
		}
	}
	return best?.type ?? null;
}

export function priceSummary(history: MonthlyPrice[], now = new Date()): PriceSummary | null {
	const fuelType = mainFuelType(history);
	if (fuelType == null) return null;
	const monthly = history.filter(item => item.fuelType === fuelType);
	const complete = monthly.filter(
		m => !isInProgressPeriod(parseMonthToDate(m.month), 'month', now)
	);
	const ranked = complete.length > 0 ? complete : monthly;
	const cheapest = ranked.reduce((a, b) => (b.weightedPrice < a.weightedPrice ? b : a));
	const volume = monthly.reduce((sum, m) => sum + m.volume, 0);
	const cost = monthly.reduce((sum, m) => sum + m.weightedPrice * m.volume, 0);
	return {
		fuelType,
		average: cost / volume,
		low: cheapest.weightedPrice,
		high: Math.max(...ranked.map(m => m.weightedPrice)),
		cheapestMonth: cheapest.month,
		months: ranked.length,
		leftOutMonth: ranked.length < monthly.length
	};
}

export interface EconomyRow {
	vehicleId: string;
	label: string;
	value: number;
	share: number;
}

export function economyRows(radar: FuelAdvancedResponse['vehicleRadar']): EconomyRow[] {
	const rows = radar
		.flatMap(v => (v.fuelEfficiencyValue == null ? [] : [{ ...v, value: v.fuelEfficiencyValue }]))
		.sort((a, b) => b.value - a.value);
	const max = rows[0]?.value ?? 0;
	return rows.map(v => ({
		vehicleId: v.vehicleId,
		label: v.vehicleName,
		value: v.value,
		share: max > 0 ? v.value / max : 0
	}));
}

export interface FillupRow {
	vehicleId: string;
	label: string;
	count: number;
	volume: number;
	avgPrice: number | null;
}

export function fillupRows(totals: FuelStatsResponse['fillupsByVehicle']): FillupRow[] {
	return (totals ?? []).map(t => ({
		vehicleId: t.vehicleId,
		label: t.vehicleName,
		count: t.count,
		volume: t.volume,
		avgPrice: t.volume > 0 && t.cost > 0 ? t.cost / t.volume : null
	}));
}

type ChargerEntry = NonNullable<FuelStatsResponse['charging']>['byChargerType'][number];

export interface ChargerRow {
	key: ChargerEntry['chargerType'];
	label: string;
	sessions: number;
	share: number;
	rate: number | null;
}

export function chargerRows(byType: ChargerEntry[] | undefined): ChargerRow[] {
	return (byType ?? [])
		.filter(t => t.sessions > 0)
		.map(t => ({
			key: t.chargerType,
			label: t.chargerType === 'unspecified' ? 'Not set' : CHARGER_TYPE_LABELS[t.chargerType],
			sessions: t.sessions,
			share: t.energyShare,
			rate: t.pricePerEnergyUnit
		}));
}

export interface HomeSplit {
	homeShare: number;
	homeRate: number | null;
	awayRate: number | null;
}

export function homeSplit(byType: ChargerEntry[] | undefined): HomeSplit | null {
	const rows = (byType ?? []).filter(t => t.sessions > 0);
	const home = rows.find(t => t.chargerType === 'home');
	if (!home || rows.length < 2) return null;
	const away = rows.filter(
		t => t.chargerType !== 'home' && t.chargerType !== 'unspecified' && t.pricePerEnergyUnit != null
	);
	const energy = away.reduce((s, t) => s + t.energy, 0);
	const awayRate =
		energy > 0
			? away.reduce((s, t) => s + (t.pricePerEnergyUnit as number) * t.energy, 0) / energy
			: null;
	return { homeShare: home.energyShare, homeRate: home.pricePerEnergyUnit, awayRate };
}
