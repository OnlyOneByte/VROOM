import { beforeEach, describe, expect, test, vi } from 'vitest';
import { ApiError } from '#lib/utils/error-handling.ts';

const get = vi.fn();
const post = vi.fn();
const put = vi.fn();
const del = vi.fn();
const patch = vi.fn();
const getPaginated = vi.fn();
vi.mock('../api-client', () => ({
	apiClient: { get, post, put, patch, delete: del, getPaginated },
	getApiBaseUrl: () => 'https://api.example.com/api/v1',
	withPagination: (url: string) => url
}));

const cacheVehicles = vi.fn();
const currentOfflineQueueOwner = vi.fn(() => 'u1');
const updateCachedVehicle = vi.fn();
const removeCachedVehicle = vi.fn();
const addCachedVehicle = vi.fn();
const loadCachedVehicles = vi.fn((): unknown[] => []);
vi.mock('#lib/utils/offline-storage.ts', () => ({
	addCachedVehicle,
	cacheVehicles,
	currentOfflineQueueOwner,
	loadCachedVehicles,
	updateCachedVehicle,
	removeCachedVehicle
}));

const { vehicleApi } = await import('../vehicle-api');
const ZONE = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone);

beforeEach(() => {
	for (const fn of [get, post, put, patch, del, getPaginated]) fn.mockReset();
	cacheVehicles.mockClear();
	currentOfflineQueueOwner.mockReset();
	currentOfflineQueueOwner.mockReturnValue('u1');
	updateCachedVehicle.mockClear();
	removeCachedVehicle.mockClear();
	addCachedVehicle.mockClear();
	loadCachedVehicles.mockReset();
	loadCachedVehicles.mockReturnValue([]);
});

const driverRules = [['vehicle.expense.read,vehicle.expense.write', 'vehicle']] as const;
const viewerRules = [['vehicle.expense.read', 'vehicle']] as const;

describe('vehicleApi.getFinancing', () => {
	test('returns null when the backend reports no financing (data: null)', async () => {
		get.mockResolvedValueOnce(null);
		await expect(vehicleApi.getFinancing('v1')).resolves.toBeNull();
		expect(get).toHaveBeenCalledWith(`/financing/vehicles/v1/financing?timeZone=${ZONE}`);
	});

	test.each([401, 403, 404, 500])(
		'rethrows a %i instead of reporting "no financing"',
		async status => {
			const failure = new ApiError('boom', status);
			get.mockRejectedValueOnce(failure);
			await expect(vehicleApi.getFinancing('v1')).rejects.toBe(failure);
		}
	);
});

describe('vehicleApi photo wiring', () => {
	test('photo calls target the vehicle photo collection', async () => {
		const file = new File(['x'], 'car.jpg');
		await vehicleApi.getPhotos('v1');
		await vehicleApi.uploadPhoto('v1', file);
		await vehicleApi.deletePhoto('v1', 'p1');

		expect(getPaginated).toHaveBeenCalledWith('/vehicles/v1/photos');
		const [uploadUrl, body] = post.mock.calls[0] ?? [];
		expect(uploadUrl).toBe('/vehicles/v1/photos');
		expect((body as FormData).get('photo')).toBeInstanceOf(File);
		expect(del).toHaveBeenCalledWith('/vehicles/v1/photos/p1');
		expect(vehicleApi.getPhotoThumbnailUrl('v1', 'p1')).toBe(
			'https://api.example.com/api/v1/vehicles/v1/photos/p1/thumbnail'
		);
	});

	test('deleteVehicle DELETEs the vehicle path', async () => {
		await vehicleApi.deleteVehicle('v9');
		expect(del).toHaveBeenCalledWith('/vehicles/v9');
	});
});

describe('vehicleApi request shapes', () => {
	test('getVehicle GETs the vehicle path', async () => {
		get.mockResolvedValueOnce({ id: 'v1' });
		await expect(vehicleApi.getVehicle('v1')).resolves.toEqual({ id: 'v1' });
		expect(get).toHaveBeenCalledWith(`/vehicles/v1?timeZone=${ZONE}`, undefined);
		get.mockResolvedValueOnce({ id: 'v1' });
		await vehicleApi.getVehicle('v1', { fresh: true });
		expect(get).toHaveBeenLastCalledWith(`/vehicles/v1?timeZone=${ZONE}`, { fresh: true });
	});

	test('getVehicle refreshes the offline copy of an owned car and of a shared one', async () => {
		get.mockResolvedValueOnce({ id: 'v1', nickname: 'Daily' });
		await vehicleApi.getVehicle('v1');
		expect(updateCachedVehicle).toHaveBeenCalledWith({ id: 'v1', nickname: 'Daily' }, 'u1');

		const driving = { id: 'v2', sharedAccess: { level: 'driver' }, rules: driverRules };
		get.mockResolvedValueOnce(driving);
		await vehicleApi.getVehicle('v2');
		expect(updateCachedVehicle).toHaveBeenLastCalledWith(driving, 'u1');
	});

	test('getVehicles only asks for shared vehicles when requested', async () => {
		get.mockResolvedValue([]);
		await vehicleApi.getVehicles();
		await vehicleApi.getVehicles({ includeShared: false });
		await vehicleApi.getVehicles({ includeShared: true });
		expect(get.mock.calls.map(c => c[0])).toEqual([
			`/vehicles?timeZone=${ZONE}`,
			`/vehicles?timeZone=${ZONE}`,
			`/vehicles?include=shared&timeZone=${ZONE}`
		]);
	});

	test('createVehicle and updateVehicle send the payload', async () => {
		post.mockResolvedValueOnce({ id: 'v2' });
		put.mockResolvedValueOnce({ id: 'v2' });
		await vehicleApi.createVehicle({ make: 'Honda' });
		await vehicleApi.updateVehicle('v2', { nickname: 'Daily' });
		expect(post).toHaveBeenCalledWith('/vehicles', { make: 'Honda' });
		expect(put).toHaveBeenCalledWith('/vehicles/v2', { nickname: 'Daily' }, undefined);
		put.mockResolvedValueOnce({ id: 'v2' });
		const as = { headers: { 'X-Queued-For': 'u1' } };
		await vehicleApi.updateVehicle('v2', { nickname: 'Daily' }, as);
		expect(put).toHaveBeenLastCalledWith('/vehicles/v2', { nickname: 'Daily' }, as);
	});

	test('getVehicleStats passes the period as a query parameter', async () => {
		get.mockResolvedValueOnce({});
		await vehicleApi.getVehicleStats('v1', '90d');
		expect(get).toHaveBeenCalledWith('/vehicles/v1/stats?period=90d');
	});

	test('createFinancing POSTs to the vehicle financing path', async () => {
		post.mockResolvedValueOnce({ id: 'f1' });
		await vehicleApi.createFinancing('v1', { financingType: 'loan', originalAmount: 10_000 });
		expect(post).toHaveBeenCalledWith('/financing/vehicles/v1/financing', {
			financingType: 'loan',
			originalAmount: 10_000
		});
	});

	test('updatePaymentAmount PATCHes only the new amount', async () => {
		patch.mockResolvedValueOnce({ id: 'f1', paymentAmount: 410 });
		await vehicleApi.updatePaymentAmount('f1', 410);
		expect(patch).toHaveBeenCalledWith('/financing/f1/payment-amount', {
			paymentAmount: 410
		});
	});

	test('setCoverPhoto hits its endpoint', async () => {
		put.mockResolvedValueOnce({ id: 'p1' });
		await vehicleApi.setCoverPhoto('v1', 'p1');
		expect(put).toHaveBeenCalledWith('/vehicles/v1/photos/p1/cover');
	});

	test('a failed update propagates the API error', async () => {
		const failure = new ApiError('Conflict', 409);
		put.mockRejectedValueOnce(failure);
		await expect(vehicleApi.updateVehicle('v1', { nickname: 'x' })).rejects.toBe(failure);
		expect(updateCachedVehicle).not.toHaveBeenCalled();
	});
});

describe('vehicleApi keeps the offline vehicle cache current', () => {
	test('a fetched list caches the cars that are not archived, shared ones with their rules', async () => {
		const owned = { id: 'v1' };
		const viewing = { id: 'v2', sharedAccess: { level: 'viewer' }, rules: viewerRules };
		const driving = { id: 'v3', sharedAccess: { level: 'driver' }, rules: driverRules };
		const archived = { id: 'v4', archivedAt: '2026-01-01T00:00:00Z' };
		get.mockResolvedValueOnce([owned, viewing, driving, archived]);
		await vehicleApi.getVehicles({ includeShared: true, includeArchived: true });
		expect(cacheVehicles).toHaveBeenCalledWith([owned, viewing, driving], 'u1');
	});

	test('a list without shared cars keeps the shared cars already saved', async () => {
		const driving = { id: 'v3', sharedAccess: { level: 'driver' }, rules: driverRules };
		loadCachedVehicles.mockReturnValue([{ id: 'v-old' }, driving]);
		get.mockResolvedValueOnce([{ id: 'v1' }]);
		await vehicleApi.getVehicles();
		expect(cacheVehicles).toHaveBeenCalledWith([{ id: 'v1' }, driving], 'u1');
	});

	test('the expenses page list, own cars with archived ones, keeps the saved shared cars', async () => {
		const driving = { id: 'v3', sharedAccess: { level: 'driver' }, rules: driverRules };
		const archived = { id: 'v2', archivedAt: '2026-01-01T00:00:00Z' };
		loadCachedVehicles.mockReturnValue([{ id: 'v1' }, driving]);
		get.mockResolvedValueOnce([{ id: 'v1' }, archived]);
		await vehicleApi.getVehicles({ includeArchived: true });
		expect(cacheVehicles).toHaveBeenCalledWith([{ id: 'v1' }, driving], 'u1');
	});

	test('a list with shared cars replaces the saved shared cars', async () => {
		loadCachedVehicles.mockReturnValue([{ id: 'v3', sharedAccess: { level: 'driver' } }]);
		get.mockResolvedValueOnce([{ id: 'v1' }]);
		await vehicleApi.getVehicles({ includeShared: true });
		expect(cacheVehicles).toHaveBeenCalledWith([{ id: 'v1' }], 'u1');
	});

	test('the cache write is tagged with the account that asked, not the one signed in at reply', async () => {
		let reply!: (value: unknown) => void;
		get.mockReturnValueOnce(new Promise(resolve => (reply = resolve)));
		const pending = vehicleApi.getVehicles();
		await Promise.resolve();
		expect(currentOfflineQueueOwner).toHaveBeenCalledTimes(1);
		currentOfflineQueueOwner.mockReturnValue('u2');
		reply([{ id: 'v1' }]);
		await pending;
		expect(cacheVehicles).toHaveBeenCalledWith([{ id: 'v1' }], 'u1');
	});

	test('a failed list leaves the cache alone', async () => {
		get.mockRejectedValueOnce(new TypeError('Failed to fetch'));
		await expect(vehicleApi.getVehicles()).rejects.toThrow();
		expect(cacheVehicles).not.toHaveBeenCalled();
	});

	test('a saved edit replaces the cached vehicle with the server copy', async () => {
		put.mockResolvedValueOnce({ id: 'v1', nickname: 'Daily' });
		await vehicleApi.updateVehicle('v1', { nickname: 'Daily' });
		expect(updateCachedVehicle).toHaveBeenCalledWith({ id: 'v1', nickname: 'Daily' }, 'u1');
	});

	test('a created vehicle joins the cache, tagged with the account that asked', async () => {
		let reply!: (value: unknown) => void;
		post.mockReturnValueOnce(new Promise(resolve => (reply = resolve)));
		const pending = vehicleApi.createVehicle({ make: 'Mazda' });
		await Promise.resolve();
		currentOfflineQueueOwner.mockReturnValue('u2');
		reply({ id: 'v9', make: 'Mazda' });
		await pending;
		expect(addCachedVehicle).toHaveBeenCalledWith({ id: 'v9', make: 'Mazda' }, 'u1');

		addCachedVehicle.mockClear();
		post.mockRejectedValueOnce(new ApiError('Bad request', 400));
		await expect(vehicleApi.createVehicle({})).rejects.toThrow();
		expect(addCachedVehicle).not.toHaveBeenCalled();
	});

	test('a delete removes the vehicle from the cache only once the server agrees', async () => {
		await vehicleApi.deleteVehicle('v1');
		expect(removeCachedVehicle).toHaveBeenCalledWith('v1', 'u1');

		removeCachedVehicle.mockClear();
		del.mockRejectedValueOnce(new ApiError('Forbidden', 403));
		await expect(vehicleApi.deleteVehicle('v2')).rejects.toThrow();
		expect(removeCachedVehicle).not.toHaveBeenCalled();
	});
});
