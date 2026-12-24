import type { BrowserContext, Page, Route } from '@playwright/test';
import type {
	AccountSyncStatus,
	AnalyticsSummaryResponse,
	ApiDataEnvelope,
	ApiErrorEnvelope,
	ApiMessageEnvelope,
	ApiPageEnvelope,
	AuthMeResponse,
	BackendExpenseResponse,
	ChargeUnit,
	ChargerType,
	DistanceUnit,
	ExpenseCountResponse,
	ExpenseSummary,
	GrantedShare,
	InsuranceClaim,
	InsurancePolicy,
	LinkedAuthProvider,
	Photo,
	ReceivedShare,
	RecurringCostSummary,
	ReminderNotification,
	ReminderWithVehicles,
	ShareNotification,
	Trip,
	TriggerResult,
	TripSummary,
	UnitPreferences,
	User,
	UserSettingsResponse,
	Vehicle,
	VehicleKind,
	VehicleType,
	VolumeUnit
} from '#lib/types/index.ts';
import type {
	AuditEvent,
	adminApi,
	PrivateNetworkList,
	ServerAccount,
	ServerFeatures,
	ServerHealth,
	ServerSettingsView
} from '#lib/services/admin-api.ts';
import type {
	AccountEvent,
	authApi,
	PublicSignupInfo,
	SignInSession
} from '#lib/services/auth-api.ts';
import type { ExpenseMonthTotal } from '#lib/services/expense-api.ts';
import type { CountedRole, permissionApi } from '#lib/services/permission-api.ts';
import type { PackedRules } from '#lib/utils/permissions.ts';
import type { VehicleRule } from '#lib/utils/vehicle-rules.ts';
import type {
	PendingAccount,
	ServerInvite,
	SignupMode,
	SignupSettings
} from '#lib/services/signup-api.ts';

type Answer<Call extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<Call>>;

type Capabilities = Answer<typeof permissionApi.capabilities> & { rules: PackedRules };

export const E2E_USER = {
	id: 'e2e-user-1',
	email: 'e2e@example.com',
	displayName: 'E2E User',
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
} satisfies User;

export const SESSION_COOKIE = {
	name: 'auth_session',
	value: 'e2e-session-token',
	domain: 'localhost',
	path: '/',
	httpOnly: true,
	secure: false,
	sameSite: 'Lax' as const
};

export async function addSessionCookie(context: BrowserContext) {
	await context.addCookies([SESSION_COOKIE]);
}

const UNITS = {
	distanceUnit: 'miles',
	volumeUnit: 'gallons_us',
	chargeUnit: 'kwh'
} satisfies UnitPreferences;

export const vehicleRules = (...permissions: string[]) =>
	permissions.map((permission): VehicleRule => [permission, 'all']);

export const VEHICLE_CAMRY = {
	id: 'vehicle-camry',
	userId: E2E_USER.id,
	make: 'Toyota',
	model: 'Camry',
	year: 2020,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	licensePlate: 'ABC123',
	nickname: 'Daily Driver',
	initialMileage: 40000,
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
} satisfies Vehicle;

export const VEHICLE_CIVIC = {
	id: 'vehicle-civic',
	userId: E2E_USER.id,
	make: 'Honda',
	model: 'Civic',
	year: 2019,
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	licensePlate: 'XYZ789',
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
} satisfies Vehicle;

export const BACKEND_EXPENSES = [
	{
		id: 'expense-fuel',
		vehicleId: VEHICLE_CAMRY.id,
		userId: E2E_USER.id,
		category: 'fuel',
		expenseAmount: 45.5,
		date: '2024-03-15T12:00:00.000Z',
		volume: 12.5,
		mileage: 45000,
		fuelType: 'regular',
		description: 'Costco fill-up',
		tags: [],
		createdAt: '2024-03-15T12:00:00.000Z',
		updatedAt: '2024-03-15T12:00:00.000Z'
	},
	{
		id: 'expense-maint',
		vehicleId: VEHICLE_CAMRY.id,
		userId: E2E_USER.id,
		category: 'maintenance',
		expenseAmount: 89.99,
		date: '2024-03-10T12:00:00.000Z',
		description: 'Oil change',
		tags: [],
		createdAt: '2024-03-10T12:00:00.000Z',
		updatedAt: '2024-03-10T12:00:00.000Z'
	}
] satisfies [BackendExpenseResponse, BackendExpenseResponse];

export const POLICY_EXPIRED = {
	id: 'policy-expired',
	company: 'State Farm',
	isActive: true,
	notes: 'Switched carriers',
	vehicleIds: [VEHICLE_CAMRY.id],
	terms: [
		{
			id: 'term-expired',
			policyId: 'policy-expired',
			startDate: '2023-07-01',
			endDate: '2024-06-30',
			policyNumber: 'SF-1001',
			coverageDescription: 'Full coverage',
			deductibleAmount: 500,
			totalCost: 1200,
			createdAt: '2023-07-01T12:00:00.000Z',
			updatedAt: '2023-07-01T12:00:00.000Z'
		}
	],
	termVehicleCoverage: [{ termId: 'term-expired', vehicleId: VEHICLE_CAMRY.id }],
	createdAt: '2023-07-01T12:00:00.000Z',
	updatedAt: '2023-07-01T12:00:00.000Z'
} satisfies InsurancePolicy;

const EXPENSE_SUMMARY = {
	totalAmount: 135.49,
	expenseCount: 2,
	monthlyAverage: 135.49,
	recentAmount: 135.49,
	categoryBreakdown: [
		{ category: 'fuel', amount: 45.5, count: 1 },
		{ category: 'maintenance', amount: 89.99, count: 1 }
	],
	monthlyTrend: [{ period: '2024-03', amount: 135.49, count: 2 }],
	costBuckets: {
		ownershipTotal: 0,
		runningTotal: 135.49,
		previous: null,
		byVehicle: [
			{ vehicleId: VEHICLE_CAMRY.id, ownershipTotal: 0, runningTotal: 135.49, previous: null }
		]
	}
} satisfies ExpenseSummary;

const SIGNUP_SETTINGS = {
	mode: 'approval',
	modeLocked: false,
	allowedDomains: ['example.com'],
	domainsLocked: false
} satisfies SignupSettings;

const SERVER_INVITES = [
	{
		id: 'invite-open',
		email: 'sam@example.org',
		status: 'active',
		createdAt: '2024-03-10T12:00:00.000Z',
		expiresAt: '2099-03-17T12:00:00.000Z',
		usedAt: null,
		revokedAt: null
	},
	{
		id: 'invite-used',
		email: 'lee@example.com',
		status: 'used',
		createdAt: '2024-03-01T12:00:00.000Z',
		expiresAt: '2024-03-08T12:00:00.000Z',
		usedAt: '2024-03-02T09:30:00.000Z',
		revokedAt: null
	}
] satisfies ServerInvite[];

const PENDING_ACCOUNTS = [
	{
		id: 'pending-kim',
		email: 'kim@example.com',
		displayName: 'Kim Park',
		pendingSince: '2024-03-14T08:00:00.000Z'
	}
] satisfies PendingAccount[];

const KEEP_BROWSER_THEME = '';

export const SETTINGS = {
	userId: E2E_USER.id,
	unitPreferences: UNITS,
	currencyUnit: 'USD',
	themePreference: KEEP_BROWSER_THEME,
	language: null,
	businessMileageRate: 0,
	autoBackupEnabled: false,
	backupFrequency: 'weekly',
	syncOnInactivity: true,
	syncInactivityMinutes: 5,
	storageConfig: {
		defaults: {
			vehicle_photos: null,
			expense_receipts: null,
			insurance_docs: null,
			odometer_readings: null
		},
		providerCategories: {}
	},
	backupConfig: { providers: {} },
	providerDefaults: {},
	communityStatsOptIn: false,
	communityStatsConsentedAt: null,
	communityRegion: null,
	communityStatsMode: 'local',
	communityStatsMinGroup: 30,
	backupPhotosAvailable: true,
	locationEnabled: false,
	locationConsentedAt: null,
	locationPrecision: 'exact',
	locationAutoTag: false,
	locationRetentionDays: 90,
	checkinSettings: { intervalMin: 5, distanceM: 1000, wakeLock: false },
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
} satisfies UserSettingsResponse;

export const SYNC_STATUS = {
	backupEnabled: false,
	sheetsSyncEnabled: false,
	providerNeedsAttention: false,
	syncOnInactivity: SETTINGS.syncOnInactivity,
	syncInactivityMinutes: SETTINGS.syncInactivityMinutes,
	lastSyncDate: null,
	lastBackupDate: null,
	lastDataChangeDate: null,
	syncInProgress: false
} satisfies AccountSyncStatus;

export const ANALYTICS_SUMMARY = {
	quickStats: {
		vehicleCount: 2,
		ytdSpending: 5000,
		avgEfficiency: 28.5,
		costPerDistance: 0.21,
		fleetHealthScore: 85,
		units: UNITS
	},
	fuelStats: {
		fillups: { currentYear: 10, previousYear: 8, currentMonth: 2, previousMonth: 1 },
		volume: { currentYear: 100, previousYear: 80, currentMonth: 20, previousMonth: 10 },
		fuelConsumption: { avgEfficiency: 30, bestEfficiency: 35, worstEfficiency: 25 },
		fillupDetails: { avgVolume: 10, minVolume: 8, maxVolume: 12 },
		averageCost: {
			perFillup: 50,
			bestCostPerDistance: 0.15,
			worstCostPerDistance: 0.25,
			avgCostPerDay: 5,
			costPerDistance: 0.5
		},
		monthlySpend: { months: 12, fuel: 152.19, charging: null },
		distance: { totalDistance: 3000, avgPerDay: 10, avgPerMonth: 300 },
		monthlyConsumption: [],
		gasPriceHistory: [],
		fillupCostByVehicle: [],
		odometerProgression: [],
		costPerDistance: [],
		units: UNITS
	},
	fuelAdvanced: {
		maintenanceTimeline: [],
		seasonalEfficiency: [],
		vehicleRadar: [],
		dayOfWeekPatterns: [],
		fillupIntervals: []
	}
} satisfies AnalyticsSummaryResponse;

const OWNER_ACTIONS = { canEdit: true, canDelete: true } satisfies Partial<BackendExpenseResponse>;
const withOwnerActions = (expense: BackendExpenseResponse): BackendExpenseResponse => ({
	...OWNER_ACTIONS,
	...expense
});

export const dataEnvelope = <Data>(data: Data) =>
	({ success: true, data }) satisfies ApiDataEnvelope<Data>;

export const pageEnvelope = <Row>(rows: Row[]) =>
	({
		success: true,
		data: rows,
		pagination: { totalCount: rows.length, limit: 50, offset: 0, hasMore: false }
	}) satisfies ApiPageEnvelope<Row>;

export const doneEnvelope = (message: string) =>
	({ success: true, message }) satisfies ApiMessageEnvelope;

export const BACKEND_ERROR_CODES = {
	noSession: 'HTTPException',
	notFound: 'NotFoundError',
	invalid: 'ValidationError',
	demoReadOnly: 'DEMO_READ_ONLY',
	internal: 'InternalServerError'
} as const;

export const errorEnvelope = (code: string, message: string) =>
	({ success: false, error: { code, message } }) satisfies ApiErrorEnvelope;

export async function fulfillData<Data>(route: Route, data: Data, status = 200) {
	await route.fulfill({
		status,
		contentType: 'application/json',
		body: JSON.stringify(dataEnvelope(data))
	});
}

export async function fulfillPage<Row>(route: Route, rows: Row[]) {
	await route.fulfill({
		status: 200,
		contentType: 'application/json',
		body: JSON.stringify(pageEnvelope(rows))
	});
}

async function fulfillDone(route: Route, message: string) {
	await route.fulfill({
		status: 200,
		contentType: 'application/json',
		body: JSON.stringify(doneEnvelope(message))
	});
}

export async function fulfillVehicles(route: Route, vehicles: Vehicle[]) {
	const withArchived = new URL(route.request().url()).searchParams.get('archived') === 'include';
	const listed = vehicles.filter(v => withArchived || !v.archivedAt);
	await fulfillData(route, listed);
}

export async function fulfillError(route: Route, status: number, code: string, message: string) {
	await route.fulfill({
		status,
		contentType: 'application/json',
		body: JSON.stringify(errorEnvelope(code, message))
	});
}

export type RequestJson = Partial<Record<string, unknown>>;

function requestJson(route: Route): RequestJson {
	const body: unknown = route.request().postDataJSON();
	return typeof body === 'object' && body !== null && !Array.isArray(body)
		? (body as RequestJson)
		: {};
}

function text(body: RequestJson, key: string): string | undefined {
	const value = body[key];
	return typeof value === 'string' ? value : undefined;
}

function nullableText(body: RequestJson, key: string): string | null | undefined {
	const value = body[key];
	return value === null || typeof value === 'string' ? value : undefined;
}

function finite(body: RequestJson, key: string): number | undefined {
	const value = body[key];
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function flag(body: RequestJson, key: string): boolean | undefined {
	const value = body[key];
	return typeof value === 'boolean' ? value : undefined;
}

function texts(body: RequestJson, key: string): string[] | undefined {
	const value = body[key];
	return Array.isArray(value) && value.every((item): item is string => typeof item === 'string')
		? value
		: undefined;
}

function oneOf<Choice extends string>(
	body: RequestJson,
	key: string,
	choices: readonly Choice[]
): Choice | undefined {
	const value = body[key];
	return choices.find(choice => choice === value);
}

const VEHICLE_TYPES = ['gas', 'electric', 'hybrid'] as const satisfies readonly VehicleType[];
const VEHICLE_KINDS = [
	'car',
	'motorcycle',
	'van',
	'truck',
	'rv',
	'other'
] as const satisfies readonly VehicleKind[];
const DISTANCE_UNITS = ['miles', 'kilometers'] as const satisfies readonly DistanceUnit[];
const VOLUME_UNITS = [
	'gallons_us',
	'gallons_uk',
	'liters'
] as const satisfies readonly VolumeUnit[];
const CHARGE_UNITS = ['kwh'] as const satisfies readonly ChargeUnit[];
const CHARGER_TYPES = [
	'home',
	'workplace',
	'public_l2',
	'dc_fast'
] as const satisfies readonly ChargerType[];
const SIGNUP_MODES = [
	'open',
	'approval',
	'invite',
	'closed'
] as const satisfies readonly SignupMode[];

const ADMIN_ACCOUNT_DEFAULTS = {
	admin: false,
	createdAt: '2024-01-10T12:00:00.000Z',
	expenseCount: 0,
	sharedVehicleCount: 0,
	sessionCount: 1
} satisfies Partial<ServerAccount>;

export const ADMIN_ACCOUNTS = [
	{
		...ADMIN_ACCOUNT_DEFAULTS,
		id: E2E_USER.id,
		email: E2E_USER.email,
		displayName: E2E_USER.displayName,
		roles: ['Admin', 'Member'],
		admin: true,
		status: 'active',
		lastSeenAt: '2099-01-01T00:00:00.000Z',
		vehicleCount: 3,
		expenseCount: 120,
		signInMethods: ['google']
	},
	{
		...ADMIN_ACCOUNT_DEFAULTS,
		id: 'user-sam',
		email: 'sam@example.com',
		displayName: 'Sam Rivera',
		roles: ['Member'],
		status: 'active',
		lastSeenAt: '2024-03-14T08:00:00.000Z',
		vehicleCount: 1,
		sharedVehicleCount: 1,
		sessionCount: 2,
		signInMethods: ['github']
	},
	{
		...ADMIN_ACCOUNT_DEFAULTS,
		id: 'pending-kim',
		email: 'kim@example.com',
		displayName: 'Kim Park',
		roles: ['Member'],
		status: 'waiting',
		lastSeenAt: null,
		vehicleCount: 0,
		sessionCount: 0,
		signInMethods: ['oidc']
	},
	{
		...ADMIN_ACCOUNT_DEFAULTS,
		id: 'user-morgan',
		email: 'morgan@example.com',
		displayName: 'Morgan Lee',
		roles: ['Member'],
		status: 'disabled',
		lastSeenAt: '2023-09-03T08:00:00.000Z',
		vehicleCount: 2,
		sessionCount: 0,
		signInMethods: ['google']
	}
] satisfies ServerAccount[];

export const SERVER_ROLES = [
	{ id: 'builtin_admin', key: 'admin', name: 'Admin', builtIn: true, permissions: [], holders: 1 },
	{
		id: 'builtin_member',
		key: 'member',
		name: 'Member',
		builtIn: true,
		permissions: [],
		holders: 4
	}
] satisfies CountedRole[];

export async function mockServerAdmin(page: Page) {
	await page.route('**/api/v1/auth/capabilities', route =>
		fulfillData(route, {
			permissions: [],
			roles: [],
			rules: [
				['server.signup.manage', 'all'],
				['server.roles.manage', 'all'],
				['server.users.read', 'all'],
				['server.users.manage', 'all'],
				['server.audit.read', 'all'],
				['server.health.read', 'all'],
				['server.settings.read', 'all'],
				['server.settings.write', 'all'],
				['server.private_network.use', 'all']
			]
		} satisfies Capabilities)
	);
	let features: ServerFeatures = {
		communityStats: { mode: 'local', locked: true },
		communityCollector: { enabled: false, url: null },
		demoGarage: { enabled: false, locked: false }
	};
	let privateNetwork: PrivateNetworkList = {
		locked: false,
		narrowed: false
	};
	const view = (): ServerSettingsView => ({
		environment: [
			{ name: 'PROVIDER_ENCRYPTION_KEY', state: 'set' },
			{ name: 'ADMIN_EMAILS', state: 'not_set' },
			{ name: 'DEMO_MODE', state: 'not_set' },
			{ name: 'COMMUNITY_STATS', state: 'on' },
			{ name: 'PRIVATE_PROVIDER_ENDPOINTS', state: 'not_set' }
		],
		features,
		privateNetwork,
		ai: {
			llmProviderId: null,
			visionProviderId: null,
			monthlyCap: 200,
			defaultMonthlyCap: 200,
			allowed: false
		}
	});
	await page.route('**/api/v1/admin/server-settings', route => {
		if (route.request().method() === 'PUT') {
			const demoGarage = flag(requestJson(route), 'demoGarage');
			if (demoGarage !== undefined) {
				features = { ...features, demoGarage: { enabled: demoGarage, locked: false } };
			}
		}
		return fulfillData(route, view());
	});
	await page.route('**/api/v1/admin/server-settings/private-network', route => {
		const entries = texts(requestJson(route), 'entries');
		privateNetwork = entries
			? { locked: false, narrowed: true, entries }
			: { locked: false, narrowed: false };
		return fulfillData(route, view());
	});
	await page.route('**/api/v1/admin/health', route =>
		fulfillData(route, {
			version: '1.0.0',
			uptimeSeconds: 7_500,
			database: 'sqlite',
			signIn: [{ id: 'google', displayName: 'Google' }],
			providers: [
				{ domain: 'storage', type: 'webdav', label: 'WebDAV', status: 'active', n: 2 },
				{ domain: 'storage', type: 'webdav', label: 'WebDAV', status: 'needs_reauth', n: 1 },
				{ domain: 'llm', type: 'openai', label: 'OpenAI', status: 'disabled', n: 1 }
			],
			jobs: [
				{ name: 'reminders', running: true, lastRunAt: '2024-03-14T08:00:00.000Z', lastOk: true },
				{ name: 'session_cleanup', running: true, lastRunAt: null, lastOk: null },
				{ name: 'photo_sync', running: true, lastRunAt: '2024-03-14T08:00:00.000Z', lastOk: false },
				{ name: 'community_stats', running: false, lastRunAt: null, lastOk: null }
			]
		} satisfies ServerHealth)
	);
	await page.route('**/api/v1/admin/users', route => fulfillData(route, ADMIN_ACCOUNTS));
	await page.route('**/api/v1/roles?scope=server', route => fulfillData(route, SERVER_ROLES));
	await page.route('**/api/v1/admin/audit*', route => {
		const action = new URL(route.request().url()).searchParams.get('action');
		const events = AUDIT_EVENTS.filter(event => !action || event.action === action);
		return fulfillData(route, {
			events,
			next: null
		} satisfies Answer<typeof adminApi.listAudit>);
	});
}

export const AUDIT_EVENTS = [
	{
		id: 'audit-3',
		occurredAt: 1_710_403_200,
		actorUserId: E2E_USER.id,
		actorKind: 'user',
		actorName: E2E_USER.displayName,
		action: 'account.disabled',
		targetType: 'user',
		targetId: 'user-morgan',
		targetName: 'Morgan Lee',
		details: null
	},
	{
		id: 'audit-2',
		occurredAt: 1_710_316_800,
		actorUserId: E2E_USER.id,
		actorKind: 'user',
		actorName: E2E_USER.displayName,
		action: 'signup.settings_changed',
		targetType: 'server',
		targetId: null,
		targetName: null,
		details: { mode: 'approval', allowedDomainCount: 1 }
	},
	{
		id: 'audit-1',
		occurredAt: 1_710_230_400,
		actorUserId: null,
		actorKind: 'system',
		actorName: null,
		action: 'admin.first_assigned',
		targetType: 'user',
		targetId: E2E_USER.id,
		targetName: E2E_USER.displayName,
		details: { via: 'first_account' }
	}
] satisfies AuditEvent[];

export const AUTH_ME = {
	user: E2E_USER,
	session: { expiresAt: '2099-01-01T00:00:00.000Z' },
	demo: false,
	pendingApproval: false,
	setupPending: false,
	language: null
} satisfies AuthMeResponse;

const CREATED_VEHICLE = {
	id: 'vehicle-created',
	userId: E2E_USER.id,
	make: 'Make',
	model: 'Model',
	year: 2024,
	vehicleType: 'gas',
	vehicleKind: 'car',
	catalogModelId: null,
	trackFuel: true,
	trackCharging: false,
	unitPreferences: SETTINGS.unitPreferences,
	ownerCurrency: SETTINGS.currencyUnit,
	carShareEnabled: false,
	archivedAt: null,
	soldAt: null,
	salePrice: null,
	archiveNote: null,
	createdAt: '2024-01-01T12:00:00.000Z',
	updatedAt: '2024-01-01T12:00:00.000Z'
} satisfies Vehicle;

function unitChoices(body: RequestJson): UnitPreferences | undefined {
	const value = body['unitPreferences'];
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
	const units = value as RequestJson;
	const distanceUnit = oneOf(units, 'distanceUnit', DISTANCE_UNITS);
	const volumeUnit = oneOf(units, 'volumeUnit', VOLUME_UNITS);
	const chargeUnit = oneOf(units, 'chargeUnit', CHARGE_UNITS);
	return distanceUnit && volumeUnit && chargeUnit
		? { distanceUnit, volumeUnit, chargeUnit }
		: undefined;
}

const CREATED_EXPENSE = {
	id: 'expense-created',
	vehicleId: VEHICLE_CAMRY.id,
	userId: E2E_USER.id,
	...OWNER_ACTIONS,
	category: 'misc',
	expenseAmount: 1,
	date: '2024-03-20T12:00:00.000Z',
	tags: [],
	createdAt: '2024-03-20T12:00:00.000Z',
	updatedAt: '2024-03-20T12:00:00.000Z'
} satisfies BackendExpenseResponse;

type NullWhenUnset =
	'licensePlate' | 'nickname' | 'vin' | 'initialMileage' | 'purchasePrice' | 'purchaseDate';

export type CreatedVehicleReply = Omit<Vehicle, NullWhenUnset> & {
	[K in NullWhenUnset]-?: Exclude<Vehicle[K], undefined> | null;
};

export function createdVehicleReply(body: RequestJson): CreatedVehicleReply {
	return {
		...CREATED_VEHICLE,
		make: text(body, 'make') ?? CREATED_VEHICLE.make,
		model: text(body, 'model') ?? CREATED_VEHICLE.model,
		year: finite(body, 'year') ?? CREATED_VEHICLE.year,
		vehicleType: oneOf(body, 'vehicleType', VEHICLE_TYPES) ?? CREATED_VEHICLE.vehicleType,
		vehicleKind: oneOf(body, 'vehicleKind', VEHICLE_KINDS) ?? CREATED_VEHICLE.vehicleKind,
		catalogModelId: nullableText(body, 'catalogModelId') ?? CREATED_VEHICLE.catalogModelId,
		trackFuel: flag(body, 'trackFuel') ?? CREATED_VEHICLE.trackFuel,
		trackCharging: flag(body, 'trackCharging') ?? CREATED_VEHICLE.trackCharging,
		licensePlate: text(body, 'licensePlate') ?? null,
		nickname: text(body, 'nickname') ?? null,
		vin: text(body, 'vin') ?? null,
		initialMileage: finite(body, 'initialMileage') ?? null,
		purchasePrice: finite(body, 'purchasePrice') ?? null,
		purchaseDate: text(body, 'purchaseDate') ?? null,
		unitPreferences: unitChoices(body) ?? CREATED_VEHICLE.unitPreferences
	};
}

export function createdExpenseReply(body: RequestJson): BackendExpenseResponse {
	return {
		...CREATED_EXPENSE,
		vehicleId: text(body, 'vehicleId') ?? CREATED_EXPENSE.vehicleId,
		category: text(body, 'category') ?? CREATED_EXPENSE.category,
		expenseAmount: finite(body, 'expenseAmount') ?? CREATED_EXPENSE.expenseAmount,
		date: text(body, 'date') ?? CREATED_EXPENSE.date,
		tags: texts(body, 'tags') ?? CREATED_EXPENSE.tags,
		mileage: finite(body, 'mileage'),
		volume: finite(body, 'volume'),
		fuelType: nullableText(body, 'fuelType'),
		chargerType: oneOf(body, 'chargerType', CHARGER_TYPES),
		description: nullableText(body, 'description'),
		location: nullableText(body, 'location'),
		missedFillup: flag(body, 'missedFillup'),
		paidByDriverId: nullableText(body, 'paidByDriverId'),
		sourceType: nullableText(body, 'sourceType'),
		sourceId: nullableText(body, 'sourceId'),
		clientId: nullableText(body, 'clientId')
	} satisfies BackendExpenseResponse;
}

export function signupSettingsReply(body: RequestJson): SignupSettings {
	return {
		...SIGNUP_SETTINGS,
		mode: oneOf(body, 'mode', SIGNUP_MODES) ?? SIGNUP_SETTINGS.mode,
		allowedDomains: texts(body, 'allowedDomains') ?? SIGNUP_SETTINGS.allowedDomains
	} satisfies SignupSettings;
}

export interface MockApiOptions {
	authenticated?: boolean;
	vehicles?: Vehicle[];
	expenses?: BackendExpenseResponse[];
}

export async function mockApi(page: Page, options: MockApiOptions = {}) {
	const {
		authenticated = true,
		vehicles = [VEHICLE_CAMRY, VEHICLE_CIVIC],
		expenses = BACKEND_EXPENSES
	} = options;

	// Playwright runs route handlers in reverse registration order, so specs override these defaults by calling page.route() after mockApi().
	await page.route('**/api/v1/**', async route => {
		const request = route.request();
		const method = request.method();
		const path = new URL(request.url()).pathname.replace(/^\/api\/v1/, '');

		if (path === '/auth/me') {
			if (!authenticated) {
				return fulfillError(route, 401, BACKEND_ERROR_CODES.noSession, 'No session found');
			}
			if (method === 'PATCH') {
				return fulfillData(route, {
					user: E2E_USER
				} satisfies Answer<typeof authApi.updateProfile>);
			}
			return fulfillData(route, AUTH_ME);
		}
		if (path === '/auth/providers') {
			return fulfillData(route, [
				{ id: 'google', displayName: 'Google' },
				{ id: 'github', displayName: 'GitHub' }
			] satisfies Answer<typeof authApi.getProviders>);
		}
		if (path === '/auth/signup') {
			return fulfillData(route, {
				mode: 'invite',
				domainRestricted: false
			} satisfies PublicSignupInfo);
		}
		if (path === '/auth/accounts') return fulfillData(route, [] satisfies LinkedAuthProvider[]);
		if (path === '/auth/sessions') {
			const now = Math.floor(Date.now() / 1000);
			return fulfillData(route, [
				{
					id: 'this-browser-handle-0000',
					current: true,
					createdAt: now,
					lastSeenAt: now,
					device: 'Chrome on Linux',
					network: '198.51.100.0/24',
					signInMethod: 'google',
					installedApp: false
				}
			] satisfies SignInSession[]);
		}
		if (path === '/auth/events') {
			const now = Math.floor(Date.now() / 1000);
			return fulfillData(route, [
				{
					id: 'event-sign-in',
					kind: 'signed_in_new_browser',
					occurredAt: now - 3600,
					device: 'Safari on iOS',
					network: '203.0.113.0/24',
					signInMethod: 'google',
					count: null,
					session: { id: 'phone-handle-00000000000', current: false }
				},
				{
					id: 'event-linked',
					kind: 'method_linked',
					occurredAt: now - 86400,
					device: null,
					network: null,
					signInMethod: 'github',
					count: null,
					session: { id: 'this-browser-handle-0000', current: true }
				}
			] satisfies AccountEvent[]);
		}
		if (path === '/auth/capabilities') {
			return fulfillData(route, {
				permissions: [],
				roles: [],
				rules: [['server.signup.manage', 'all']]
			} satisfies Capabilities);
		}
		if (path === '/admin/signup') {
			return fulfillData(
				route,
				method === 'PUT' ? signupSettingsReply(requestJson(route)) : SIGNUP_SETTINGS
			);
		}
		if (path === '/admin/invites') return fulfillData(route, SERVER_INVITES);
		if (path === '/admin/pending-accounts') return fulfillData(route, PENDING_ACCOUNTS);
		if (path === '/auth/logout') return fulfillDone(route, 'Logged out successfully');

		if (path === '/settings') return fulfillData(route, SETTINGS);

		if (path === '/vehicles') {
			if (method === 'POST') {
				return fulfillData(route, createdVehicleReply(requestJson(route)), 201);
			}
			return fulfillVehicles(route, vehicles);
		}
		const vehicleId = /^\/vehicles\/([^/]+)$/.exec(path)?.[1];
		if (vehicleId) {
			const match = vehicles.find(v => v.id === vehicleId);
			return match
				? fulfillData(route, match)
				: fulfillError(
						route,
						404,
						BACKEND_ERROR_CODES.notFound,
						`No vehicle fixture for ${vehicleId}`
					);
		}

		if (path === '/expenses/summary') return fulfillData(route, EXPENSE_SUMMARY);
		if (path === '/expenses/count') {
			return fulfillData(route, {
				expenseCount: EXPENSE_SUMMARY.expenseCount
			} satisfies ExpenseCountResponse);
		}
		if (path === '/expenses/monthly-totals') {
			const months = new Map<string, { amount: number; count: number }>();
			for (const e of expenses) {
				const month = e.date.slice(0, 7);
				const bucket = months.get(month) ?? { amount: 0, count: 0 };
				months.set(month, { amount: bucket.amount + e.expenseAmount, count: bucket.count + 1 });
			}
			return fulfillData(
				route,
				[...months].map(([month, bucket]) => ({ month, ...bucket })) satisfies ExpenseMonthTotal[]
			);
		}
		if (path === '/expenses') {
			if (method === 'POST') {
				return fulfillData(route, createdExpenseReply(requestJson(route)), 201);
			}
			return fulfillPage(route, expenses.map(withOwnerActions));
		}
		const expenseId = /^\/expenses\/([^/]+)$/.exec(path)?.[1];
		if (expenseId) {
			if (method === 'DELETE') return fulfillDone(route, 'Expense deleted successfully');
			const match = expenses.find(e => e.id === expenseId);
			return match
				? fulfillData(route, withOwnerActions(match) satisfies BackendExpenseResponse)
				: fulfillError(
						route,
						404,
						BACKEND_ERROR_CODES.notFound,
						`No expense fixture for ${expenseId}`
					);
		}

		if (/^\/photos\/[^/]+\/[^/]+$/.test(path)) return fulfillPage(route, [] satisfies Photo[]);

		if (path === '/insurance') {
			return fulfillData(route, [POLICY_EXPIRED] satisfies InsurancePolicy[]);
		}
		const insuredVehicleId = /^\/insurance\/vehicles\/([^/]+)\/policies$/.exec(path)?.[1];
		if (insuredVehicleId) {
			return fulfillData(
				route,
				(POLICY_EXPIRED.vehicleIds.includes(insuredVehicleId)
					? [POLICY_EXPIRED]
					: []) satisfies InsurancePolicy[]
			);
		}
		if (/^\/insurance\/[^/]+\/claims$/.test(path)) {
			return fulfillData(route, [] satisfies InsuranceClaim[]);
		}

		if (path === '/trips/summary') {
			return fulfillData(route, {
				tripCount: 0,
				totalDistance: 0,
				distanceByPurpose: { business: 0, personal: 0, commute: 0, other: 0 },
				averageTripDistance: 0,
				businessDistance: 0,
				businessMileageValue: 0,
				rate: 0.67
			} satisfies TripSummary);
		}
		if (path === '/trips') return fulfillPage(route, [] satisfies Trip[]);

		if (path === '/reminders/recurring-cost') {
			return fulfillData(route, { count: 0, monthlyTotal: 0 } satisfies RecurringCostSummary);
		}
		if (path === '/reminders/notifications') {
			return fulfillData(route, [] satisfies ReminderNotification[]);
		}
		if (path === '/reminders/trigger') {
			return fulfillData(route, {
				createdExpenses: [],
				notifications: [],
				skipped: []
			} satisfies TriggerResult);
		}
		if (path === '/reminders') return fulfillData(route, [] satisfies ReminderWithVehicles[]);

		if (path === '/shares/received') return fulfillData(route, [] satisfies ReceivedShare[]);
		if (path === '/shares/notifications') {
			return fulfillData(route, [] satisfies ShareNotification[]);
		}
		if (path.startsWith('/shares/vehicle/')) {
			return fulfillData(route, [] satisfies GrantedShare[]);
		}

		if (path === '/sync/status') return fulfillData(route, SYNC_STATUS);

		if (path === '/analytics/summary') return fulfillData(route, ANALYTICS_SUMMARY);
		if (path === '/analytics/fuel-stats') {
			return fulfillData(
				route,
				ANALYTICS_SUMMARY.fuelStats satisfies AnalyticsSummaryResponse['fuelStats']
			);
		}
		if (path === '/analytics/fuel-advanced') {
			return fulfillData(
				route,
				ANALYTICS_SUMMARY.fuelAdvanced satisfies AnalyticsSummaryResponse['fuelAdvanced']
			);
		}

		return fulfillError(
			route,
			404,
			BACKEND_ERROR_CODES.notFound,
			`No E2E mock for ${method} /api/v1${path}`
		);
	});
}
