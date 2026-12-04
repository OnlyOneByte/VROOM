import { beforeEach, describe, expect, test, vi } from 'vitest';
import { gotoWithQuery } from '../navigation';
import { replaceQuery, returnToValue } from '../url-state';

const { goto } = vi.hoisted(() => ({ goto: vi.fn() }));

vi.mock('$app/navigation', () => ({ goto }));
vi.mock('$app/paths', () => ({ resolve: (id: string) => id }));

describe('gotoWithQuery', () => {
	beforeEach(() => {
		goto.mockReset();
		goto.mockResolvedValue(undefined);
	});

	test('appends the encoded query to the resolved path', async () => {
		await gotoWithQuery('/expenses', { vehicleId: 'v 1', category: 'fuel&more' });

		expect(goto).toHaveBeenCalledWith('/expenses?vehicleId=v+1&category=fuel%26more');
	});

	test('navigates to the bare path when the query is empty', async () => {
		await gotoWithQuery('/expenses', {});

		expect(goto).toHaveBeenCalledWith('/expenses');
	});
});

describe('replaceQuery', () => {
	beforeEach(() => {
		goto.mockReset();
		goto.mockResolvedValue(undefined);
	});

	test('sets and clears params on the current entry, keeping the scroll and the rest of the URL', async () => {
		const from = new URL('https://vroom.test/vehicles/v1?range=ytd&tab=loan#top');
		await replaceQuery({ tab: 'odometer', range: null }, from);

		expect(goto).toHaveBeenCalledWith('/vehicles/v1?tab=odometer#top', {
			replace: true,
			reset: false
		});
	});

	test('does nothing when the URL would not change', async () => {
		await replaceQuery({ tab: 'loan' }, new URL('https://vroom.test/vehicles/v1?tab=loan'));

		expect(goto).not.toHaveBeenCalled();
	});
});

describe('returnToValue', () => {
	test('keeps a plain path readable and encodes its query', () => {
		expect(returnToValue('/vehicles/v1')).toBe('/vehicles/v1');
		expect(returnToValue('/vehicles/v1?tab=loan')).toBe('/vehicles/v1%3Ftab%3Dloan');
		expect(new URLSearchParams(`returnTo=${returnToValue('/x?a=1&b=2')}`).get('returnTo')).toBe(
			'/x?a=1&b=2'
		);
	});
});
