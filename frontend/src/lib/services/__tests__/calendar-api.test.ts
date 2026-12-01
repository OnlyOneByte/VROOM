import { beforeEach, describe, expect, test, vi } from 'vitest';

const client = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('../api-client', () => ({ apiClient: client }));

const { calendarApi } = await import('../calendar-api');

const feed = {
	options: { reminders: true, insurance: false, loans: true, vehicleNames: true, amounts: false },
	createdAt: '2026-01-01T00:00:00.000Z',
	lastUsedAt: null
};

beforeEach(() => {
	for (const fn of Object.values(client)) fn.mockReset();
});

describe('calendarApi', () => {
	test.each([feed, null])('getFeed unwraps the feed (%o)', async value => {
		client.get.mockResolvedValue({ feed: value });

		await expect(calendarApi.getFeed()).resolves.toEqual(value);
		expect(client.get).toHaveBeenCalledWith('/calendar/feed');
	});

	test('createFeed sends an empty body without options, and wraps options when given', async () => {
		client.post.mockResolvedValue({ feed, path: '/calendar/abc.ics' });

		await calendarApi.createFeed();
		const created = await calendarApi.createFeed({ amounts: true });

		expect(client.post.mock.calls).toEqual([
			['/calendar/feed', {}],
			['/calendar/feed', { options: { amounts: true } }]
		]);
		expect(created).toEqual({ feed, path: '/calendar/abc.ics' });
	});

	test('updateOptions wraps the change and returns the updated feed', async () => {
		client.put.mockResolvedValue({ feed });

		await expect(calendarApi.updateOptions({ loans: false })).resolves.toEqual(feed);
		expect(client.put).toHaveBeenCalledWith('/calendar/feed', { options: { loans: false } });
	});

	test('turnOff deletes the feed and surfaces a failure', async () => {
		client.delete.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('500'));

		await expect(calendarApi.turnOff()).resolves.toBeUndefined();
		await expect(calendarApi.turnOff()).rejects.toThrow('500');
		expect(client.delete).toHaveBeenCalledWith('/calendar/feed');
	});
});
