import type { Page } from '@playwright/test';
import { BACKEND_EXPENSES, mockApi, VEHICLE_CAMRY } from './mock-api';

export async function mockApiRejectsDriftedFixtures(page: Page) {
	// @ts-expect-error a vehicle kind is not a vehicleType
	await mockApi(page, { vehicles: [{ ...VEHICLE_CAMRY, vehicleType: 'car' }] });
	await mockApi(page, {
		// @ts-expect-error the frontend's amount is not the backend's expenseAmount
		expenses: [{ ...BACKEND_EXPENSES[0], amount: 45.5 }]
	});
}
