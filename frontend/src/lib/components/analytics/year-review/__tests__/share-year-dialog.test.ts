import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { ShareCardModel, YearShareInput } from '../share-card';

const renderShareCard = vi.hoisted(() => vi.fn());
vi.mock('../share-card', async original => ({
	...(await original<typeof import('../share-card')>()),
	renderShareCard
}));

const ShareYearDialog = (await import('../ShareYearDialog.svelte')).default;

const input: YearShareInput = {
	year: 2025,
	soFar: false,
	currency: 'USD',
	total: 4200,
	change: null,
	expenses: 96,
	fills: 31,
	biggestMonth: null,
	categories: [
		{ label: 'Fuel', value: 2100 },
		{ label: 'Maintenance', value: 1200 }
	],
	distance: null,
	efficiency: null,
	cars: { count: 2, names: ['Sparky', 'Daily Driver'] },
	cheapest: null
};

const lastModel = () => (renderShareCard.mock.calls.at(-1) as [ShareCardModel])[0];
const preview = () => screen.findByTestId('share-card-preview');

let urls = 0;
const originalCanShare = navigator.canShare;
const originalShare = navigator.share;

beforeEach(() => {
	urls = 0;
	renderShareCard.mockReset().mockImplementation(async (model: ShareCardModel) => ({
		blob: new Blob(['png'], { type: 'image/png' }),
		drawn: { ...model, bars: model.bars.slice(0, 1) }
	}));
	URL.createObjectURL = vi.fn(() => `blob:card-${++urls}`);
	URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
	Object.assign(navigator, { canShare: originalCanShare, share: originalShare });
});

describe('the share dialog', () => {
	it('starts with amounts shown and car names hidden, and says nothing leaves the device', async () => {
		render(ShareYearDialog, { open: true, input });

		await preview();
		expect(screen.getByRole('switch', { name: 'Show amounts' })).toHaveAttribute(
			'aria-checked',
			'true'
		);
		expect(screen.getByRole('switch', { name: 'Show car names' })).toHaveAttribute(
			'aria-checked',
			'false'
		);
		expect(
			screen.getByText(/Nothing is sent anywhere unless you save or share it/)
		).toBeInTheDocument();
		expect(lastModel().subheading).toBe('2 vehicles');
	});

	it('describes the preview with the numbers the card actually shows', async () => {
		render(ShareYearDialog, { open: true, input });

		const image = await preview();
		const alt = image.getAttribute('alt') ?? '';
		expect(alt).toContain('$4,200');
		expect(alt).toContain('Fuel');
		expect(alt).not.toContain('Maintenance');
	});

	it('redraws when a switch changes', async () => {
		render(ShareYearDialog, { open: true, input });
		await preview();

		await fireEvent.click(screen.getByRole('switch', { name: 'Show amounts' }));
		await waitFor(() => expect(lastModel().hero.label).toBe('Logged'));
		await fireEvent.click(screen.getByRole('switch', { name: 'Show car names' }));
		await waitFor(() => expect(lastModel().subheading).toBe('Sparky, Daily Driver'));

		expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:card-1');
	});

	it('downloads the image under a name with the year', async () => {
		render(ShareYearDialog, { open: true, input });
		await preview();

		const link = screen.getByRole('link', { name: 'Download' });
		expect(link).toHaveAttribute('href', 'blob:card-1');
		expect(link).toHaveAttribute('download', 'vroom-2025-in-review.png');
	});

	it('offers Share… only where the browser can share the file, and shares the image', async () => {
		const share = vi.fn(async () => {});
		Object.assign(navigator, { canShare: () => true, share });
		render(ShareYearDialog, { open: true, input });
		await preview();

		await fireEvent.click(screen.getByRole('button', { name: 'Share…' }));

		const [payload] = share.mock.calls.at(-1) as unknown as [{ files: File[] }];
		expect(payload.files[0]?.name).toBe('vroom-2025-in-review.png');
		expect(payload.files[0]?.type).toBe('image/png');
	});

	it('has no Share… where the browser cannot share files', async () => {
		Object.assign(navigator, { canShare: undefined });
		render(ShareYearDialog, { open: true, input });
		await preview();

		expect(screen.queryByRole('button', { name: 'Share…' })).toBeNull();
	});

	it('says when the image could not be made, and Try again draws it again', async () => {
		renderShareCard.mockRejectedValueOnce(new Error('fonts'));
		render(ShareYearDialog, { open: true, input });

		await screen.findByText(/Couldn't make the image/);
		expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

		await preview();
		expect(renderShareCard).toHaveBeenCalledTimes(2);
	});
});
