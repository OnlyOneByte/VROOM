import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import { warmVehiclePages } from '../warm-vehicle-pages';

const vehicle = (id: string, extra: Partial<Vehicle> = {}) => ({ id, ...extra }) as Vehicle;

function stubController(controller: { postMessage: ReturnType<typeof vi.fn> } | null) {
	vi.stubGlobal('navigator', { serviceWorker: { controller } });
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('warmVehiclePages', () => {
	test('asks the service worker to warm the owned, active vehicles only', () => {
		const postMessage = vi.fn();
		stubController({ postMessage });

		warmVehiclePages([
			vehicle('v1'),
			vehicle('v2', { sharedAccess: { role: 'viewer' } as Vehicle['sharedAccess'] }),
			vehicle('v3', { archivedAt: '2026-01-01T00:00:00.000Z' }),
			vehicle('v4')
		]);

		expect(postMessage).toHaveBeenCalledWith({ type: 'warm-vehicles', ids: ['v1', 'v4'] });
	});

	test('sends nothing when there is no owned vehicle', () => {
		const postMessage = vi.fn();
		stubController({ postMessage });

		warmVehiclePages([
			vehicle('v2', { sharedAccess: { role: 'viewer' } as Vehicle['sharedAccess'] })
		]);

		expect(postMessage).not.toHaveBeenCalled();
	});

	test('does nothing when no service worker controls the page', () => {
		stubController(null);

		expect(() => warmVehiclePages([vehicle('v1')])).not.toThrow();
	});
});
