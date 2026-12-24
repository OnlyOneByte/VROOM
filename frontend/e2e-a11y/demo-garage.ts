import type { Page } from '@playwright/test';

export const API = process.env['A11Y_API_URL'] ?? 'http://127.0.0.1:3001';

export interface Garage {
	vehicleId: string;
	expenseId: string;
	fillUpId: string;
}

export async function signInToDemoGarage(page: Page): Promise<Garage> {
	await page.goto('/');
	await page.getByRole('button', { name: 'See a demo garage' }).click();
	await page.waitForURL(url => url.pathname === '/dashboard', { timeout: 60_000 });
	const vehicles = (await (await page.request.get(`${API}/api/v1/vehicles`)).json()) as {
		data: { id: string }[];
	};
	const expenses = (await (await page.request.get(`${API}/api/v1/expenses?limit=50`)).json()) as {
		data: { id: string; category: string }[];
	};
	const fillUp = expenses.data.find(e => e.category === 'fuel');
	const other = expenses.data.find(e => e.category !== 'fuel');
	const vehicleId = vehicles.data[0]?.id;
	if (!vehicleId || !fillUp || !other) throw new Error('The demo garage has no car or expenses');
	return { vehicleId, expenseId: other.id, fillUpId: fillUp.id };
}
