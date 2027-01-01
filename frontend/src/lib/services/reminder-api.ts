import type {
	BackendExpenseResponse,
	Expense,
	RecurringCostSummary,
	Reminder,
	ReminderNotification,
	ReminderWithVehicles,
	TriggerResult
} from '#lib/types/index.ts';
import { apiClient, type ApiOptions } from './api-client';
import { fromBackendExpense } from './api-transformer';
import { buildQueryString } from './api-utils';
import { userTimeZone } from './analytics-api';
import { queuedFor } from '#lib/utils/sync/queued-for.ts';
import { UNEXPECTED_FAILURE_MESSAGE } from '#lib/utils/error-handling.ts';

function safeTimeZone(): string | undefined {
	try {
		return userTimeZone() || undefined;
	} catch {
		return undefined;
	}
}

interface ReminderListFilters {
	vehicleId?: string;
	type?: string;
	isActive?: boolean;
}

function buildReminderQuery(filters?: ReminderListFilters): string {
	if (!filters) return '';
	return buildQueryString({
		vehicleId: filters.vehicleId || undefined,
		type: filters.type || undefined,
		isActive: filters.isActive
	});
}

export const reminderApi = {
	async create(
		data: Partial<Reminder> & { vehicleIds: string[]; clientId?: string },
		options?: ApiOptions
	): Promise<ReminderWithVehicles> {
		return apiClient.post<ReminderWithVehicles>('/reminders', data, options);
	},

	async list(
		filters?: ReminderListFilters,
		options?: { fresh?: boolean }
	): Promise<ReminderWithVehicles[]> {
		return apiClient.get<ReminderWithVehicles[]>(
			`/reminders${buildReminderQuery(filters)}`,
			options
		);
	},

	async update(
		id: string,
		data: Partial<Reminder> & { vehicleIds?: string[]; expectedUpdatedAt?: string },
		options?: ApiOptions
	): Promise<ReminderWithVehicles> {
		return apiClient.put<ReminderWithVehicles>(
			`/reminders/${id}`,
			{ timeZone: safeTimeZone(), ...data },
			options
		);
	},

	async delete(id: string, expectedUpdatedAt?: string, options?: ApiOptions): Promise<void> {
		await apiClient.delete(`/reminders/${id}${buildQueryString({ expectedUpdatedAt })}`, options);
	},

	async trigger(): Promise<TriggerResult> {
		return apiClient.post<TriggerResult>(
			`/reminders/trigger${buildQueryString({ timeZone: safeTimeZone() })}`
		);
	},

	async markServiced(id: string): Promise<Reminder> {
		return apiClient.post<Reminder>(
			`/reminders/${id}/mark-serviced${buildQueryString({ timeZone: safeTimeZone() })}`
		);
	},

	async getMaterializedExpenses(id: string): Promise<Expense[]> {
		const data = await apiClient.get<BackendExpenseResponse[]>(`/reminders/${id}/expenses`);
		return data.map(fromBackendExpense);
	},

	async getRecurringCost(): Promise<RecurringCostSummary> {
		return apiClient.get<RecurringCostSummary>('/reminders/recurring-cost');
	},

	async getNotifications(unreadOnly?: boolean, owner?: string): Promise<ReminderNotification[]> {
		const query = unreadOnly ? '?unreadOnly=true' : '';
		return apiClient.get<ReminderNotification[]>(
			`/reminders/notifications${query}`,
			queuedFor(owner)
		);
	},

	async markNotificationRead(id: string): Promise<ReminderNotification> {
		return apiClient.put<ReminderNotification>(`/reminders/notifications/${id}/read`);
	},

	async markAllNotificationsRead(owner: string | undefined): Promise<{ count: number }> {
		if (!owner) throw new Error(UNEXPECTED_FAILURE_MESSAGE);
		return apiClient.put<{ count: number }>(
			'/reminders/notifications/read',
			undefined,
			queuedFor(owner)
		);
	}
};
