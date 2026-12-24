import type {
	AuthMeResponse,
	BackendExpenseResponse,
	BackupConfig,
	InsurancePolicy,
	StorageConfig,
	UserSettingsResponse,
	Vehicle
} from '#lib/types/index.ts';
import { contractOf, requiredKeys } from './contracts';

export function contractsListEveryRequiredKey() {
	requiredKeys<AuthMeResponse>()([
		'user',
		'session',
		'demo',
		'pendingApproval',
		'setupPending',
		'language'
	]);
	// @ts-expect-error demo, pendingApproval, setupPending and language are required too
	requiredKeys<AuthMeResponse>()(['user', 'session']);
	// @ts-expect-error nickname is optional, so it is not a required key
	requiredKeys<Vehicle>()(['nickname']);
}
const policyKeys = [
	'id',
	'company',
	'isActive',
	'vehicleIds',
	'terms',
	'termVehicleCoverage',
	'createdAt',
	'updatedAt'
] as const;

export const contractsRegisterEveryRequiredContainer = [
	// @ts-expect-error a contract with required lists must register them
	contractOf<InsurancePolicy>()(policyKeys),
	contractOf<InsurancePolicy>()(policyKeys, {
		vehicleIds: {},
		// @ts-expect-error terms is a list, not an object
		terms: { required: [] },
		termVehicleCoverage: {}
	}),
	contractOf<Pick<UserSettingsResponse, 'userId' | 'backupConfig'>>()(['userId', 'backupConfig'], {
		// @ts-expect-error backupConfig can be null on the wire, so its contract must say so
		backupConfig: { required: [] }
	}),
	contractOf<Pick<UserSettingsResponse, 'userId' | 'checkinSettings'>>()(
		['userId', 'checkinSettings'],
		// @ts-expect-error checkinSettings is never null, so its contract must not allow it
		{ checkinSettings: { required: [], nullable: true } }
	),
	contractOf<Pick<BackendExpenseResponse, 'id' | 'tags'>>()(['id', 'tags'], {
		// @ts-expect-error tags can be null on the wire, so its contract must say so
		tags: {}
	}),
	// @ts-expect-error backupConfig.providers is a required object, so it must be registered
	contractOf<BackupConfig>()(['providers']),
	// @ts-expect-error providerCategories is required in a storage config too
	contractOf<StorageConfig>()(['defaults'], { defaults: { required: [] } })
];
