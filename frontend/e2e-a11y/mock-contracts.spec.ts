import { expect, test, type Page } from '@playwright/test';
import { BACKEND_EXPENSES, VEHICLE_CAMRY, mockApi } from '../e2e/support/mock-api';
import { API, signInToDemoGarage, type Garage } from './demo-garage';

const MOCK_GARAGE: Garage = {
	vehicleId: VEHICLE_CAMRY.id,
	fillUpId: BACKEND_EXPENSES.find(e => e.category === 'fuel')?.id ?? '',
	expenseId: BACKEND_EXPENSES.find(e => e.category !== 'fuel')?.id ?? ''
};

const DAY_SECONDS = 86_400;
const nowSeconds = Math.floor(Date.now() / 1000);
const LAST_YEAR = `startDate=${nowSeconds - 365 * DAY_SECONDS}&endDate=${nowSeconds}`;

const MOCKED_READS: Array<(g: Garage) => string> = [
	() => '/auth/me',
	() => '/auth/providers',
	() => '/auth/signup',
	() => '/settings',
	() => '/sync/status',
	() => '/vehicles',
	g => `/vehicles/${g.vehicleId}`,
	() => '/expenses?limit=50',
	g => `/expenses/${g.fillUpId}`,
	g => `/expenses/${g.expenseId}`,
	() => '/expenses/summary',
	() => '/expenses/count',
	() => '/expenses/monthly-totals',
	() => '/insurance',
	g => `/insurance/vehicles/${g.vehicleId}/policies`,
	() => '/trips',
	() => '/trips/summary',
	() => '/reminders',
	() => '/reminders/recurring-cost',
	() => '/reminders/notifications',
	() => `/analytics/summary?${LAST_YEAR}`,
	() => `/analytics/fuel-stats?${LAST_YEAR}`,
	() => `/analytics/fuel-advanced?${LAST_YEAR}`
];

const PROBE_PATH = '/e2e-mock-contract-probe';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface Answer {
	status: number;
	body: Json;
}

function kindOf(value: Json): string {
	if (value === null) return 'null';
	return Array.isArray(value) ? 'array' : typeof value;
}

function shapeDrift(mock: Json, real: Json, at: string): string[] {
	const mockKind = kindOf(mock);
	const realKind = kindOf(real);
	if (mockKind === 'null' || realKind === 'null') return [];
	if (mockKind !== realKind) return [`${at}: the mock sends ${mockKind}, the backend ${realKind}`];
	if (Array.isArray(mock) && Array.isArray(real)) {
		const [sample] = real;
		if (sample === undefined) return [];
		return mock.flatMap((item, i) => shapeDrift(item, sample, `${at}[${i}]`));
	}
	if (mockKind !== 'object') return [];
	const mockFields = mock as Record<string, Json>;
	const realFields = real as Record<string, Json>;
	return Object.entries(mockFields).flatMap(([key, value]) =>
		key in realFields
			? shapeDrift(value, realFields[key] ?? null, `${at}.${key}`)
			: [`${at}.${key}: the mock sends it, the backend does not`]
	);
}

async function mockedPage(page: Page): Promise<Page> {
	const mocked = await page.context().newPage();
	await mockApi(mocked);
	await mocked.route(`**${PROBE_PATH}`, route =>
		route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>probe</title>' })
	);
	await mocked.goto(PROBE_PATH);
	return mocked;
}

async function mockAnswer(mocked: Page, path: string): Promise<Answer> {
	return mocked.evaluate(async url => {
		const response = await fetch(url);
		return { status: response.status, body: await response.json() };
	}, `/api/v1${path}`);
}

async function backendAnswer(page: Page, path: string): Promise<Answer> {
	const response = await page.request.get(`${API}/api/v1${path}`);
	return { status: response.status(), body: (await response.json()) as Json };
}

test.describe('E2E mock contracts against the demo backend', () => {
	test.use({ serviceWorkers: 'block' });

	test('every read the E2E mock answers has the backend response shape', async ({
		page
	}, testInfo) => {
		const garage = await signInToDemoGarage(page);
		const mocked = await mockedPage(page);
		const drift: string[] = [];
		const answers: Record<string, { mock: Answer; backend: Answer }> = {};
		for (const read of MOCKED_READS) {
			const mockPath = read(MOCK_GARAGE);
			const mock = await mockAnswer(mocked, mockPath);
			const backend = await backendAnswer(page, read(garage));
			answers[mockPath] = { mock, backend };
			if (mock.status !== 200) drift.push(`GET ${mockPath}: the mock answers ${mock.status}`);
			if (backend.status !== 200) {
				drift.push(`GET ${read(garage)}: the backend answers ${backend.status}`);
				continue;
			}
			drift.push(...shapeDrift(mock.body, backend.body, `GET ${mockPath}`));
		}
		await testInfo.attach('mock-contract-answers.json', {
			body: JSON.stringify(answers, null, 2),
			contentType: 'application/json'
		});
		expect(drift, 'every field the E2E mock sends, the demo backend sends with that type').toEqual(
			[]
		);
	});
});
