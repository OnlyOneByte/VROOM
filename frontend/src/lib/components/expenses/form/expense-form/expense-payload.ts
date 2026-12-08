import { dateOnlyToISO } from '#lib/utils/formatters.ts';
import type { ExpenseCategory } from '#lib/types/index.ts';
import { isElectricFuelType } from '#lib/utils/units.ts';
import { hasMileageEntry } from '../expense-form-validation';
import type { ExpenseFormData } from './expense-form-data';
import type { LocationsCleared } from '#lib/location/location-cleared.ts';

interface ExpensePayloadContext {
	currency: string;
	sourceType: string | null;
	sourceId: string | null;
	cleared?: LocationsCleared | null;
}

export function buildExpenseData(form: ExpenseFormData, ctx: ExpensePayloadContext) {
	const isFuel = form.category === 'fuel';
	const keepsPoint = form.pointEdited && !ctx.cleared;
	const dropsFinancingLink = ctx.sourceType === 'financing' && form.category !== 'financial';
	return {
		vehicleId: form.vehicleId,
		tags: form.tags,
		category: form.category as ExpenseCategory,
		amount: parseFloat(form.amount),
		date: dateOnlyToISO(form.date),
		mileage: hasMileageEntry(form.mileage) ? parseInt(form.mileage) : undefined,
		volume: isFuel && form.volume ? parseFloat(form.volume) : undefined,
		charge: isFuel && form.charge ? parseFloat(form.charge) : undefined,
		fuelType: (isFuel && form.fuelType) || undefined,
		chargerType: (isFuel && isElectricFuelType(form.fuelType) && form.chargerType) || null,
		description: form.description || undefined,
		location: (!ctx.cleared?.labels && form.location) || undefined,
		...(keepsPoint && {
			latE6: form.point?.latE6 ?? null,
			lngE6: form.point?.lngE6 ?? null,
			...(form.point && form.pointPrecision && { locPrecision: form.pointPrecision })
		}),
		currency: ctx.currency,
		sourceType: dropsFinancingLink ? undefined : (ctx.sourceType ?? undefined),
		sourceId: dropsFinancingLink ? undefined : (ctx.sourceId ?? undefined),
		missedFillup: isFuel && form.missedFillup
	};
}
