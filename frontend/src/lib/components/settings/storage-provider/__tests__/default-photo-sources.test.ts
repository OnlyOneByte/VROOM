import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';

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
	test('the #default-photo-source link lands on the section once it renders', () => {
		const scrollIntoView = vi.fn();
		const realScroll = Element.prototype.scrollIntoView;
		Element.prototype.scrollIntoView = scrollIntoView;
		vi.stubGlobal(
			'ResizeObserver',
			class {
				observe() {}
				disconnect() {}
			}
		);
		history.replaceState(null, '', '#default-photo-source');
		try {
			render(DefaultPhotoSources, { props: { storageConfig, providers: [], onUpdate: vi.fn() } });

			const section = screen.getByText('Default photo source').closest('#default-photo-source');
			expect(section).toHaveFocus();
			expect(scrollIntoView.mock.contexts[0]).toBe(section);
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
});
