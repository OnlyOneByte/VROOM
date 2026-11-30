import { test, expect, type Page } from '@playwright/test';
import {
	VEHICLE_CAMRY,
	VEHICLE_CIVIC,
	addSessionCookie,
	fulfillData,
	fulfillPage,
	mockApi
} from './support/mock-api';

const LONG_NICKNAME = 'Wanderwagon'.repeat(5).slice(0, 50);

const LONG_VEHICLE = { ...VEHICLE_CAMRY, nickname: LONG_NICKNAME };

const REMINDER = {
	reminder: {
		id: 'reminder-1',
		userId: VEHICLE_CAMRY.userId,
		name: 'Rotate tires',
		description: null,
		type: 'notification',
		actionMode: 'notify',
		frequency: 'monthly',
		intervalValue: 1,
		intervalUnit: 'month',
		triggerMode: 'time',
		intervalMileage: null,
		lastServiceOdometer: null,
		nextDueOdometer: null,
		startDate: '2026-01-01T12:00:00.000Z',
		endDate: null,
		nextDueDate: '2099-01-01T12:00:00.000Z',
		expenseCategory: null,
		expenseTags: null,
		expenseAmount: null,
		expenseDescription: null,
		expenseSplitConfig: null,
		isActive: true,
		lastTriggeredAt: null,
		createdAt: '2026-01-01T12:00:00.000Z',
		updatedAt: '2026-01-01T12:00:00.000Z'
	},
	vehicleIds: [VEHICLE_CAMRY.id]
};

const TRIP = {
	id: 'trip-1',
	vehicleId: VEHICLE_CAMRY.id,
	startOdometer: 1000,
	endOdometer: 1100,
	purpose: 'business',
	tripDate: '2026-11-10',
	startLocation: null,
	endLocation: null,
	note: null,
	createdAt: '2026-11-10T12:00:00.000Z',
	updatedAt: '2026-11-10T12:00:00.000Z'
};

const ROUTES = [
	'/dashboard',
	'/expenses',
	'/insurance',
	'/reminders',
	'/trips',
	`/analytics?split=vehicle&cars=${VEHICLE_CAMRY.id},${VEHICLE_CIVIC.id}`,
	'/vehicles',
	`/vehicles/${VEHICLE_CAMRY.id}`
];

const WIDTHS = [320, 375, 640, 1280];

async function mockLongNickname(page: Page) {
	await mockApi(page, { vehicles: [LONG_VEHICLE, VEHICLE_CIVIC] });
	await page.route('**/api/v1/reminders', route => fulfillData(route, [REMINDER]));
	await page.route('**/api/v1/trips?**', route => fulfillPage(route, [TRIP]));
	await page.route('**/api/v1/trips', route => fulfillPage(route, [TRIP]));
	await page.route(
		url => url.pathname === '/api/v1/analytics/insights',
		route => fulfillData(route, [])
	);
	await page.route(
		url => url.pathname === '/api/v1/analytics/query',
		route => fulfillData(route, analyticsByCar(new URL(route.request().url()).searchParams))
	);
}

function analyticsByCar(params: URLSearchParams) {
	const interval = params.get('interval') ?? 'month';
	const buckets = interval === 'none' ? ['total'] : ['2026-09', '2026-10', '2026-11'];
	const series = [
		{ key: VEHICLE_CAMRY.id, label: LONG_NICKNAME, values: buckets.map(() => 120) },
		{ key: VEHICLE_CIVIC.id, label: '2019 Honda Civic', values: buckets.map(() => 80) }
	];
	const total = 200 * buckets.length;
	return {
		metric: params.get('metric') ?? 'cost',
		unit: 'USD',
		interval,
		groupBy: params.get('groupBy') ?? 'vehicle',
		range: { start: Number(params.get('start') ?? 1), end: Number(params.get('end') ?? 2) },
		buckets,
		series,
		totals: { value: total, perBucket: 200, perDistance: 0.25, distance: 4000 }
	};
}

async function horizontalOverflow(page: Page) {
	return page.evaluate(() => {
		const scroll = () => document.documentElement.scrollWidth - window.innerWidth;
		const overflow = scroll();
		let culprit: Element = document.body;
		for (let found = overflow > 1; found;) {
			found = false;
			for (const child of Array.from(culprit.children) as HTMLElement[]) {
				const display = child.style.display;
				child.style.display = 'none';
				const fixed = scroll() <= 1;
				child.style.display = display;
				if (fixed) {
					culprit = child;
					found = true;
					break;
				}
			}
		}
		const widest =
			culprit === document.body
				? []
				: [`<${culprit.tagName.toLowerCase()} class="${culprit.getAttribute('class') ?? ''}">`];
		return { overflow, widest };
	});
}

async function clippedNicknames(page: Page) {
	return page.evaluate(name => {
		const clipped: string[] = [];
		const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			if (!node.textContent?.includes(name)) continue;
			const range = document.createRange();
			range.selectNodeContents(node);
			const rects = Array.from(range.getClientRects()).filter(r => r.width > 0);
			for (let el = node.parentElement; el && el !== document.body; el = el.parentElement) {
				const style = getComputedStyle(el);
				if (style.textOverflow === 'ellipsis') break;
				if (style.overflowX === 'auto' || style.overflowX === 'scroll') break;
				if (style.overflowX !== 'hidden' && style.overflowX !== 'clip') continue;
				const box = el.getBoundingClientRect();
				if (box.width <= 1) break;
				const cut = rects.some(r => r.left < box.left - 1 || r.right > box.right + 1);
				if (cut)
					clipped.push(`<${el.tagName.toLowerCase()} class="${el.getAttribute('class') ?? ''}">`);
				break;
			}
		}
		return clipped;
	}, LONG_NICKNAME);
}

test.describe('A long one-word vehicle nickname', () => {
	test.beforeEach(async ({ context, page }) => {
		await addSessionCookie(context);
		await mockLongNickname(page);
	});

	for (const path of ROUTES) {
		test(`never makes ${path.split('?')[0]} scroll sideways or cut the name off`, async ({
			page
		}) => {
			const overflows: string[] = [];
			const cut: string[] = [];
			for (const width of WIDTHS) {
				await page.setViewportSize({ width, height: 812 });
				await page.goto(path);
				await expect(page.getByText(LONG_NICKNAME).first()).toBeVisible();
				const { overflow, widest } = await horizontalOverflow(page);
				if (overflow > 1) overflows.push(`${width}px: ${overflow}px from ${widest.join(', ')}`);
				for (const where of await clippedNicknames(page)) cut.push(`${width}px: ${where}`);
			}
			expect(overflows, `horizontal overflow on ${path}`).toEqual([]);
			expect(cut, `the nickname is cut off on ${path}`).toEqual([]);
		});
	}
});
