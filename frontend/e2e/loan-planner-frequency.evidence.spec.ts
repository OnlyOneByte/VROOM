import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { VEHICLE_CAMRY, VEHICLE_CIVIC, addSessionCookie, mockApi } from './support/mock-api';
import { FINANCED_CAMRY, mockChartData } from './support/chart-fixtures';

const TODAY = new Date('2025-06-15T16:00:00.000Z');

function camryPaying(paymentFrequency: 'bi-weekly' | 'weekly', paymentAmount: number) {
	return {
		...FINANCED_CAMRY,
		financing: {
			...FINANCED_CAMRY.financing,
			originalAmount: 25_000,
			computedBalance: 25_000,
			apr: 6,
			termMonths: 60,
			startDate: '2025-01-10T12:00:00.000Z',
			paymentAmount,
			paymentFrequency
		}
	};
}

async function seed(page: Page, vehicle: ReturnType<typeof camryPaying>) {
	await page.clock.setFixedTime(TODAY);
	await mockApi(page, { vehicles: [vehicle, VEHICLE_CIVIC] });
	await mockChartData(page);
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

async function openPlanner(page: Page) {
	await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
	const next = page.getByRole('region', { name: 'Next payment' });
	await expect(next.getByText('Paying extra?')).toBeVisible();
	return next;
}

test.use({ timezoneId: 'America/New_York', locale: 'en-US' });

for (const theme of ['light', 'dark'] as const) {
	for (const width of [375, 1280]) {
		const label = `${theme}-${width}`;

		test.describe(`Payment planner for weekly and bi-weekly loans, ${theme} at ${width}px`, () => {
			test.beforeEach(async ({ page, context }) => {
				await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
			});

			test('a bi-weekly loan plans its payment every two weeks', async ({ page }, testInfo) => {
				await seed(page, camryPaying('bi-weekly', 250));
				const next = await openPlanner(page);
				await next.getByRole('button', { name: 'Payment planner' }).scrollIntoViewIfNeeded();
				await capture(page, testInfo, `bi-weekly-card-${label}`);

				await next.getByRole('button', { name: 'Payment planner' }).click();
				const dialog = page.getByRole('dialog', { name: 'Payment planner' });
				await expect(
					dialog.getByText('Adjust your bi-weekly payment and see the impact on your loan.')
				).toBeVisible();
				await expect(dialog.getByText(/Min: \$222\.81 · Current: \$250\.00/)).toBeVisible();
				await expect(
					dialog.getByText(/^Your current payment of \$250\.00 every two weeks saves /)
				).toBeVisible();
				await capture(page, testInfo, `bi-weekly-planner-current-${label}`);

				const amount = dialog.getByLabel(/^Bi-weekly payment/);
				await amount.fill('300');
				await expect(dialog.getByText(/mo vs current$/)).toBeVisible();
				await expect(
					dialog.getByText(/more than your current \$250\.00 every two weeks\.$/)
				).toBeVisible();
				await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
				await capture(page, testInfo, `bi-weekly-planner-higher-${label}`);

				await amount.fill('200');
				await expect(dialog.getByText('Minimum payment is $222.81')).toBeVisible();
				await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
				await capture(page, testInfo, `bi-weekly-planner-below-minimum-${label}`);
			});

			test('a weekly loan plans its payment per week', async ({ page }, testInfo) => {
				await seed(page, camryPaying('weekly', 130));
				const next = await openPlanner(page);
				await next.getByRole('button', { name: 'Payment planner' }).click();
				const dialog = page.getByRole('dialog', { name: 'Payment planner' });
				await expect(dialog.getByLabel(/^Weekly payment/)).toHaveValue('130.00');
				await expect(dialog.getByText(/Min: \$111\.35 · Current: \$130\.00/)).toBeVisible();
				await expect(dialog.getByText('Time saved')).toBeVisible();
				await expect(
					dialog.getByText(/^Your current payment of \$130\.00\/wk saves /)
				).toBeVisible();
				await capture(page, testInfo, `weekly-planner-current-${label}`);
			});
		});
	}
}
