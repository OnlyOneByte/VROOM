import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';
import { mockChartData } from './support/chart-fixtures';

const FINANCING_ID = 'financing-cadence';

const CADENCES = [
	{
		frequency: 'bi-weekly',
		label: 'Bi-weekly',
		saved: 240,
		minimum: '$222.81',
		typed: '300',
		perPeriod: '$240.00 / 2 weeks',
		suffix: ' / 2 weeks',
		summary: /^Paying \$300\.00 \/ 2 weeks saves .* than your current \$240\.00 \/ 2 weeks\.$/,
		retyped: '320',
		retypedSummary:
			/^Paying \$320\.00 \/ 2 weeks saves .* than your current \$240\.00 \/ 2 weeks\.$/
	},
	{
		frequency: 'weekly',
		label: 'Weekly',
		saved: 120,
		minimum: '$111.35',
		typed: '150',
		perPeriod: '$120.00 / week',
		suffix: ' / week',
		summary: /^Paying \$150\.00 \/ week saves .* than your current \$120\.00 \/ week\.$/,
		retyped: '160',
		retypedSummary: /^Paying \$160\.00 \/ week saves .* than your current \$120\.00 \/ week\.$/
	}
] as const;

const DAY_MS = 86_400_000;
const NO_PROJECTION =
	"This payment can't be projected to a payoff, so there's no time or interest saving to show.";
const OVERDUE_START_DAYS_AGO = 59;
const FIXED_NOW = Date.parse('2026-06-15T00:00:00.000Z');
const PREVIEW_PAUSE_AT = FIXED_NOW + 10 * 60_000;

function financedCamry(
	frequency: string,
	paymentAmount: number,
	interestMethod?: string,
	overrides: { startDate?: string; computedBalance?: number } = {}
) {
	return {
		...VEHICLE_CAMRY,
		financing: {
			id: FINANCING_ID,
			vehicleId: VEHICLE_CAMRY.id,
			financingType: 'loan',
			provider: 'Example Credit Union',
			originalAmount: 25_000,
			computedBalance: overrides.computedBalance ?? 25_000,
			apr: 6,
			termMonths: 60,
			startDate: overrides.startDate ?? '2026-01-05T12:00:00.000Z',
			paymentAmount,
			paymentFrequency: frequency,
			...(interestMethod ? { interestMethod } : {}),
			isActive: true,
			createdAt: '2026-01-05T12:00:00.000Z',
			updatedAt: '2026-01-05T12:00:00.000Z'
		}
	};
}

async function seed(page: Page, vehicle: ReturnType<typeof financedCamry>) {
	await mockApi(page);
	await mockChartData(page);
	await page.route(
		url => url.pathname === '/api/v1/vehicles',
		route =>
			route.request().method() === 'GET'
				? fulfillData(route, [vehicle, VEHICLE_CIVIC])
				: route.fallback()
	);
	await page.route(
		url => url.pathname === `/api/v1/vehicles/${VEHICLE_CAMRY.id}`,
		route => (route.request().method() === 'GET' ? fulfillData(route, vehicle) : route.fallback())
	);
	await page.route(
		url => url.pathname === '/api/v1/expenses' && url.searchParams.get('category') === 'financial',
		route => fulfillPage(route, [])
	);
	await page.route(
		url => url.pathname === `/api/v1/financing/${FINANCING_ID}/payments`,
		route => fulfillData(route, [])
	);
}

async function failPaymentSavesUntilAllowed(page: Page) {
	const saves = { failing: true, bodies: [] as unknown[] };
	await page.route(
		url => url.pathname === `/api/v1/financing/${FINANCING_ID}/payment-amount`,
		route => {
			const body = route.request().postDataJSON() as { paymentAmount: number };
			saves.bodies.push(body);
			return saves.failing ? route.abort() : fulfillData(route, body);
		}
	);
	return saves;
}

async function capture(page: Page, testInfo: TestInfo, name: string) {
	await testInfo.attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

test.use({ timezoneId: 'Pacific/Auckland', locale: 'en-US' });

for (const theme of ['light', 'dark'] as const) {
	for (const width of [375, 1280]) {
		const label = `${theme}-${width}`;

		test.describe(`Payment planner by loan cadence, ${theme} at ${width}px`, () => {
			test.beforeEach(async ({ page, context }) => {
				await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
				await context.addInitScript(
					mode => localStorage.setItem('vroom-theme-preference', mode),
					theme
				);
				await addSessionCookie(context);
			});

			for (const cadence of CADENCES) {
				test(`a ${cadence.frequency} loan plans its payment at its own period rate`, async ({
					page
				}, testInfo) => {
					await seed(page, financedCamry(cadence.frequency, cadence.saved));
					await page.clock.install({ time: FIXED_NOW });
					await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
					const html = page.locator('html');
					if (theme === 'dark') await expect(html).toHaveClass(/\bdark\b/);
					else await expect(html).not.toHaveClass(/\bdark\b/);

					const next = page.getByRole('region', { name: 'Next payment' });
					await expect(next.getByText('Paying extra?')).toBeVisible();
					await expect(next.getByTestId('payment-amount')).toHaveText(cadence.perPeriod);
					await expect(next.getByText(`Min: ${cadence.minimum}`)).toBeVisible();
					await expect(next.getByText(/payment planner works for/)).toHaveCount(0);
					await next.scrollIntoViewIfNeeded();
					await capture(page, testInfo, `${cadence.frequency}-next-payment-card-${label}`);

					await next.getByRole('button', { name: 'Payment planner' }).click();
					const dialog = page.getByRole('dialog', { name: 'Payment planner' });
					await expect(
						dialog.getByText(
							`Adjust your ${cadence.label.toLowerCase()} payment and see the impact on your loan.`
						)
					).toBeVisible();
					const amount = dialog.getByLabel(new RegExp(`^${cadence.label} payment`));
					await expect(amount).toHaveValue(`${cadence.saved}.00`);
					await expect(dialog.getByText(new RegExp(`Min: \\${cadence.minimum}`))).toBeVisible();
					await expect(
						dialog.getByText(`Current: ${cadence.perPeriod}`, { exact: false })
					).toBeVisible();
					await capture(page, testInfo, `${cadence.frequency}-planner-open-${label}`);

					await amount.fill(cadence.typed);
					await expect(dialog.getByText('Time saved')).toBeVisible();
					await expect(dialog.getByText(/^\d+ wks$/)).toBeVisible();
					await expect(dialog.getByText('Interest saved')).toBeVisible();
					await expect(dialog.getByText(cadence.summary)).toBeVisible();
					await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
					await capture(page, testInfo, `${cadence.frequency}-planner-impact-${label}`);

					const save = dialog.getByRole('button', { name: 'Save' });
					await page.clock.pauseAt(PREVIEW_PAUSE_AT);
					await amount.fill(cadence.retyped);
					await expect(amount).toHaveValue(cadence.retyped);
					await expect(dialog.getByText(cadence.summary)).toBeVisible();
					await expect(save).toBeDisabled();
					await capture(
						page,
						testInfo,
						`${cadence.frequency}-planner-save-disabled-while-summary-updates-${label}`
					);
					await page.clock.runFor(300);
					await expect(dialog.getByText(cadence.retypedSummary)).toBeVisible();
					await expect(dialog.getByText(cadence.summary)).toHaveCount(0);
					await expect(save).toBeEnabled();
					await capture(
						page,
						testInfo,
						`${cadence.frequency}-planner-summary-updated-save-enabled-${label}`
					);
					await page.clock.resume();

					await amount.fill('50');
					await expect(dialog.getByRole('alert')).toHaveText(
						`Minimum payment is ${cadence.minimum}`
					);
					await expect(amount).toHaveAttribute('aria-invalid', 'true');
					await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
					await capture(page, testInfo, `${cadence.frequency}-planner-below-minimum-${label}`);

					const overflow = await page.evaluate(
						() => document.documentElement.scrollWidth - document.documentElement.clientWidth
					);
					expect(overflow).toBeLessThanOrEqual(0);
				});
			}

			for (const cadence of CADENCES) {
				test(`a ${cadence.frequency} loan saves exactly its minimum over a saved payment one cent higher`, async ({
					page
				}, testInfo) => {
					const minimumCents = Math.round(Number(cadence.minimum.slice(1)) * 100);
					const atCents = (cents: number) => (cents / 100).toFixed(2);
					const minimum = atCents(minimumCents);
					await seed(page, financedCamry(cadence.frequency, (minimumCents + 1) / 100));
					const saves = await failPaymentSavesUntilAllowed(page);
					await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
					const next = page.getByRole('region', { name: 'Next payment' });
					await expect(next.getByTestId('payment-amount')).toHaveText(
						new RegExp(`^\\$${atCents(minimumCents + 1)} `)
					);
					await next.getByRole('button', { name: 'Payment planner' }).click();
					const dialog = page.getByRole('dialog', { name: 'Payment planner' });
					const amount = dialog.getByLabel(new RegExp(`^${cadence.label} payment`));
					const save = dialog.getByRole('button', { name: 'Save' });
					await expect(amount).toHaveValue(atCents(minimumCents + 1));
					await expect(save).toBeDisabled();

					await amount.fill(atCents(minimumCents - 1));
					await expect(dialog.getByRole('alert')).toHaveText(
						`Minimum payment is ${cadence.minimum}`
					);
					await expect(amount).toHaveAttribute('aria-invalid', 'true');
					await expect(save).toBeDisabled();
					await capture(page, testInfo, `${cadence.frequency}-one-cent-below-minimum-${label}`);

					await amount.fill(minimum);
					await expect(dialog.getByRole('alert')).toHaveCount(0);
					await expect(
						dialog.getByText('This is the minimum payment. No extra savings.')
					).toBeVisible();
					await expect(save).toBeEnabled();
					await capture(page, testInfo, `${cadence.frequency}-exact-minimum-save-enabled-${label}`);

					await save.click();
					await expect(dialog.getByText(/^Couldn't save the payment amount\./)).toBeVisible();
					await expect(amount).toHaveValue(minimum);
					await expect(save).toBeEnabled();
					await capture(page, testInfo, `${cadence.frequency}-exact-minimum-save-failed-${label}`);

					saves.failing = false;
					await save.click();
					await expect(dialog).toBeHidden();
					expect(saves.bodies.at(-1)).toEqual({ paymentAmount: Number(minimum) });
					await expect(next.getByTestId('payment-amount')).toHaveText(
						`$${minimum}${cadence.suffix}`
					);
					await expect(next.getByText(/^Min:/)).toHaveCount(0);
					await next.scrollIntoViewIfNeeded();
					await capture(page, testInfo, `${cadence.frequency}-exact-minimum-saved-${label}`);
				});
			}

			test('a weekly loan that cannot reach payoff in the projection shows no payoff date', async ({
				page
			}, testInfo) => {
				await seed(page, financedCamry('weekly', 50));
				await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
				const sentence = page.getByTestId('loan-sentence');
				await expect(sentence).toHaveText(
					/At\s+\$50\.00\s+a week\s+there's no projected payoff\.$/
				);
				await expect(sentence).not.toHaveText(/paid off/);
				await capture(page, testInfo, `weekly-hero-no-projected-payoff-capped-${label}`);
			});

			test('an overdue weekly loan keeps its overdue date and projects from its next due date', async ({
				page
			}, testInfo) => {
				const startDate = new Date(Date.now() - OVERDUE_START_DAYS_AGO * DAY_MS);
				startDate.setUTCHours(0, 0, 0, 0);
				await seed(
					page,
					financedCamry('weekly', 120, undefined, {
						startDate: startDate.toISOString(),
						computedBalance: 100
					})
				);
				await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
				const next = page.getByRole('region', { name: 'Next payment' });
				await expect(next.getByTestId('payment-countdown')).toHaveText(/^Overdue by \d+ days?$/);
				const sentence = page.getByTestId('loan-sentence');
				await expect(sentence).toHaveText(
					/At\s+\$120\.00\s+a week\s+it's paid off in\s+\w{3} \d{4}\.$/
				);
				await expect(sentence).not.toHaveText(/no projected payoff/);
				await capture(page, testInfo, `weekly-overdue-projects-from-next-due-date-${label}`);

				await next.getByRole('button', { name: 'Payment planner' }).click();
				const dialog = page.getByRole('dialog', { name: 'Payment planner' });
				await dialog.getByLabel(/^Weekly payment/).fill('150');
				await expect(dialog.getByText('Payoff date')).toBeVisible();
				await expect(dialog.getByText('Interest saved')).toBeVisible();
				await expect(dialog.getByText(NO_PROJECTION)).toHaveCount(0);
				await capture(
					page,
					testInfo,
					`weekly-overdue-planner-projects-from-next-due-date-${label}`
				);
			});

			test('a weekly balance the minimum cannot clear shows no projection in the planner', async ({
				page
			}, testInfo) => {
				await seed(page, financedCamry('weekly', 120, undefined, { computedBalance: 60_000 }));
				await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
				await expect(page.getByTestId('loan-sentence')).toHaveText(
					/At\s+\$120\.00\s+a week\s+there's no projected payoff\.$/
				);
				const next = page.getByRole('region', { name: 'Next payment' });
				await next.getByRole('button', { name: 'Payment planner' }).click();
				const dialog = page.getByRole('dialog', { name: 'Payment planner' });
				await expect(dialog.getByText(NO_PROJECTION)).toBeVisible();
				const amount = dialog.getByLabel(/^Weekly payment/);
				await amount.fill('50');
				await expect(dialog.getByRole('alert')).toBeVisible();
				await amount.fill('111.35');
				await expect(dialog.getByRole('alert')).toHaveCount(0);
				await expect(dialog.getByText(NO_PROJECTION)).toBeVisible();
				await expect(
					dialog.getByText('This is the minimum payment. No extra savings.')
				).toHaveCount(0);
				await capture(page, testInfo, `weekly-planner-exact-minimum-no-projection-${label}`);
				await amount.fill('50');
				await expect(dialog.getByRole('alert')).toBeVisible();
				await amount.fill('150');
				await expect(dialog.getByRole('alert')).toHaveCount(0);
				await expect(dialog.getByText(NO_PROJECTION)).toBeVisible();
				for (const card of ['Payoff date', 'Time saved', 'Interest saved']) {
					await expect(dialog.getByText(card)).toHaveCount(0);
				}
				await expect(dialog.getByText(/ saves /)).toHaveCount(0);
				await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
				await capture(page, testInfo, `weekly-planner-no-projection-${label}`);
			});

			test('a daily-interest weekly loan explains why it gets no planner', async ({
				page
			}, testInfo) => {
				await seed(page, financedCamry('weekly', 120, 'daily_simple'));
				await page.goto(`/vehicles/${VEHICLE_CAMRY.id}?tab=loan`);
				const next = page.getByRole('region', { name: 'Next payment' });
				await expect(next.getByTestId('payment-amount')).toHaveText('$120.00 / week');
				await expect(
					next.getByText(
						'The payment planner works for weekly and bi-weekly loans that charge interest per payment, not daily.'
					)
				).toBeVisible();
				await expect(next.getByRole('button', { name: 'Change payment' })).toBeVisible();
				await expect(next.getByRole('button', { name: 'Payment planner' })).toHaveCount(0);
				await next.scrollIntoViewIfNeeded();
				await capture(page, testInfo, `weekly-daily-interest-unavailable-${label}`);
			});
		});
	}
}
