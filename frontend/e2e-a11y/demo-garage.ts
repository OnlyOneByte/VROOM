import type { Page } from '@playwright/test';

export const API = process.env['A11Y_API_URL'] ?? 'http://127.0.0.1:3001';

export async function apiData<T>(page: Page, path: string): Promise<T> {
	const response = await page.request.get(`${API}/api/v1${path}`);
	if (!response.ok()) throw new Error(`GET ${path} answered ${response.status()}`);
	return ((await response.json()) as { data: T }).data;
}

export async function enterDemoGarage(page: Page) {
	await page.goto('/');
	await page.getByRole('button', { name: 'See a demo garage' }).click();
	await page.waitForURL(url => url.pathname === '/dashboard', { timeout: 60_000 });
}
