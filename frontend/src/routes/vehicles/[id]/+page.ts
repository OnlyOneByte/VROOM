import { browser } from '$app/env';
import { analyticsApi } from '#lib/services/analytics-api.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { appMounted } from '#lib/utils/app-mounted.ts';
import type { PageLoad } from './$types';

function quiet<T>(request: Promise<T>): Promise<T> {
	request.catch(() => {});
	return request;
}

function startFirstPaintRequests(vehicleId: string) {
	return {
		vehicleId,
		vehicle: quiet(vehicleApi.getVehicle(vehicleId)),
		summary: quiet(expenseApi.getExpenseSummary({ vehicleId, period: 'all' })),
		stats: quiet(vehicleApi.getVehicleStats(vehicleId, 'all')),
		yearStats: quiet(vehicleApi.getVehicleStats(vehicleId, '1y')),
		fuelEfficiency: quiet(analyticsApi.getFuelEfficiency({ vehicleId }))
	};
}

export type FirstPaintRequests = ReturnType<typeof startFirstPaintRequests>;

export const load: PageLoad = ({ params, url }) => {
	const tab = url.searchParams.get('tab');
	return {
		vehicleId: params.id,
		...(tab ? { tab } : {}),
		...(browser && !appMounted() ? { firstPaint: startFirstPaintRequests(params.id) } : {})
	};
};
