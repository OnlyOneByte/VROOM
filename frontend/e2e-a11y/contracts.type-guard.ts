import type { AuthMeResponse, Vehicle } from '#lib/types/index.ts';
import { requiredKeys } from './contracts';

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
