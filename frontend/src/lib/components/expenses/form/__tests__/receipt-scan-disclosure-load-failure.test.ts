import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { appStore } from '#lib/stores/app.svelte.ts';

vi.mock('#lib/services/vlm-api.ts', () => ({ vlmApi: { parseReceipt: vi.fn() } }));

vi.mock('../ReceiptScanDisclosure.svelte', () => {
	throw new Error('chunk failed to load');
});

const ReceiptScanButton = (await import('../ReceiptScanButton.svelte')).default;

beforeEach(() => {
	localStorage.clear();
	appStore.clearNotifications();
});

describe('ReceiptScanButton: disclosure that fails to load', () => {
	test('says so, and does not open the picker before the disclosure was shown', async () => {
		render(ReceiptScanButton, { onDraft: vi.fn() });
		const click = vi.spyOn(screen.getByTestId('receipt-scan-input') as HTMLInputElement, 'click');

		await fireEvent.click(screen.getByTestId('receipt-scan-button'));

		await waitFor(() =>
			expect(appStore.notifications.map(n => n.message).join(' ')).toContain(
				"Couldn't open receipt scanning"
			)
		);
		expect(click).not.toHaveBeenCalled();
		expect(screen.queryByRole('alertdialog')).toBeNull();
	});
});
