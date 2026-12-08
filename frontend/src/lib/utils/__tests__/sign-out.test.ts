import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/svelte';

const queue = vi.hoisted(() => {
	let release = () => {};
	return {
		count: 0,
		ready: Promise.resolve(),
		hold() {
			this.ready = new Promise<void>(resolve => (release = resolve));
		},
		release: () => release()
	};
});

vi.mock('#lib/utils/offline-storage.ts', () => ({ offlineQueueReady: () => queue.ready }));
vi.mock('#lib/utils/device-data.ts', () => ({ countUnsyncedItems: () => queue.count }));
vi.mock('#lib/stores/offline.svelte.ts', () => ({ onlineStatus: { current: false } }));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { logout: vi.fn() } }));

const { chooseForUnsynced } = await import('../sign-out');

afterEach(() => {
	queue.count = 0;
	queue.ready = Promise.resolve();
	document.body.innerHTML = '';
});

describe('choosing what happens to unsynced items', () => {
	it('with nothing unsynced, asks nothing', async () => {
		expect(await chooseForUnsynced('sign-out')).toBe('none');
	});

	it('waits for the saved queue to load before deciding there is nothing to ask about', async () => {
		queue.hold();
		const choice = chooseForUnsynced('remove');
		let settled = false;
		void choice.then(() => (settled = true));

		await Promise.resolve();
		expect(settled).toBe(false);
		queue.count = 1;
		queue.release();

		await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
		expect(await choice).toBe('cancel');
	});

	it.each([
		['Keep unsynced items', 'keep'],
		['Remove them', 'remove']
	])('%s answers %s', async (name, answer) => {
		queue.count = 2;
		const choice = chooseForUnsynced('remove');

		expect(await screen.findByRole('alertdialog')).toHaveTextContent(
			"2 items on this device haven't reached your account yet."
		);
		await fireEvent.click(screen.getByRole('button', { name }));

		expect(await choice).toBe(answer);
	});
});

it('puts focus back where it was once the question is answered', async () => {
	const opener = document.createElement('button');
	document.body.append(opener);
	opener.focus();
	queue.count = 1;
	const choice = chooseForUnsynced('sign-out');

	await fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
	await choice;

	await vi.waitFor(() => expect(opener).toHaveFocus());
});
