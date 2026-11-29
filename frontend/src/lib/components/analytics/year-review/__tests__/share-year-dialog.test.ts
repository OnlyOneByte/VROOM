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

		expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't make the image");
		expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();
		await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

		await preview();
		expect(renderShareCard).toHaveBeenCalledTimes(2);
	});

	it('a redraw that fails takes the old image away, so it cannot be saved with the old settings', async () => {
		render(ShareYearDialog, { open: true, input });
		await preview();
		renderShareCard.mockRejectedValueOnce(new Error('fonts'));

		await fireEvent.click(screen.getByRole('switch', { name: 'Show amounts' }));

		expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't make the image");
		expect(screen.queryByTestId('share-card-preview')).toBeNull();
		expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
		expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:card-1');
	});

	it('an older draw that finishes late does not replace the newer one', async () => {
		let finishFirst: (value: unknown) => void = () => {};
		renderShareCard.mockImplementationOnce(
			(model: ShareCardModel) =>
				new Promise(resolve => {
					finishFirst = () =>
						resolve({
							blob: new Blob(['old']),
							drawn: { ...model, hero: { label: 'old', value: 'old' } }
						});
				})
		);
		render(ShareYearDialog, { open: true, input });
		await fireEvent.click(screen.getByRole('switch', { name: 'Show car names' }));
		await preview();
		finishFirst(undefined);
		await new Promise(r => setTimeout(r, 0));

		expect((await preview()).getAttribute('alt')).not.toContain('old');
		expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', 'blob:card-1');
	});

	it('frees the image when the dialog closes and when it goes away', async () => {
		const { rerender, unmount } = render(ShareYearDialog, { open: true, input });
		await preview();
		await rerender({ open: false, input });
		expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:card-1');

		await rerender({ open: true, input });
		await preview();
		unmount();
		expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:card-2');
	});

	it('says when sharing fails, but not when the user just cancels', async () => {
		const share = vi
			.fn()
			.mockRejectedValueOnce(Object.assign(new Error('cancelled'), { name: 'AbortError' }))
			.mockRejectedValueOnce(new Error('not allowed'));
		Object.assign(navigator, { canShare: () => true, share });
		render(ShareYearDialog, { open: true, input });
		await preview();

		await fireEvent.click(screen.getByRole('button', { name: 'Share…' }));
		await new Promise(r => setTimeout(r, 0));
		expect(screen.queryByText(/Couldn't open sharing/)).toBeNull();

		await fireEvent.click(screen.getByRole('button', { name: 'Share…' }));
		expect(await screen.findByText(/Couldn't open sharing/)).toBeInTheDocument();
	});

	it('redraws when the system switches between light and dark', async () => {
		let changed: () => void = () => {};
		const scheme = {
			matches: false,
			addEventListener: (_: string, fn: () => void) => (changed = fn),
			removeEventListener: vi.fn()
		};
		vi.stubGlobal(
			'matchMedia',
			vi.fn(() => scheme)
		);
		try {
			render(ShareYearDialog, { open: true, input });
			await preview();
			const before = renderShareCard.mock.calls.length;

			changed();

			await waitFor(() => expect(renderShareCard.mock.calls.length).toBe(before + 1));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('clears a sharing error when the dialog opens again', async () => {
		Object.assign(navigator, {
			canShare: () => true,
			share: vi.fn().mockRejectedValue(new Error('no'))
		});
		const { rerender } = render(ShareYearDialog, { open: true, input });
		await preview();
		await fireEvent.click(screen.getByRole('button', { name: 'Share…' }));
		await screen.findByText(/Couldn't open sharing/);

		await rerender({ open: false, input });
		await rerender({ open: true, input });
		await preview();

		expect(screen.queryByText(/Couldn't open sharing/)).toBeNull();
	});

	it('stops listening for system theme changes once the dialog closes', async () => {
		const removeEventListener = vi.fn();
		vi.stubGlobal(
			'matchMedia',
			vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener }))
		);
		try {
			const { rerender } = render(ShareYearDialog, { open: true, input });
			await preview();

			await rerender({ open: false, input });

			expect(removeEventListener).toHaveBeenCalledWith('change', expect.any(Function));
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it('offers no Show car names when there are no names it could show', async () => {
		render(ShareYearDialog, { open: true, input: { ...input, cars: { count: 2, names: [] } } });
		await preview();

		expect(screen.queryByRole('switch', { name: 'Show car names' })).toBeNull();
		expect(screen.getByRole('switch', { name: 'Show amounts' })).toBeInTheDocument();
	});
});
