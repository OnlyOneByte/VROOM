import type {
	AccountSyncStatus,
	ApiDataEnvelope,
	ApiErrorEnvelope,
	ApiPageEnvelope,
	AuthMeResponse,
	BackendExpenseResponse,
	InsurancePolicy,
	UnitPreferences,
	User,
	UserSettingsResponse,
	Vehicle
} from '#lib/types/index.ts';

type RequiredKey<T> = {
	[K in keyof T]-?: Partial<Pick<T, K>> extends Pick<T, K> ? never : K;
}[keyof T] &
	string;

type EveryRequiredKey<T, Keys extends readonly string[]> = [
	Exclude<RequiredKey<T>, Keys[number]>
] extends [never]
	? Keys
	: { missing: Exclude<RequiredKey<T>, Keys[number]> };

export interface Contract {
	required: readonly string[];
	fields?: Readonly<Record<string, Contract>>;
	items?: Contract;
}

export const requiredKeys =
	<T>() =>
	<const Keys extends readonly RequiredKey<T>[]>(keys: Keys & EveryRequiredKey<T, Keys>) =>
		keys;

const USER = {
	required: requiredKeys<User>()(['id', 'email', 'displayName', 'createdAt', 'updatedAt'])
};

const VEHICLE = {
	required: requiredKeys<Vehicle>()([
		'id',
		'make',
		'model',
		'year',
		'vehicleType',
		'trackFuel',
		'trackCharging',
		'createdAt',
		'updatedAt'
	])
};

const EXPENSE = {
	required: requiredKeys<BackendExpenseResponse>()([
		'id',
		'vehicleId',
		'userId',
		'tags',
		'category',
		'expenseAmount',
		'date',
		'createdAt',
		'updatedAt'
	])
};

const POLICY = {
	required: requiredKeys<InsurancePolicy>()([
		'id',
		'company',
		'isActive',
		'vehicleIds',
		'terms',
		'termVehicleCoverage',
		'createdAt',
		'updatedAt'
	])
};

const SETTINGS = {
	required: requiredKeys<UserSettingsResponse>()([
		'userId',
		'unitPreferences',
		'currencyUnit',
		'themePreference',
		'language',
		'businessMileageRate',
		'autoBackupEnabled',
		'backupFrequency',
		'syncOnInactivity',
		'syncInactivityMinutes',
		'storageConfig',
		'backupConfig',
		'providerDefaults',
		'communityStatsOptIn',
		'communityStatsConsentedAt',
		'communityRegion',
		'communityStatsMode',
		'communityStatsMinGroup',
		'backupPhotosAvailable',
		'locationEnabled',
		'locationConsentedAt',
		'locationPrecision',
		'locationAutoTag',
		'locationRetentionDays',
		'checkinSettings',
		'createdAt',
		'updatedAt'
	]),
	fields: {
		unitPreferences: {
			required: requiredKeys<UnitPreferences>()(['distanceUnit', 'volumeUnit', 'chargeUnit'])
		}
	}
};

const AUTH_ME = {
	required: requiredKeys<AuthMeResponse>()([
		'user',
		'session',
		'demo',
		'pendingApproval',
		'setupPending',
		'language'
	]),
	fields: {
		user: USER,
		session: { required: requiredKeys<AuthMeResponse['session']>()(['expiresAt']) }
	}
};

const SYNC_STATUS = {
	required: requiredKeys<AccountSyncStatus>()([
		'backupEnabled',
		'sheetsSyncEnabled',
		'providerNeedsAttention',
		'syncOnInactivity',
		'syncInactivityMinutes',
		'lastSyncDate',
		'lastBackupDate',
		'lastDataChangeDate',
		'syncInProgress'
	])
};

const dataOf = (data: Contract): Contract => ({
	required: requiredKeys<ApiDataEnvelope<unknown>>()(['success', 'data']),
	fields: { data }
});

const pageOf = (items: Contract): Contract => ({
	required: requiredKeys<ApiPageEnvelope<unknown>>()(['success', 'data', 'pagination']),
	fields: {
		data: { required: [], items },
		pagination: {
			required: requiredKeys<ApiPageEnvelope<unknown>['pagination']>()([
				'totalCount',
				'limit',
				'offset',
				'hasMore'
			])
		}
	}
});

export const CONTRACTS = {
	authMe: dataOf(AUTH_ME),
	vehicles: dataOf({ required: [], items: VEHICLE }),
	expenses: pageOf(EXPENSE),
	settings: dataOf(SETTINGS),
	syncStatus: dataOf(SYNC_STATUS),
	policies: dataOf({ required: [], items: POLICY }),
	error: {
		required: requiredKeys<ApiErrorEnvelope>()(['success', 'error']),
		fields: {
			error: { required: requiredKeys<ApiErrorEnvelope['error']>()(['code', 'message']) }
		}
	}
} satisfies Record<string, Contract>;

export function missingKeys(path: string, contract: Contract, value: unknown): string[] {
	if (contract.items) {
		if (!Array.isArray(value)) return [`${path}: expected a list`];
		const [first] = value as unknown[];
		return first === undefined ? [] : missingKeys(`${path}[0]`, contract.items, first);
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return contract.required.length > 0 ? [`${path}: expected an object`] : [];
	}
	const record = value as Record<string, unknown>;
	return [
		...contract.required.filter(key => !(key in record)).map(key => `${path}.${key}: missing`),
		...Object.entries(contract.fields ?? {}).flatMap(([key, field]) => {
			const nested = record[key];
			if (nested === undefined) return [];
			if (nested !== null) return missingKeys(`${path}.${key}`, field, nested);
			return contract.required.includes(key)
				? [`${path}.${key}: null where ${field.items ? 'a list' : 'an object'} belongs`]
				: [];
		})
	];
}

const kindOf = (value: unknown) =>
	value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;

export function shapeMismatches(path: string, mocked: unknown, real: unknown): string[] {
	if (mocked === null || mocked === undefined || real === null) return [];
	if (kindOf(mocked) !== kindOf(real)) {
		return [`${path}: the mock sends ${kindOf(mocked)}, the backend ${kindOf(real)}`];
	}
	if (Array.isArray(mocked) && Array.isArray(real)) {
		if (mocked.length === 0) return [];
		if (real.length === 0) return [`${path}: the backend sent an empty list to compare with`];
		return shapeMismatches(`${path}[0]`, mocked[0], real[0]);
	}
	if (kindOf(mocked) !== 'object') return [];
	const sent = real as Record<string, unknown>;
	return Object.entries(mocked as Record<string, unknown>).flatMap(([key, value]) =>
		key in sent
			? shapeMismatches(`${path}.${key}`, value, sent[key])
			: [`${path}.${key}: the backend never sends it`]
	);
}
