import { m } from '#lib/paraglide/messages.js';
import type { InsurancePolicy, ReminderWithVehicles, Vehicle } from '#lib/types/index.ts';
import { formatNumber } from '#lib/utils/formatters.ts';
import { getDaysRemaining, hasTermEnded } from '#lib/utils/insurance.ts';
import { isReminderTimeDue, soonDistance } from '#lib/utils/reminder-helpers.ts';
import { DAY_MS, type SharedSummary } from './period-data.ts';

export {
	RUNNING_CATEGORIES,
	PERIOD_DAYS,
	PERIOD_PHRASES,
	noPerDistanceReason,
	periodStartSeconds,
	combinePeriodSpend,
	periodSpendIn,
	type PeriodSpend
} from './period-data.ts';

export function ownerCurrencyMoved(
	shared: Pick<Vehicle, 'id' | 'ownerCurrency'>[],
	rows: SharedSummary[]
): boolean {
	const listed = new Map(shared.map(v => [v.id, v.ownerCurrency]));
	return rows.some(row => row.currency !== listed.get(row.vehicleId));
}

export function summaryCurrencies(rows: SharedSummary[]): Map<string, string> {
	const currencies = new Map<string, string>();
	for (const row of rows) if (row.currency) currencies.set(row.vehicleId, row.currency);
	return currencies;
}

export function withReloaded(shown: Vehicle[], reloaded: Vehicle[]): Vehicle[] {
	const latestById = new Map(reloaded.map(v => [v.id, v]));
	return shown.map(v => latestById.get(v.id) ?? v);
}

export const REMINDER_WINDOW_DAYS = 14;
export const RENEWAL_WINDOW_DAYS = 60;
export const LAPSED_RENEWAL_DAYS = 30;

export interface VehicleRow {
	id: string;
	name: string;
	detail: string;
	spend: number;
	runningPerDistance: number | null;
	currency?: string;
}

export function percentChange(current: number, previous: number | null): number | null {
	if (previous === null || previous <= 0) return null;
	return Math.round(((current - previous) / previous) * 100);
}

export interface AttentionItem {
	id: string;
	title: string;
	detail: string;
	status: 'overdue' | 'soon';
	dueAt: number;
	href: 'reminders' | 'insurance';
	action?: { label: string; href: string };
}

export function attentionItems(
	reminders: ReminderWithVehicles[],
	policies: InsurancePolicy[],
	vehicleName: (id: string) => string | undefined,
	formatDay: (date: Date) => string,
	now: number,
	distanceLabel: (vehicleId: string) => string = () => 'mi'
): AttentionItem[] {
	const reminderHorizon = now + REMINDER_WINDOW_DAYS * DAY_MS;
	const today = new Date(now);
	const items: AttentionItem[] = [];

	for (const { reminder, vehicleIds, mileageDue, currentOdometer } of reminders) {
		if (!reminder.isActive) continue;
		const names = vehicleIds.map(vehicleName).filter(Boolean).join(', ');
		const title = names ? `${reminder.name} · ${names}` : reminder.name;
		const unit = distanceLabel(vehicleIds[0] ?? '');
		if (mileageDue && reminder.nextDueOdometer !== null) {
			items.push({
				id: `reminder-${reminder.id}`,
				title,
				detail: m.dash_reached({ distance: formatNumber(reminder.nextDueOdometer, 0), unit }),
				status: 'overdue',
				dueAt: now,
				href: 'reminders'
			});
			continue;
		}
		const dueAt = reminder.nextDueDate ? new Date(reminder.nextDueDate).getTime() : Infinity;
		if (dueAt > reminderHorizon) {
			const target = reminder.nextDueOdometer;
			const left =
				typeof currentOdometer === 'number' && target !== null ? target - currentOdometer : null;
			if (left !== null && left > 0 && left <= soonDistance(unit)) {
				items.push({
					id: `reminder-${reminder.id}`,
					title,
					detail: m.dash_due_in({ distance: formatNumber(left, 0), unit }),
					status: 'soon',
					dueAt: reminderHorizon,
					href: 'reminders'
				});
			}
			continue;
		}
		const overdue = dueAt <= now;
		items.push({
			id: `reminder-${reminder.id}`,
			title,
			detail: (overdue ? m.dash_was_due : m.dash_due)({ date: formatDay(new Date(dueAt)) }),
			status: isReminderTimeDue(reminder, now) ? 'overdue' : 'soon',
			dueAt,
			href: 'reminders'
		});
	}

	for (const policy of policies) {
		if (!policy.isActive || policy.terms.length === 0) continue;
		const lastTerm = policy.terms.reduce((latest, term) =>
			getDaysRemaining(term.endDate, today) > getDaysRemaining(latest.endDate, today)
				? term
				: latest
		);
		const daysLeft = getDaysRemaining(lastTerm.endDate, today);
		if (daysLeft > RENEWAL_WINDOW_DAYS || daysLeft < -LAPSED_RENEWAL_DAYS) continue;
		const endAt = new Date(lastTerm.endDate).getTime();
		const overdue = hasTermEnded(lastTerm, today);
		items.push({
			id: `policy-${policy.id}`,
			title: m.dash_renewal({ company: policy.company }),
			detail: (overdue ? m.dash_ended : m.dash_ends)({ date: formatDay(new Date(endAt)) }),
			status: overdue ? 'overdue' : 'soon',
			dueAt: endAt,
			href: 'insurance'
		});
	}

	const rank = (item: AttentionItem) => (item.status === 'overdue' ? 0 : 1);
	return items.sort((a, b) => rank(a) - rank(b) || a.dueAt - b.dueAt);
}

export function highestMonth(
	months: Array<{ date: Date; amount: number }>
): { date: Date; amount: number } | null {
	let best: { date: Date; amount: number } | null = null;
	for (const month of months) {
		if (month.amount > 0 && (!best || month.amount > best.amount)) best = month;
	}
	return best;
}
