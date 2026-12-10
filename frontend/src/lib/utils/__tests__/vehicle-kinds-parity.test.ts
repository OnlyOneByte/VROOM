import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VEHICLE_KINDS } from '#lib/types/vehicle.ts';

const BACKEND_TYPES_PATH = resolve(
	dirname(fileURLToPath(import.meta.url)),
	'../../../../../backend/src/db/types.ts'
);

function backendVehicleKinds(): string[] {
	const src = readFileSync(BACKEND_TYPES_PATH, 'utf8');
	const match = src.match(/export\s+const\s+VEHICLE_KINDS\s*=\s*\[([\s\S]*?)\]/);
	if (!match?.[1]) throw new Error(`VEHICLE_KINDS not found in ${BACKEND_TYPES_PATH}`);
	return [...match[1].matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)].map(m => m[2] as string);
}

describe('VEHICLE_KINDS parity with the backend', () => {
	it('offers exactly the kinds the vehicles API accepts, in the same order', () => {
		const backend = backendVehicleKinds();
		expect(backend.length).toBeGreaterThan(0);
		expect([...VEHICLE_KINDS]).toEqual(backend);
	});
});
