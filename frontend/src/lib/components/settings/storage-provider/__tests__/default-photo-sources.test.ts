import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';

vi.mock('#lib/services/provider-api.ts', () => ({ providerApi: { getSyncStatus: vi.fn() } }));

const DefaultPhotoSources = (await import('../DefaultPhotoSources.svelte')).default;

const storageConfig = {
	defaults: {
		vehicle_photos: null,
		expense_receipts: null,
		insurance_docs: null,
		odometer_readings: null
	},
	providerCategories: {}
};

afterEach(() => {
	cleanup();
	history.replaceState(null, '', location.pathname);
	vi.unstubAllGlobals();
});

describe('DefaultPhotoSources', () => {
	test('the section is the #default-photo-source target, and leaves landing to the settings layout so Back never jumps', () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		history.replaceState(null, '', '#default-photo-source');
		try {
			render(DefaultPhotoSources, { props: { storageConfig, providers: [], onUpdate: vi.fn() } });

			const section = screen.getByText('Default photo source').closest('#default-photo-source');
			expect(section).toHaveAttribute('tabindex', '-1');
			expect(scrollIntoView).not.toHaveBeenCalled();
		} finally {
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test('without the hash it leaves the scroll alone', () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		try {
			render(DefaultPhotoSources, { props: { storageConfig, providers: [], onUpdate: vi.fn() } });
			expect(scrollIntoView).not.toHaveBeenCalled();
		} finally {
			Element.prototype.scrollIntoView = realScroll;
		}
	});

	test('the default for every photo type only offers storage that takes every type', async () => {
		const all = { enabled: true, folderPath: 'x' };
		const config = {
			...storageConfig,
			providerCategories: {
				a: {
					vehicle_photos: all,
					expense_receipts: all,
					insurance_docs: all,
					odometer_readings: all
				},
				b: {
					vehicle_photos: all,
					expense_receipts: all,
					insurance_docs: { enabled: false, folderPath: 'x' },
					odometer_readings: all
				}
			}
		};
		const provider = (id: string, displayName: string) => ({
			id,
			domain: 'storage' as const,
			providerType: 'google-drive',
			displayName,
			status: 'active' as const,
			config: {},
			createdAt: '2026-01-01T00:00:00.000Z'
		});
		render(DefaultPhotoSources, {
			props: {
				storageConfig: config,
				providers: [provider('a', 'Drive A'), provider('b', 'Drive B')],
				onUpdate: vi.fn()
			}
		});

		await fireEvent.click(screen.getByRole('combobox', { name: 'Default photo source' }));
		for (let i = 0; i < 10; i++) await new Promise(r => setTimeout(r, 0));
		const names = screen.getAllByRole('option').map(o => o.textContent?.trim());
		expect(names).toEqual(['Not configured', 'Drive A']);
	});

	test('when no storage takes every type, a hint says why and opens the per-type choices', async () => {
		const all = { enabled: true, folderPath: 'x' };
		const config = {
			...storageConfig,
			providerCategories: {
				b: {
					vehicle_photos: all,
					expense_receipts: all,
					insurance_docs: { enabled: false, folderPath: 'x' },
					odometer_readings: all
				}
			}
		};
		render(DefaultPhotoSources, {
			props: {
				storageConfig: config,
				providers: [
					{
						id: 'b',
						domain: 'storage' as const,
						providerType: 'google-drive',
						displayName: 'Drive B',
						status: 'active' as const,
						config: {},
						createdAt: '2026-01-01T00:00:00.000Z'
					}
				],
				onUpdate: vi.fn()
			}
		});

		const select = screen.getByRole('combobox', { name: 'Default photo source' });
		const hint = screen.getByText(/none of your storage takes every photo type/i);
		expect(select).toHaveAttribute('aria-describedby', hint.id);

		await fireEvent.click(screen.getByRole('button', { name: 'Pick one for each type' }));
		expect(await screen.findByRole('combobox', { name: 'Vehicle photos' })).toBeInTheDocument();
	});

	test('with no storage connected, there is no hint', () => {
		render(DefaultPhotoSources, { props: { storageConfig, providers: [], onUpdate: vi.fn() } });
		expect(screen.queryByText(/none of your storage takes every photo type/i)).toBeNull();
	});
});
