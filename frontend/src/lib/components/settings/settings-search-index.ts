import { routes } from '#lib/routes.ts';

export type SettingsPath =
	| typeof routes.settingsDisplay
	| typeof routes.settingsData
	| typeof routes.settingsConnections
	| typeof routes.settingsCommunity
	| typeof routes.settingsLocation
	| typeof routes.settingsAccount
	| typeof routes.settingsStorage
	| typeof routes.settingsAi
	| typeof routes.admin;

export interface SettingsEntry {
	id: string;
	label: string;
	section: string;
	path: SettingsPath;
	hash?: string;
	keywords: string;
	needs?: 'admin' | 'community';
}

const LOOK = 'Look and units';
const DATA = 'Your data';
const CONNECTIONS = 'Connections';
const ACCOUNT = 'Account';

export const SETTINGS_INDEX: readonly SettingsEntry[] = [
	{
		id: 'theme',
		label: 'Light or dark',
		section: LOOK,
		path: routes.settingsDisplay,
		hash: 'appearance',
		keywords: 'appearance theme mode dark light auto night'
	},
	{
		id: 'accent',
		label: 'Accent colour',
		section: LOOK,
		path: routes.settingsDisplay,
		hash: 'accent',
		keywords: 'accent color colour theme amber vermilion electric racing green'
	},
	{
		id: 'language',
		label: 'Language',
		section: LOOK,
		path: routes.settingsDisplay,
		hash: 'language',
		keywords: 'language translation english spanish español idioma'
	},
	{
		id: 'units',
		label: 'Distance and fuel units',
		section: LOOK,
		path: routes.settingsDisplay,
		hash: 'units',
		keywords: 'units distance miles kilometers km fuel volume gallons liters litres charging kwh'
	},
	{
		id: 'currency',
		label: 'Currency',
		section: LOOK,
		path: routes.settingsDisplay,
		hash: 'currency',
		keywords: 'currency money dollar euro pound symbol'
	},
	{
		id: 'mileage-rate',
		label: 'Business mileage rate',
		section: LOOK,
		path: routes.settingsDisplay,
		hash: 'business-mileage-rate',
		keywords: 'business mileage rate trips work tax deduction'
	},
	{
		id: 'export',
		label: 'Export everything',
		section: DATA,
		path: routes.settingsData,
		hash: 'export',
		keywords: 'export download zip csv copy backup photos'
	},
	{
		id: 'storage',
		label: 'Backups and storage',
		section: DATA,
		path: routes.settingsStorage,
		keywords: 'backup back up storage google drive s3 webdav cloud photos automatic sync sheets'
	},
	{
		id: 'restore',
		label: 'Restore from a backup',
		section: DATA,
		path: routes.settingsStorage,
		hash: 'storage-restore',
		keywords: 'restore import zip bring back recover merge replace'
	},
	{
		id: 'calendar',
		label: 'Calendar link',
		section: CONNECTIONS,
		path: routes.settingsConnections,
		hash: 'calendar-feed',
		keywords: 'calendar ical ics google apple outlook feed subscribe reminders insurance loan'
	},
	{
		id: 'notifications',
		label: 'Reminder notifications',
		section: CONNECTIONS,
		path: routes.settingsConnections,
		hash: 'notifications',
		keywords: 'notifications push alerts reminders phone'
	},
	{
		id: 'install',
		label: 'Install the app',
		section: CONNECTIONS,
		path: routes.settingsConnections,
		hash: 'install',
		keywords: 'install app home screen pwa offline'
	},
	{
		id: 'ai',
		label: 'AI helpers',
		section: CONNECTIONS,
		path: routes.settingsAi,
		keywords: 'ai receipt scanning scan ocr assistant chat provider key model openai anthropic'
	},
	{
		id: 'community',
		label: 'Community comparisons',
		section: 'Community comparisons',
		path: routes.settingsCommunity,
		hash: 'community-comparisons',
		keywords: 'community compare comparisons stats anonymous share region privacy',
		needs: 'community'
	},
	{
		id: 'location',
		label: 'Location tags',
		section: 'Location',
		path: routes.settingsLocation,
		hash: 'location-tags',
		keywords: 'location gps place where map coordinates privacy precision tag delete'
	},
	{
		id: 'display-name',
		label: 'Display name',
		section: ACCOUNT,
		path: routes.settingsAccount,
		keywords: 'account profile name display email'
	},
	{
		id: 'sign-in',
		label: 'Sign-in methods',
		section: ACCOUNT,
		path: routes.settingsAccount,
		keywords: 'sign in login link google github account oauth'
	},
	{
		id: 'sessions',
		label: 'Sessions and sign out',
		section: ACCOUNT,
		path: routes.settingsAccount,
		keywords: 'sessions devices browsers sign out logout security activity'
	},
	{
		id: 'admin',
		label: 'Admin',
		section: 'Admin',
		path: routes.admin,
		keywords: 'admin users roles server invite join people',
		needs: 'admin'
	}
];

export function searchSettings(
	query: string,
	can: { admin: boolean; community: boolean }
): SettingsEntry[] {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (terms.length === 0) return [];
	return SETTINGS_INDEX.filter(entry => {
		if (entry.needs && !can[entry.needs]) return false;
		const text = `${entry.label} ${entry.section} ${entry.keywords}`.toLowerCase();
		return terms.every(term => text.includes(term));
	});
}
