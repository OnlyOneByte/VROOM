import type {
	BackendExpenseResponse,
	Expense,
	ExpenseCategory,
	ExpenseCountResponse,
	ExpenseSummary,
	ImportColumnMapping,
	PaginatedResponse,
	Photo,
	SplitConfig,
	SplitExpenseGroup
} from '#lib/types/index.ts';
import type { DetectedImportFormat, ImportFormatList } from '#lib/types/import-mapping.ts';
import {
	fromBackendExpense,
	toBackendExpense,
	type ClearableMeasurement,
	type ExpenseInput
} from './api-transformer';
import { apiClient, type ApiOptions } from './api-client';
import { buildQueryString } from './api-utils';
import { entityPhotos } from './photo-api';
import { userTimeZone } from './analytics-api';
import { toDateInputValue } from '#lib/utils/formatters.ts';
import { triggerBlobDownload } from '#lib/utils/download.ts';

type PaginatedExpenseResponse = PaginatedResponse<Expense>;

interface ExpenseImportRow {
	row: number;
	status: 'ready' | 'error';
	message?: string;
	messageCode?: string;
	values?: Record<string, unknown>;
	raw?: { vehicle: string; category: string; amount: string; date: string };
}

export interface ExpenseMonthTotal {
	month: string;
	amount: number;
	count: number;
}

export interface ExpenseImportResult {
	dryRun: boolean;
	imported: number;
	readyCount: number;
	errorCount: number;
	totalRows: number;
	rows: ExpenseImportRow[];
	duplicates?: number;
	unmappedCategories?: string[];
	notices?: string[];
	reimportWarning?: string;
	currencyWarning?: string;
}

export type PhotoSectionEntityType = 'expense' | 'odometer_entry';

export type ExpenseSortBy = 'date' | 'amount' | 'category';
type ExpenseSortDir = 'asc' | 'desc';

interface ExpenseListParams {
	limit?: number;
	offset?: number;
	category?: string;
	startDate?: string;
	endDate?: string;
	tags?: string[];
	period?: string;
	search?: string;
	sortBy?: ExpenseSortBy;
	sortDir?: ExpenseSortDir;
}

interface ExpenseSummaryParams {
	vehicleId?: string;
	period?: string;
}

type ExpenseExportParams = Pick<
	ExpenseListParams,
	'category' | 'startDate' | 'endDate' | 'search' | 'tags'
> & { vehicleId?: string };

// Tags must travel as one comma-joined param: a repeated `tags=` key fails backend validation.
export function buildExpenseQuery(
	params?: ExpenseListParams,
	vehicleId?: string,
	withTimeZone = false
): string {
	return buildQueryString({
		vehicleId: vehicleId || undefined,
		limit: params?.limit || undefined,
		offset: params?.offset || undefined,
		category: params?.category || undefined,
		startDate: params?.startDate || undefined,
		endDate: params?.endDate || undefined,
		timeZone: withTimeZone || params?.startDate || params?.endDate ? userTimeZone() : undefined,
		period: params?.period || undefined,
		search: params?.search?.trim() || undefined,
		sortBy: params?.sortBy,
		sortDir: params?.sortDir,
		tags: params?.tags?.length ? params.tags.join(',') : undefined
	});
}

type BackendSplitGroup = Omit<SplitExpenseGroup, 'siblings'> & {
	siblings: BackendExpenseResponse[];
};

async function splitGroup(request: Promise<BackendSplitGroup>): Promise<SplitExpenseGroup> {
	const group = await request;
	return { ...group, siblings: group.siblings.map(fromBackendExpense) };
}

async function fetchPaginatedExpenses(url: string): Promise<PaginatedExpenseResponse> {
	const result = await apiClient.getPaginated<BackendExpenseResponse>(url);

	return {
		data: result.data.map(fromBackendExpense),
		pagination: result.pagination
	};
}

export const expenseApi = {
	async getExpense(expenseId: string, options?: { signal?: AbortSignal }): Promise<Expense> {
		const data = await apiClient.get<BackendExpenseResponse>(`/expenses/${expenseId}`, options);
		return fromBackendExpense(data);
	},

	async getExpensesByVehicle(
		vehicleId: string,
		params?: ExpenseListParams
	): Promise<PaginatedExpenseResponse> {
		return fetchPaginatedExpenses(`/expenses${buildExpenseQuery(params, vehicleId)}`);
	},

	async getAllExpenses(
		params?: ExpenseListParams & { vehicleId?: string }
	): Promise<PaginatedExpenseResponse> {
		const { vehicleId, ...filters } = params ?? {};
		return fetchPaginatedExpenses(`/expenses${buildExpenseQuery(filters, vehicleId)}`);
	},

	async getMonthlyTotals(
		params?: Omit<ExpenseListParams, 'limit' | 'offset' | 'sortBy' | 'sortDir'> & {
			vehicleId?: string;
		}
	): Promise<ExpenseMonthTotal[]> {
		const { vehicleId, ...filters } = params ?? {};
		return apiClient.get<ExpenseMonthTotal[]>(
			`/expenses/monthly-totals${buildQueryString({
				vehicleId: vehicleId || undefined,
				category: filters.category || undefined,
				startDate: filters.startDate || undefined,
				endDate: filters.endDate || undefined,
				timeZone: userTimeZone(),
				search: filters.search?.trim() || undefined,
				tags: filters.tags?.length ? filters.tags.join(',') : undefined
			})}`
		);
	},

	async downloadExpensesCsv(params?: ExpenseExportParams): Promise<void> {
		const { vehicleId, ...filters } = params ?? {};
		const res = await apiClient.raw(
			`/expenses/export${buildExpenseQuery(filters, vehicleId, true)}`
		);
		const blob = await res.blob();
		triggerBlobDownload(blob, `vroom-expenses-${toDateInputValue(new Date())}.csv`);
	},

	async importExpensesCsv(
		csv: string,
		dryRun = false,
		mapping?: ImportColumnMapping
	): Promise<ExpenseImportResult> {
		return apiClient.post<ExpenseImportResult>('/expenses/import', {
			csv,
			dryRun,
			timeZone: userTimeZone(),
			...(mapping ? { mapping } : {})
		});
	},

	async getImportFormats(): Promise<ImportFormatList> {
		return apiClient.get<ImportFormatList>('/expenses/import/formats');
	},

	async detectImportSource(sample: string): Promise<DetectedImportFormat | null> {
		return apiClient.post<DetectedImportFormat | null>('/expenses/import/detect', {
			sample
		});
	},

	async getExpenseSummary(params?: ExpenseSummaryParams): Promise<ExpenseSummary> {
		const qs = buildQueryString({
			vehicleId: params?.vehicleId || undefined,
			period: params?.period || undefined,
			timeZone: userTimeZone()
		});
		return apiClient.get<ExpenseSummary>(`/expenses/summary${qs}`);
	},

	async getExpenseCount(): Promise<number> {
		return (await apiClient.get<ExpenseCountResponse>('/expenses/count')).expenseCount;
	},

	async createExpense(
		expense: Partial<Expense> & { vehicleId: string; category: ExpenseCategory; amount: number },
		clientId?: string
	): Promise<Expense> {
		const backendExpense = {
			...toBackendExpense(expense),
			...(clientId && { clientId }),
			timeZone: userTimeZone()
		};
		const data = await apiClient.post<BackendExpenseResponse>('/expenses', backendExpense);
		return fromBackendExpense(data);
	},

	async updateExpense(
		expenseId: string,
		expense: ExpenseInput & { vehicleId: string; category: ExpenseCategory; amount: number },
		options: {
			expectedUpdatedAt?: string | undefined;
			signal?: AbortSignal;
			clearedFields?: ReadonlySet<ClearableMeasurement> | undefined;
		} = {}
	): Promise<Expense> {
		const { clearedFields, ...request } = options;
		const backendExpense = {
			...toBackendExpense(expense, { isEdit: true, clearedFields }),
			timeZone: userTimeZone(),
			...(request.expectedUpdatedAt && { expectedUpdatedAt: request.expectedUpdatedAt })
		};
		const data = await apiClient.put<BackendExpenseResponse>(
			`/expenses/${expenseId}`,
			backendExpense,
			request
		);
		return fromBackendExpense(data);
	},

	async deleteExpense(expenseId: string, options?: { keepalive?: boolean }): Promise<void> {
		await apiClient.delete(`/expenses/${expenseId}`, options);
	},

	getPhotos(
		entityType: PhotoSectionEntityType,
		entityId: string,
		params?: { limit?: number; offset?: number }
	): Promise<PaginatedResponse<Photo>> {
		return entityPhotos(entityType, entityId).list(params);
	},

	uploadPhoto(
		entityType: PhotoSectionEntityType,
		entityId: string,
		file: File,
		options?: ApiOptions
	): Promise<Photo> {
		return entityPhotos(entityType, entityId).upload(file, options);
	},

	deletePhoto(
		entityType: PhotoSectionEntityType,
		entityId: string,
		photoId: string
	): Promise<void> {
		return entityPhotos(entityType, entityId).remove(photoId);
	},

	getPhotoThumbnailUrl(
		entityType: PhotoSectionEntityType,
		entityId: string,
		photoId: string
	): string {
		return entityPhotos(entityType, entityId).thumbnailUrl(photoId);
	},

	async createSplitExpense(data: {
		splitConfig: SplitConfig;
		category: ExpenseCategory;
		tags?: string[];
		date: string;
		description?: string;
		totalAmount: number;
		sourceType?: string;
		sourceId?: string;
	}): Promise<SplitExpenseGroup> {
		return splitGroup(apiClient.post<BackendSplitGroup>('/expenses/split', data));
	},

	async updateSplitExpense(
		groupId: string,
		data: { splitConfig: SplitConfig; totalAmount?: number }
	): Promise<SplitExpenseGroup> {
		return splitGroup(apiClient.put<BackendSplitGroup>(`/expenses/split/${groupId}`, data));
	},

	async getSplitExpense(groupId: string): Promise<SplitExpenseGroup> {
		return splitGroup(apiClient.get<BackendSplitGroup>(`/expenses/split/${groupId}`));
	},

	async deleteSplitExpense(groupId: string, options?: { keepalive?: boolean }): Promise<void> {
		await apiClient.delete(`/expenses/split/${groupId}`, options);
	}
};
