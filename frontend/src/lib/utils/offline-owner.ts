import { browser } from '$app/env';
import type { Expense, Vehicle } from '#lib/types/index.ts';
import { PROVIDER_FORM_STATE_KEY } from '#lib/components/settings/storage-provider/provider-form-state.ts';

const VEHICLE_CACHE_KEY = 'vroom_offline_vehicles';
const VEHICLE_HISTORY_CACHE_KEY = 'vroom_offline_vehicle_history';
export const BACK_DRAFTS_KEY = 'vroom:back-drafts';

let owner: string | null = null;
let follower: ((userId: string | null) => void) | null = null;
let loadFollower: () => Promise<unknown> = () => Promise.resolve();

export function loadOfflineQueueFollowerWith(load: () => Promise<unknown>): void {
	loadFollower = load;
}

export function setOfflineQueueOwner(userId: string | null): void {
	owner = userId;
	if (follower) follower(userId);
	else if (userId && browser) void loadFollower().catch(() => {});
}

export function followOfflineQueueOwner(follow: (userId: string | null) => void): void {
	follower = follow;
	follow(owner);
}

export function currentOfflineQueueOwner(): string | null {
	return owner;
}

function writeOwnerCache(prefix: string, value: unknown, requestedFor: string | null): void {
	if (!browser || !owner || requestedFor !== owner) return;
	try {
		localStorage.setItem(`${prefix}:${owner}`, JSON.stringify(value));
	} catch (error) {
		if (import.meta.env.DEV) console.error(`Failed to write ${prefix}:`, error);
	}
}

function readOwnerCache<T>(prefix: string): T[] | null {
	if (!browser || !owner) return null;
	try {
		const stored = localStorage.getItem(`${prefix}:${owner}`);
		return stored ? (JSON.parse(stored) as T[]) : null;
	} catch (error) {
		if (import.meta.env.DEV) console.error(`Failed to read ${prefix}:`, error);
		return null;
	}
}

export function cacheVehicles(vehicles: Vehicle[], requestedFor: string | null): void {
	writeOwnerCache(VEHICLE_CACHE_KEY, vehicles, requestedFor);
}

export function loadCachedVehicles(): Vehicle[] {
	return readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY) ?? [];
}

export function addCachedVehicle(vehicle: Vehicle, requestedFor: string | null): void {
	const cached = readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY) ?? [];
	if (cached.some(v => v.id === vehicle.id)) return;
	writeOwnerCache(VEHICLE_CACHE_KEY, [...cached, vehicle], requestedFor);
}

export function updateCachedVehicle(vehicle: Vehicle, requestedFor: string | null): void {
	const cached = readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY);
	if (!cached?.some(v => v.id === vehicle.id)) return;
	writeOwnerCache(
		VEHICLE_CACHE_KEY,
		cached.map(v => (v.id === vehicle.id ? { ...v, ...vehicle } : v)),
		requestedFor
	);
}

export function removeCachedVehicle(vehicleId: string, requestedFor: string | null): void {
	if (requestedFor !== owner) return;
	const cached = readOwnerCache<Vehicle>(VEHICLE_CACHE_KEY);
	if (cached)
		writeOwnerCache(
			VEHICLE_CACHE_KEY,
			cached.filter(v => v.id !== vehicleId),
			owner
		);
	if (!browser || !owner) return;
	try {
		localStorage.removeItem(`${VEHICLE_HISTORY_CACHE_KEY}:${vehicleId}:${owner}`);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the vehicle history cache:', error);
	}
}

export function cacheVehicleHistory(
	vehicleId: string,
	expenses: Expense[],
	requestedFor: string | null
): void {
	writeOwnerCache(`${VEHICLE_HISTORY_CACHE_KEY}:${vehicleId}`, expenses, requestedFor);
}

export function loadCachedVehicleHistory(vehicleId: string): Expense[] | null {
	return readOwnerCache<Expense>(`${VEHICLE_HISTORY_CACHE_KEY}:${vehicleId}`);
}

export function forgetTabDrafts(): void {
	if (!browser) return;
	try {
		sessionStorage.removeItem(BACK_DRAFTS_KEY);
		sessionStorage.removeItem(PROVIDER_FORM_STATE_KEY);
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the tab drafts:', error);
	}
}

export function clearOfflineCaches(userId: string | null = owner): void {
	if (!browser || !userId) return;
	forgetTabDrafts();
	try {
		const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
		for (const key of keys) {
			if (!key?.endsWith(`:${userId}`)) continue;
			if (
				key.startsWith(`${VEHICLE_CACHE_KEY}:`) ||
				key.startsWith(`${VEHICLE_HISTORY_CACHE_KEY}:`)
			) {
				localStorage.removeItem(key);
			}
		}
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to clear the offline caches:', error);
	}
}
