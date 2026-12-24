import type {
	AccountSyncStatus,
	CheckinSettings,
	ApiDataEnvelope,
	ApiErrorEnvelope,
	ApiPageEnvelope,
	AuthMeResponse,
	BackendExpenseResponse,
	BackupConfig,
	InsurancePolicy,
	StorageConfig,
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

export interface ObjectContract {
	required: readonly string[];
	fields?: Readonly<Record<string, Contract>>;
	nullable?: boolean;
}

export interface ListContract {
	required?: never;
	items?: Contract;
	nullable?: boolean;
}

export type Contract = ObjectContract | ListContract;

type ContainerKey<T> = {
	[K in RequiredKey<T>]: NonNullable<T[K]> extends object ? K : never;
}[RequiredKey<T>];

type ContainerFor<V> = NonNullable<V> extends readonly unknown[] ? ListContract : ObjectContract;

type FieldFor<V> = ContainerFor<V> & (null extends V ? { nullable: true } : { nullable?: false });

type FieldsFor<T> = { [K in ContainerKey<T>]: FieldFor<T[K]> } & {
	[K in Exclude<keyof T & string, ContainerKey<T>>]?: FieldFor<T[K]>;
};

type FieldsArg<T> = [ContainerKey<T>] extends [never]
	? [fields?: FieldsFor<T>]
	: [fields: FieldsFor<T>];

export const requiredKeys =
	<T>() =>
	<const Keys extends readonly RequiredKey<T>[]>(keys: Keys & EveryRequiredKey<T, Keys>) =>
		keys;

export const contractOf =
	<T>() =>
	<const Keys extends readonly RequiredKey<T>[]>(
		keys: Keys & EveryRequiredKey<T, Keys>,
		...[fields]: FieldsArg<T>
	): Omit<ObjectContract, 'nullable'> =>
		fields ? { required: keys, fields } : { required: keys };

const LIST = {} as const satisfies ListContract;
const NULLABLE_LIST = { nullable: true } as const satisfies ListContract;
const ANY_OBJECT = { required: [] } as const satisfies ObjectContract;
const NULLABLE_OBJECT = { required: [], nullable: true } as const satisfies ObjectContract;

const orNull = <C extends Omit<ObjectContract, 'nullable'>>(contract: C) => ({
	...contract,
	nullable: true as const
});

const STORAGE_CONFIG = contractOf<StorageConfig>()(['defaults', 'providerCategories'], {
	defaults: ANY_OBJECT,
	providerCategories: ANY_OBJECT
});

const BACKUP_CONFIG = contractOf<BackupConfig>()(['providers'], { providers: ANY_OBJECT });

const USER = contractOf<User>()(['id', 'email', 'displayName', 'createdAt', 'updatedAt']);

const VEHICLE = contractOf<Vehicle>()([
	'id',
	'make',
	'model',
	'year',
	'vehicleType',
	'trackFuel',
	'trackCharging',
	'createdAt',
	'updatedAt'
]);

const EXPENSE = contractOf<BackendExpenseResponse>()(
	[
		'id',
		'vehicleId',
		'userId',
		'tags',
		'category',
		'expenseAmount',
		'date',
		'createdAt',
		'updatedAt'
	],
	{ tags: NULLABLE_LIST }
);

const POLICY = contractOf<InsurancePolicy>()(
	[
		'id',
		'company',
		'isActive',
		'vehicleIds',
		'terms',
		'termVehicleCoverage',
		'createdAt',
		'updatedAt'
	],
	{ vehicleIds: LIST, terms: LIST, termVehicleCoverage: LIST }
);

const SETTINGS = contractOf<UserSettingsResponse>()(
	[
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
	],
	{
		unitPreferences: contractOf<UnitPreferences>()(['distanceUnit', 'volumeUnit', 'chargeUnit']),
		storageConfig: orNull(STORAGE_CONFIG),
		backupConfig: orNull(BACKUP_CONFIG),
		providerDefaults: NULLABLE_OBJECT,
		checkinSettings: contractOf<CheckinSettings>()(['intervalMin', 'distanceM', 'wakeLock'])
	}
);

const AUTH_ME = contractOf<AuthMeResponse>()(
	['user', 'session', 'demo', 'pendingApproval', 'setupPending', 'language'],
	{ user: USER, session: contractOf<AuthMeResponse['session']>()(['expiresAt']) }
);

const SYNC_STATUS = contractOf<AccountSyncStatus>()([
	'backupEnabled',
	'sheetsSyncEnabled',
	'providerNeedsAttention',
	'syncOnInactivity',
	'syncInactivityMinutes',
	'lastSyncDate',
	'lastBackupDate',
	'lastDataChangeDate',
	'syncInProgress'
]);

const dataOf = (data: Contract): ObjectContract => ({
	required: requiredKeys<ApiDataEnvelope<unknown>>()(['success', 'data']),
	fields: { data }
});

const pageOf = (items: Contract): ObjectContract => ({
	required: requiredKeys<ApiPageEnvelope<unknown>>()(['success', 'data', 'pagination']),
	fields: {
		data: { items },
		pagination: contractOf<ApiPageEnvelope<unknown>['pagination']>()([
			'totalCount',
			'limit',
			'offset',
			'hasMore'
		])
	}
});

export const CONTRACTS = {
	authMe: dataOf(AUTH_ME),
	vehicles: dataOf({ items: VEHICLE }),
	expenses: pageOf(EXPENSE),
	settings: dataOf(SETTINGS),
	syncStatus: dataOf(SYNC_STATUS),
	policies: dataOf({ items: POLICY }),
	error: contractOf<ApiErrorEnvelope>()(['success', 'error'], {
		error: contractOf<ApiErrorEnvelope['error']>()(['code', 'message'])
	})
} satisfies Record<string, Contract>;

const isList = (contract: Contract): contract is ListContract => contract.required === undefined;

const nullProblem = (path: string, field: Contract) =>
	`${path}: null where ${isList(field) ? 'a list' : 'an object'} belongs`;

const sentOnTheWire = (record: Record<string, unknown>, key: string) => record[key] !== undefined;

export function missingKeys(path: string, contract: Contract, value: unknown): string[] {
	if (isList(contract)) {
		if (!Array.isArray(value)) return [`${path}: expected a list`];
		const { items } = contract;
		return items
			? (value as unknown[]).flatMap((row, index) => missingKeys(`${path}[${index}]`, items, row))
			: [];
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return [`${path}: expected an object`];
	}
	const record = value as Record<string, unknown>;
	return [
		...contract.required
			.filter(key => !sentOnTheWire(record, key))
			.map(key => `${path}.${key}: missing`),
		...Object.entries(contract.fields ?? {}).flatMap(([key, field]) => {
			const nested = record[key];
			if (nested === undefined) return [];
			if (nested !== null) return missingKeys(`${path}.${key}`, field, nested);
			return contract.required.includes(key) && !field.nullable
				? [nullProblem(`${path}.${key}`, field)]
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
