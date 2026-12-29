export const routes = {
	home: '/',
	dashboard: '/dashboard',
	auth: '/auth',
	expenses: '/expenses',
	expenseNew: '/expenses/new',
	insurance: '/insurance',
	insuranceNew: '/insurance/new',
	analytics: '/analytics',
	settings: '/settings',
	settingsProviderNew: '/settings/providers/new',
	admin: '/admin',
	adminUsers: '/admin/users',
	adminRoles: '/admin/roles',
	adminSettings: '/admin/settings',
	adminAudit: '/admin/audit',
	adminHealth: '/admin/health',
	setup: '/setup',
	settingsStorage: '/settings/storage',
	settingsAi: '/settings/ai',
	settingsDisplay: '/settings/display',
	settingsData: '/settings/data',
	settingsConnections: '/settings/connections',
	settingsCommunity: '/settings/community',
	settingsLocation: '/settings/location',
	settingsAccount: '/settings/account',
	settingsAccountDelete: '/settings/account/delete',
	trips: '/trips',
	privacyPolicy: '/privacypolicy',
	termsOfService: '/termsofservice',
	vehicles: '/vehicles',
	vehicleNew: '/vehicles/new',
	reminders: '/reminders',
	reminderNew: '/reminders/new',
	assistant: '/assistant'
} as const;

export const paramRoutes = {
	expenseEdit: '/expenses/[id]/edit',
	insurancePolicy: '/insurance/[id]',
	insurancePolicyEdit: '/insurance/[id]/edit',
	insuranceTermEdit: '/insurance/[id]/terms/[termId]/edit',
	insuranceTermNew: '/insurance/[id]/terms/new',
	reminderEdit: '/reminders/[id]/edit',
	vehicle: '/vehicles/[id]',
	vehicleEdit: '/vehicles/[id]/edit',
	vehicleOdometerNew: '/vehicles/[id]/odometer/new',
	vehicleOdometerEntryEdit: '/vehicles/[id]/odometer/[entryId]/edit',
	settingsProviderEdit: '/settings/providers/[id]/edit'
} as const;

export function isFormRoute(pathname: string): boolean {
	return /\/(new|edit)\/?$/.test(pathname);
}
