import type { Vehicle } from '#lib/types/index.ts';

export function warmVehiclePages(vehicles: Vehicle[]): void {
	const ids = vehicles.filter(v => !v.sharedAccess && !v.archivedAt).map(v => v.id);
	if (ids.length > 0) {
		globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'warm-vehicles', ids });
	}
}
